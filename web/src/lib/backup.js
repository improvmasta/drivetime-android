// Full-data backup & restore (BACKUP.md). The *snapshot* is everything the SPA owns:
// every IndexedDB store (drives, raw fixes, markers, tags, overlays, caches, outboxes,
// meta) plus the dt_* localStorage prefs — the complete local dataset, serialized to one
// JSON document. It works the same with or without a server:
//
//  • In the app, the SPA pushes the snapshot to the native shell over the bridge
//    (chunked — one giant bridge string risks an OOM on a big history), where it's kept
//    gzipped and wrapped into a portable .zip archive together with the tracker settings
//    and the shell's own pending fix/marker buffers. BackupWorker writes those archives
//    to a picked folder and/or Google Drive on a schedule.
//  • In a plain browser, export downloads the snapshot itself (.json.gz via
//    CompressionStream when available) and import reads one back.
//
// Restore is a full replace: wipe every store, write what the backup holds, then reload.
// When a server is configured the sync cursor is forced to 0 so the next tick is a
// bootstrap — applyDelta's phone-ownership rules reconcile the restored rows against the
// server instead of trusting a cursor from another lifetime.
import * as idb from './idb.js'
import { hasServer } from './api.js'

export const DATA_KIND = 'drivetime-data'
export const DATA_SCHEMA = 1

/** How stale the shell's snapshot may get before a sync tick refreshes it. */
const REFRESH_TICK_MS = 6 * 3600e3
/** Tighter bound when the app goes to background — the natural "done using it" moment. */
const REFRESH_HIDE_MS = 60 * 60e3

const bridge = () => (typeof window !== 'undefined' ? window.DrivetimeNative : null)

/** True when the shell speaks the full-data backup protocol (older APKs only had the
 *  settings-file backup). */
export function nativeBackupReady() {
  const b = bridge()
  return !!b && typeof b.backupSnapshotBegin === 'function'
}

// ---- serialize / import ----

/** The complete local dataset as a plain object (see module header for what's in it). */
export async function collectSnapshot() {
  const stores = {}
  for (const name of await idb.storeNames()) {
    stores[name] = await idb.getAll(name)
  }
  const ls = {}
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith('dt_')) ls[k] = localStorage.getItem(k)
    }
  } catch (e) {}
  return {
    kind: DATA_KIND,
    schema: DATA_SCHEMA,
    created_at: Date.now(),
    stores,
    localStorage: ls,
  }
}

export async function serializeSnapshot() {
  return JSON.stringify(await collectSnapshot())
}

/** Rows per write transaction on restore — bounds the memory a single tx pins. */
const PUT_BATCH = 4000

/**
 * Full-replace restore. Wipes EVERY store (so rows the backup doesn't hold don't
 * survive as zombies), writes the backup's rows, swaps the dt_* localStorage prefs,
 * and — when a server is configured — zeroes the sync cursor so the next tick
 * re-bootstraps against it. Returns the total row count written.
 * The caller reloads the page; nothing here repaints live views.
 */
export async function importSnapshot(data) {
  if (!data || data.kind !== DATA_KIND || !data.stores) {
    throw new Error('not a drivetime data backup')
  }
  const current = await idb.storeNames()
  for (const name of current) await idb.clear(name)
  let rows = 0
  for (const [name, list] of Object.entries(data.stores)) {
    // A store this build doesn't know (newer schema) is skipped, not fatal.
    if (!current.includes(name) || !Array.isArray(list)) continue
    for (let i = 0; i < list.length; i += PUT_BATCH) {
      await idb.putMany(name, list.slice(i, i + PUT_BATCH))
    }
    rows += list.length
  }
  try {
    const doomed = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith('dt_')) doomed.push(k)
    }
    for (const k of doomed) localStorage.removeItem(k)
    for (const [k, v] of Object.entries(data.localStorage || {})) {
      if (k.startsWith('dt_') && typeof v === 'string') localStorage.setItem(k, v)
    }
  } catch (e) {}
  if (hasServer()) await idb.setMeta('cursor', 0)
  return rows
}

// ---- native snapshot push (chunked over the bridge) ----

/** ~2M UTF-16 units per bridge call: big enough to keep call count low, small enough
 *  that the JNI copy never balloons. */
const CHUNK = 1 << 21

/** End a chunk only on a full code point — a slice through a surrogate pair reaches
 *  Kotlin as U+FFFD and corrupts the JSON. Exported for tests. */
export function chunkEnd(str, at) {
  if (at >= str.length) return str.length
  const c = str.charCodeAt(at - 1)
  return c >= 0xd800 && c <= 0xdbff ? at + 1 : at
}

let _pushing = null

/** Serialize + hand the snapshot to the shell. Single-flight; resolves true on success. */
export function pushSnapshot() {
  if (_pushing) return _pushing
  _pushing = _pushSnapshot().finally(() => { _pushing = null })
  return _pushing
}

async function _pushSnapshot() {
  const b = bridge()
  if (!nativeBackupReady()) return false
  try {
    const json = await serializeSnapshot()
    if (!b.backupSnapshotBegin()) return false
    for (let i = 0; i < json.length; ) {
      const end = chunkEnd(json, Math.min(i + CHUNK, json.length))
      if (!b.backupSnapshotChunk(json.slice(i, end))) return false
      i = end
    }
    if (!b.backupSnapshotEnd(Date.now())) return false
    await idb.setMeta('backup_pushed_at', Date.now())
    return true
  } catch (e) {
    console.warn('[backup] snapshot push failed', e)
    return false
  }
}

/** Refresh the shell's snapshot if it's older than [maxAgeMs]. Called from the sync
 *  tick (6h) and on app-hide (1h); cheap no-op when fresh or not in the app. */
export async function maybeRefreshSnapshot(maxAgeMs = REFRESH_TICK_MS) {
  if (_pushing || !nativeBackupReady()) return
  const last = (await idb.getMeta('backup_pushed_at', 0)) || 0
  if (Date.now() - last < maxAgeMs) return
  await pushSnapshot()
}

// ---- native restore staging ----

/**
 * The shell restores an archive by applying the settings + native buffers itself, then
 * staging the app-data JSON at /restore/staged.json (an InternalStoragePathHandler on
 * the appassets origin — a 40 MB document can't ride a bridge return) and invoking
 * `window.__dtRestoreStaged`. We fetch, import, ack, and reload onto the restored data.
 */
async function restoreFromStaged() {
  const b = bridge()
  try {
    const r = await fetch('/restore/staged.json', { cache: 'no-store' })
    if (!r.ok) throw new Error(`staged fetch HTTP ${r.status}`)
    const data = await r.json()
    const rows = await importSnapshot(data)
    try { b?.restoreStagedDone(true, `${rows} rows`) } catch (e) {}
    location.reload()
  } catch (e) {
    console.warn('[backup] staged restore failed', e)
    try { b?.restoreStagedDone(false, String(e?.message || e)) } catch (e2) {}
  }
}

/** Wire the restore hook + the app-hide snapshot refresh. Called once from main.js. */
export function initBackup() {
  if (typeof window === 'undefined') return
  window.__dtRestoreStaged = () => { restoreFromStaged() }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) maybeRefreshSnapshot(REFRESH_HIDE_MS).catch(() => {})
  })
}

// ---- browser fallback (no shell): plain file download / file input ----

function stamp(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

/** Download the snapshot as drivetime-data-<stamp>.json[.gz] (browser path). */
export async function downloadSnapshotFile() {
  const json = await serializeSnapshot()
  let blob = new Blob([json], { type: 'application/json' })
  let name = `drivetime-data-${stamp()}.json`
  if (typeof CompressionStream === 'function') {
    blob = await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob()
    name += '.gz'
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

/** Import a picked backup file (.json or .json.gz). Returns rows written; throws with a
 *  human-readable message on a wrong file. Caller confirms + reloads. */
export async function importSnapshotBlob(file) {
  let text
  const gz = /\.gz$/i.test(file.name || '')
  if (gz && typeof DecompressionStream !== 'function') {
    throw new Error('this browser can’t read .gz — use the app, or a Chromium browser')
  }
  if (gz) {
    text = await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).text()
  } else {
    text = await file.text()
  }
  let data
  try { data = JSON.parse(text) } catch (e) { throw new Error('not a drivetime backup (bad JSON)') }
  return importSnapshot(data)
}
