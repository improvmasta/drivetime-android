// Local-first sync client (see ../../LOCAL_FIRST.md, P2b). Pulls /api/sync deltas into
// the IndexedDB replica on a loop (+ on reconnect / tab focus), and serves offline reads
// from that replica so the app keeps working with no service. P3 adds the write/push side.

import { writable } from 'svelte/store'
import { get, api, hasServer, syncPullEnabled } from './api.js'
import * as idb from './idb.js'
import {
  rebuildLocal, dedupPreferLocal, appendFixes, localId, sameDrive,
  enqueueDeclare, getFloor, DECLARE_QUEUE, trimFixBuffer,
} from './localseg.js'
import { KM_TO_MI, seriesFromFixes, longestInternalStop, haversineKm } from './segment.js'
import { odKey, buildSuggestionMap, pathEnds } from './localmileage.js'
import { SPLIT_SEAM_S, splitSeamPredicate } from './splits.js'
import { isManual } from './manual.js'
import { makeLabeler } from './labels.js'
import { nameNewEndpoints } from './geonames.js'

// Which synced tables, when a pull writes them, change what a mounted Drives/Mileage is showing.
// The list is the drive rows themselves plus everything the two views *join onto* a row: its tag
// (trip_purpose), the tag's definition and rate (mileage_tags — a rate edit on another device
// changes every dollar figure on Mileage), its endpoint labels (places/place_meta), its vehicle
// (trip_vehicle/vehicles), its markers, and the overlays that decide where one drive stops and
// the next begins (merges/splits/hidden). Deliberately absent: geo_cache/junction_cache (internal
// coordinate caches nothing renders directly), meta, outbox, notice_state (the bell, not the list).
const DRIVE_VISIBLE_TABLES = new Set([
  'detail_trips', 'trip_purpose', 'mileage_tags', 'tag_rules',
  'places', 'place_meta', 'vehicles', 'trip_vehicle',
  'markers', 'trip_merges', 'trip_splits', 'hidden_trips', 'route_excluded',
])

// The explicit-Restore latch (D4): set by the Settings "Restore from server" action, cleared
// once a bootstrap pull (with its purge) has fully landed. It is the ONLY thing that lets a
// pull delete replica rows, and it forces one pull even in backup ("just up") mode.
const RESTORE_KEY = 'server_restore'

/**
 * Restore from the server — the new-phone / wiped-phone path. Resets the cursor so the next
 * pull is a full bootstrap, latches the purge authorization, and runs a tick now. Everything
 * short of this is incremental-only; pairing or losing a cursor never purges by itself.
 */
export async function requestServerRestore() {
  await idb.setMeta(RESTORE_KEY, 1)
  await idb.setMeta('cursor', 0)
  return syncNow()
}

// Surfaced in the UI: are we online, and when did we last successfully sync.
export const syncStatus = writable({
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  lastSyncAt: 0,
  syncing: false,
})

let inFlight = null

/** One sync tick: drain native GPS → push queued edits → pull the delta → re-segment.
 *  Push BEFORE pull so a server-side change can't briefly overwrite the optimistic
 *  replica row the user just edited. Safe to call anytime.
 *
 *  A concurrent call JOINS the tick in flight rather than skipping it: the views await this
 *  and then re-read the replica, so returning early would hand them a replica the running
 *  sync had not finished writing, and nothing would repaint when it did.
 *
 *  Never rejects. Every failure inside is a degraded-but-fine outcome (the replica simply
 *  stands) and is reported on `syncStatus`; the timer/event callers below are fire-and-forget,
 *  so a rejection here would only surface as an unhandled one. */
export function syncNow() {
  if (!inFlight) {
    inFlight = _syncTick()
      .catch((e) => console.warn('[sync] tick failed', e))
      .finally(() => { inFlight = null })
  }
  return inFlight
}

async function _syncTick() {
  syncStatus.update((s) => ({ ...s, syncing: true }))
  // Did this tick change anything a mounted Drives/Mileage is showing? Collected across the whole
  // tick and bumped ONCE at the end (see the comment there) — the alternative, bumping from each
  // producer, repaints the lists three times for one tick.
  let changed = false
  // The native GPS bridge + local segmentation run whether or not a server is
  // configured/reachable — that's the point of standing alone (STANDALONE.md).
  try {
    await drainNativeFixes()
    await drainNativeMarkers()
    // The tracker's liveness ledger (health.js): the windows it was NOT running, and why. Drained
    // beside the fixes rather than after the rebuild, because it explains the fixes' ABSENCES —
    // nothing downstream needs a segmented drive to make sense of it, and notify.js (which runs at
    // the end of this tick) needs it to tell a lost drive from a parked car.
    // A new outage row is a new *row on the Drives timeline*, so it counts as a change.
    const nHealth = await import('./health.js').then((m) => m.drainNativeHealth())
    if (nHealth) changed = true
  } catch (e) {
    console.warn('[sync] native drain failed', e)
  }
  if (hasServer()) {
    try {
      await flushOutbox()
      // After the outbox (a queued merge must reach the server before we declare the boundaries
      // it produced) and before the pull (so this tick's delta already carries the adopted rows
      // and the tombstones for the server rows they replaced). Failures here are isolated: a
      // declaration the server rejects must not wedge the replica behind it. It stays queued,
      // and the read path already hides the duplicate it would have resolved.
      try {
        await backfillDeclarations()
        await drainDeclareQueue()
        await drainFixGaps()
      } catch (e) {
        if (navigator.onLine) console.warn('[sync] declare failed', e)
      }
      // The DOWN half runs only in two-way mode ("up + down") — or for one tick when the user
      // explicitly asked to Restore from the server. In backup mode ("just up") the tick above
      // is the whole exchange: the server receives and cannot say anything back (D4).
      const restoring = !!(await idb.getMeta(RESTORE_KEY, 0))
      if (syncPullEnabled() || restoring) {
        const cursor = (await idb.getMeta('cursor', 0)) || 0
        const delta = await get('/api/sync?since=' + cursor)
        const bootstrap = cursor === 0 || delta.bootstrap === true
        // The bootstrap PURGE — deleting replica rows the payload omits — runs ONLY for an
        // explicit Restore. A cursor lost to a schema upgrade or a server restore still pulls
        // the full payload, but it may only ADD (the LWW/insert-only guards in applyDelta do
        // the rest): nothing deletes local data except the user, or an explicit Restore.
        //
        // Pending outbox ops are the optimistic rows a purge could destroy. flushOutbox ran
        // above; if anything is still queued, apply the upserts but SKIP the purge and DON'T
        // commit the cursor — the restore stays requested and completes once the outbox drains.
        const pending = (await idb.getAll('outbox')).length > 0
        const purge = restoring && bootstrap && !pending
        const wrote = await idb.applyDelta(delta.tables, { bootstrap: purge })
        if (bootstrap || wrote.some((t) => DRIVE_VISIBLE_TABLES.has(t))) changed = true
        await sweepTempPlaces()
        if (typeof delta.cursor === 'number' && !(restoring && !purge)) {
          await idb.setMeta('cursor', delta.cursor)
        }
        if (purge) await idb.setMeta(RESTORE_KEY, 0)
      }
      syncStatus.set({ online: true, lastSyncAt: Date.now(), syncing: false })
    } catch (e) {
      // Offline / transient — keep the replica as-is; reads fall back to it.
      if (navigator.onLine) console.warn('[sync] pull failed', e)
      syncStatus.update((s) => ({ ...s, online: navigator.onLine, syncing: false }))
    }
  } else {
    // Standalone: no server to sync with; the replica IS the source of truth.
    syncStatus.update((s) => ({ ...s, syncing: false }))
  }
  // Segment the device's own fixes into the replica (honors the overlay stores the
  // optimistic writes above mutate). Inside the inFlight guard so a timer tick can't
  // interleave two rebuilds.
  //
  // `-1` means the rebuild was SKIPPED because its content fingerprint (localseg.rebuildSignature
  // — fix count, last fix, drive count, overlay keys) was unchanged, i.e. nothing about the drive
  // list moved. Anything else means rows were rewritten. That return value was being thrown away,
  // which is the single biggest reason the app didn't feel live: the phone would segment a
  // just-finished drive into the replica and *nothing told the open list to read it*.
  try {
    const n = await rebuildLocal()
    if (n !== -1) changed = true
  } catch (e) {
    console.warn('[sync] local rebuild failed', e)
  }
  // Multi-vehicle (Phase 4): resolve the native BT/VIN events the logger stamped into the
  // per-drive `trip_vehicle` overlay. After rebuildLocal so the drives it matches by time are
  // final, and before the rules engine so a `vehicle_id` condition can match this tick.
  try {
    await import('./vehicles.js').then(async (m) => {
      // First: a pre-registry install's standalone car BT / OBD settings become a real vehicle
      // (once). Settings no longer has cards for them, so unadopted they'd be invisible.
      await m.adoptLegacyDevices()
      await m.drainNativeVehicles()
      // Keep the native logger's car-BT set + per-car OBD adapters current with vehicles
      // synced from other devices.
      await m.syncVehiclesToNative()
    })
  } catch (e) {
    console.warn('[sync] vehicle drain failed', e)
  }
  // Phase 5 (measure it): drain the native "battery used" events into the local trip_battery
  // overlay. After rebuildLocal so the drives it resolves each event to are final.
  try {
    await import('./battery.js').then((m) => m.drainNativeBattery())
  } catch (e) {
    console.warn('[sync] battery drain failed', e)
  }
  // Insights (INSIGHTS P0/P3a): drain the native accel events, then bring the seal-time
  // extraction (`drive_stats`) up to date with the drives the rebuild just settled — while
  // their raw fixes still exist, because at trim they're gone. The extraction pass is chunked
  // and fire-and-forgotten: the one-time historical backfill must never gate a sync tick.
  try {
    const ds = await import('./drivestats.js')
    await ds.drainNativeEvents()
    ds.ensureDriveStats().catch((e) => console.warn('[stats] extraction failed', e))
  } catch (e) {
    console.warn('[sync] drive-stats failed', e)
  }
  // Tag-during-a-drive (pendingtag.js): if the driver picked a tag in the HUD before the
  // drive's row existed, apply it now that the row has materialized. Runs BEFORE the rules
  // engine so this manual choice classifies the drive first and a rule then skips it.
  try {
    await import('./pendingtag.js').then((m) => m.applyPendingTag())
  } catch (e) {
    console.warn('[sync] pending-tag apply failed', e)
  }
  // Auto-tagging (tagrules.js): apply the enabled rules to freshly-settled unclassified
  // drives. Runs after the rebuild so the drives it evaluates are final, and after the
  // down-sync above so a rule/tag added on another device is already in the replica.
  // Dynamic import to avoid a static import cycle (tagrules.js imports writeOrQueue here).
  try {
    await import('./tagrules.js').then((m) => m.evaluateAndApply())
  } catch (e) {
    console.warn('[sync] auto-tag failed', e)
  }
  // ── The tick is done mutating: tell whatever is on screen ──────────────────────────────────
  // ONE bump for the whole tick, and only when something a list actually renders moved (a new
  // drive segmented, a delta that carried drives/tags/places, a new outage row). The views'
  // `drivesRev` effect answers this by re-reading the REPLICA ONLY — it must never call back
  // into syncNow(), or this bump would start the next tick and the tick would bump again, and
  // the app would sit in a sync loop for as long as it was open. Convergence rests on `changed`
  // being content-derived (applyDelta's written-table list, rebuildLocal's fingerprint), so a
  // tick that finds nothing new bumps nothing and the chain stops.
  // Dynamic import: stores.js statically imports this module.
  if (changed) import('./stores.js').then((s) => s.bumpDrives()).catch(() => {})
  // Recompute the notification centre (notify.js) — last, so it sees the settled drives AND
  // whatever the auto-tagger just tagged (a rule-tagged drive must not still be asking to be
  // tagged). Dynamic import to avoid a static cycle: notify.js imports from here.
  import('./notify.js').then((m) => m.refreshNotices()).catch(() => {})
  // Bound the raw-fix buffer: drop fixes older than the retain window (STANDALONE.md B12). After
  // the rebuild — which just sealed and may have advanced the floor — and guarded against any
  // interval whose fix-gap re-upload to the server is still pending, so the durable archive isn't
  // trimmed before it has been backed up.
  try {
    const gaps = (await idb.getMeta(FIX_GAP_QUEUE, [])) || []
    const guardTs = gaps.length ? Math.min(...gaps.map(([start]) => start)) : Infinity
    await trimFixBuffer({ guardTs })
  } catch (e) {
    console.warn('[sync] fix trim failed', e)
  }
  // Keep the shell's backup snapshot fresh (backup.js decides whether one is due —
  // cheap no-op when recent or not in the app). Fire-and-forget: serializing a big
  // history takes real time and must never gate a view awaiting this tick.
  import('./backup.js').then((m) => m.maybeRefreshSnapshot()).catch(() => {})
  // Endpoint naming (geonames.js): ask Nominatim directly for any still-unnamed recent
  // endpoints — paired or not, since a server only geocodes a drive when it's viewed
  // (any cells it did write just synced down above and are skipped). Fire-and-forget — it
  // sleeps ~1 s per lookup and must never gate a view awaiting this tick. When anything
  // landed, bump the drives revision so open lists swap the new names in. (Dynamic
  // import: stores.js statically imports this module.)
  nameNewEndpoints()
    .then((n) => { if (n) return import('./stores.js').then((s) => s.bumpDrives()) })
    .catch(() => {})
}

// ---- native GPS bridge (A2): drain the Android shell's fix buffer into the replica ----

/**
 * Pull buffered native GPS fixes from the Android shell (`window.DrivetimeNative`) into the
 * local `fixes` store, so the phone segments its own drives with no server (STANDALONE.md
 * A2). No-op in a plain browser (no bridge). Idempotent: fixes are keyed by `ts` and we
 * advance a cursor (`nativeFixTs`) so each fix is pulled once. Returns how many were added.
 */
let _draining = false
export async function drainNativeFixes() {
  // Single-flight: the live-bar poll (live.js) and the sync tick both call this;
  // interleaving two drains could double-apply a cursor window.
  if (_draining) return 0
  _draining = true
  try {
    const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
    if (!bridge || typeof bridge.pullFixes !== 'function') return 0
    const since = (await idb.getMeta('nativeFixTs', 0)) || 0
    let fixes
    try {
      fixes = JSON.parse(bridge.pullFixes(since))
    } catch (e) {
      return 0
    }
    if (!Array.isArray(fixes) || !fixes.length) return 0
    await appendFixes(fixes)
    const maxTs = fixes.reduce((m, f) => (f && f.ts > m ? f.ts : m), since)
    await idb.setMeta('nativeFixTs', maxTs)
    return fixes.length
  } finally {
    _draining = false
  }
}

/**
 * Drain markers the NATIVE side stamped while the SPA wasn't running — the notification's
 * Mark button, or Android Auto (MARKERS.md §6). Native minted each `id`, so this is
 * idempotent by construction: a marker we already hold is skipped, which is also what makes
 * the buffer's at-or-after cursor safe (two marks can share a second, and neither may be lost).
 *
 * A native marker arrives raw — no name. It gets one here, on the SPA side, from the same
 * local 50-yard inheritance a marker stamped in the app would use (§4): mark a familiar job
 * site with the phone locked and it is already named before you ever unlock it.
 */
let _drainingMarks = false
export async function drainNativeMarkers() {
  if (_drainingMarks) return 0
  _drainingMarks = true
  try {
    const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
    if (!bridge || typeof bridge.pullMarkers !== 'function') return 0
    const since = (await idb.getMeta('nativeMarkerTs', 0)) || 0
    let rows
    try {
      rows = JSON.parse(bridge.pullMarkers(since))
    } catch (e) {
      return 0
    }
    if (!Array.isArray(rows) || !rows.length) return 0

    // Import lazily: markers.js imports this module, and a static cycle would leave
    // `adoptNativeMarker` undefined at call time.
    const { adoptNativeMarker } = await import('./markers.js')
    let added = 0
    let maxTs = since
    for (const r of rows) {
      if (!r || r.lat == null || r.lon == null || r.ts == null) continue
      if (r.ts > maxTs) maxTs = r.ts
      if (await idb.get('markers', r.id)) continue // already adopted — the cursor overlaps
      await adoptNativeMarker(r)
      added += 1
    }
    await idb.setMeta('nativeMarkerTs', maxTs)
    return added
  } finally {
    _drainingMarks = false
  }
}

// ---- offline writes (P3): outbox + optimistic replica + replay-on-reconnect ----

// Replays a queued edit against the *real* endpoint, so all server-side rules
// (tag⇄excluded exclusivity, updated_ts, rebuild hooks) run unchanged. Every write the
// app makes has an entry here so it survives being made offline (STANDALONE.md C8).
//
// Drive edits replay by **start_ts** (p.startTss — enqueueWrite guarantees it): the
// volatile ids in p.ids may be the phone's own 'L<start_ts>' rows, which the server
// can't resolve — replaying by id used to make those edits silently no-op server-side.
const REPLAY = {
  purpose: (p) => api.setPurpose(p.ids, p.tagId, p.note ?? '', p.startTss, p.editedTs, p.source, p.clearNote),
  mileageExclude: (p) => api.setMileageExcluded(p.ids, p.excluded, p.startTss, p.editedTs),
  hide: (p) => api.hideTrips(p.ids, p.hidden, p.startTss, p.editedTs),
  delete: (p) => api.deleteTrips(p.ids, p.startTss),
  merge: (p) => api.mergeTrips(p.ids, p.startTss),
  routeExclude: (p) => api.excludeDrive(p.ids, p.excluded, p.startTss),
  // The four edits that RE-CUT a drive. Each replays as the durable overlay row it writes —
  // a merge boundary, a split ts, a dismissed pair — never as "the drive with id N". The
  // server may never have seen the drive (the phone owns it), and its own id for the drive
  // changes on every rebuild; the boundary timestamps are the identity both sides share.
  unmerge: (p) => api.unmergeTrip(p.rightTss),
  split: (p) => api.splitTrip(p.atTs),
  unsplit: (p) => api.unsplitTrip(p.startTs, p.endTs),
  dismissSuggest: (p) => api.dismissSuggestions(p.pairs),
  // A notification-centre item the user dismissed. Not drive-addressed — its key IS the
  // identity, so there is nothing for enqueueWrite to resolve (hence not a DRIVE_KIND).
  noticeDismiss: (p) => api.dismissNotices(p.items),
  labelPlace: (p) => api.labelPlace(p.body),
  tagCreate: (p) => api.createTag(p.body),
  tagUpdate: (p) => api.updateTag(p.id, { ...p.patch, edited_ts: p.editedTs }),
  tagDelete: (p) => api.deleteTag(p.id),
  // Markers carry their own client-minted uuid, so a create replays as an idempotent
  // upsert and needs no id remapping the way an offline tagCreate does.
  markerCreate: (p) => api.createMarker(p.body),
  markerUpdate: (p) => api.updateMarker(p.body.id, p.body),
  markerDelete: (p) => api.deleteMarker(p.id),
  // Auto-tag rules carry their own client-minted uuid, so a create replays as an
  // idempotent upsert (like markers) — no temp-id remapping the way tagCreate needs.
  tagRuleCreate: (p) => api.createTagRule(p.body),
  tagRuleUpdate: (p) => api.updateTagRule(p.body.id, p.body),
  tagRuleDelete: (p) => api.deleteTagRule(p.id),
  // Vehicle registry — client-minted uuid, idempotent upsert like tag rules. `tripVehicle`
  // is the per-drive overlay, replayed by start_ts (like purpose) so it lands on drives the
  // server may not hold yet.
  vehicleCreate: (p) => api.createVehicle(p.body),
  vehicleUpdate: (p) => api.updateVehicle(p.body.id, p.body),
  vehicleDelete: (p) => api.deleteVehicle(p.id),
  tripVehicle: (p) => api.setTripVehicle(p.ids, p.vehicleId, p.startTss, p.editedTs),
  // A drive the user typed in (manual.js). Its `start_ts` is its identity, so create and edit
  // are one idempotent upsert — the outbox may replay either more than once. NOT a DRIVE_KIND:
  // the payload already carries the stable key, and there is no local id to resolve it from.
  manualDrive: (p) => api.upsertManualDrive(p.body),
  manualDriveDelete: (p) => api.deleteManualDrive(p.startTs),
}
// Kinds whose payload addresses drives by id — enqueueWrite resolves their startTss.
const DRIVE_KINDS = new Set(['purpose', 'mileageExclude', 'hide', 'delete', 'merge', 'routeExclude',
  'tripVehicle'])

// Set detail_trips[id].hidden for a set of ids (read-modify-write; the store is small).
async function setHidden(ids, hidden) {
  const set = new Set(ids)
  const rows = await idb.getAll('detail_trips')
  for (const d of rows) {
    if (set.has(d.id) && !!d.hidden !== !!hidden) {
      d.hidden = hidden ? 1 : 0
      await idb.put('detail_trips', d)
    }
  }
}

// The stable start_ts keys for a set of detail_trips ids (every durable overlay is
// keyed by start_ts). Exported so callers can resolve BEFORE a destructive edit.
export async function tssForIds(ids) {
  const set = new Set(ids || [])
  const rows = await idb.getAll('detail_trips')
  return rows.filter((d) => set.has(d.id)).map((d) => d.start_ts)
}

/**
 * Erase every trace of a set of drives from the replica. Deleting a drive is the one edit
 * the server's own delete can't finish for us: the phone holds the RAW FIXES the drive was
 * segmented from, so unless they go too, the next `rebuildLocal()` re-segments them and the
 * "deleted" drive walks back in a minute later.
 *
 * Called on both write paths — `applyOptimistic` for a queued offline delete, and
 * `deleteDrives()` before an online one. It used to live only in the former, which meant
 * that with a server configured (i.e. the normal phone) none of this ran at all.
 *
 * The phone's OWN row (`L<start_ts>`) is deleted explicitly, alongside whatever ids the caller
 * passed. Dropping the fixes used to be enough — the next rebuild swept every `_local` row and
 * re-derived only the survivors. It no longer does: a row below the seal floor is never
 * re-derived, and it is also the ownership marker that makes the server's tombstone a no-op
 * (`idb.protectedTombstones`). Leave it behind and the drive is undeletable on both sides.
 *
 * Markers come with it: they are resolved to a drive by `ts` range (MARKERS.md §1), so a
 * marker left behind doesn't dangle — it silently re-attaches to whatever drive next spans
 * that window. Resolve the rows before removing anything.
 */
export async function purgeDrivesLocal(ids, startTss) {
  const rows = (await idb.getAll('detail_trips')).filter((d) => (ids || []).includes(d.id))
  for (const d of rows) {
    if (d.start_ts == null || d.end_ts == null) continue
    await idb.delRange('fixes', d.start_ts, d.end_ts)
    await idb.delRangeByTs('markers', d.start_ts, d.end_ts)
  }
  const tss = startTss?.length ? startTss : rows.map((d) => d.start_ts)
  for (const id of ids || []) await idb.del('detail_trips', id)
  for (const start_ts of tss) {
    await idb.del('detail_trips', localId(start_ts))
    await idb.del('trip_purpose', start_ts)
    await idb.del('hidden_trips', start_ts)
    await idb.del('route_excluded', start_ts)
    await idb.del('trip_vehicle', start_ts)
  }
}

// The seam window a split is found by — one definition, in lib/splits.js, shared with the two
// lists that mark an edited track (they must agree with the detail page's Rejoin offer).

// Optimistic place-rename mirror of places.label_coordinate: rename within this, else
// mint a provisional place. Keep in step with places.py LABEL_SNAP_KM.
const LABEL_SNAP_KM = 0.06
// Provisional (offline-created) place ids live far above any server autoincrement;
// sweepTempPlaces drops them once the server's own row for that spot syncs down.
const TEMP_PLACE_BASE = 900_000_000

async function sweepTempPlaces() {
  const places = await idb.getAll('places')
  const temps = places.filter((p) => p.id >= TEMP_PLACE_BASE)
  if (!temps.length) return
  const real = places.filter((p) => p.id < TEMP_PLACE_BASE)
  for (const t of temps) {
    if (real.some((r) => haversineKm(t.lat, t.lon, r.lat, r.lon) <= 0.15)) {
      await idb.del('places', t.id)
      await idb.del('place_meta', t.id)
    }
  }
}

// Mirror the edit into the replica so the UI reflects it immediately while offline.
//
// The invariant that makes edits STICK: `rebuildLocal()` re-derives every `_local` row
// from the fixes buffer + the OVERLAY stores (hidden_trips, trip_merges, trip_purpose,
// route_excluded) on every tick — so an optimistic edit must land in those stores, not
// just on the derived detail_trips rows (a flag flipped only on a derived row used to be
// wiped within a minute). Derived rows are additionally patched for instant UI feedback
// on server-synced drives.
//
// Exported because the online path needs it too. `writeOrQueue` only applies it when the write
// is queued, which is right for a flag the server owns — but a re-cut (merge, split) is applied
// by the PHONE's own segmenter, from the overlay stores. Wait for the edit to come back down the
// sync journal and the next `rebuildLocal()` (seconds away) undoes it on screen first. Every
// branch here is idempotent, so running it on both paths is safe (see driveActions.commit).
export async function applyOptimistic(kind, p) {
  const now = Math.floor(Date.now() / 1000) // seconds — the server's updated_ts clock
  // The edit time the server will store + echo back (seconds), so the replica row matches the
  // down-sync and edit-time LWW is consistent on both sides. Falls back to now.
  const editedS = Math.floor((p.editedTs ?? Date.now()) / 1000)
  if (kind === 'purpose') {
    // Mirror mileage.set_purpose byte-for-byte so the replica matches the server without a
    // round-trip: a note is its own overlay field (rides with OR without a tag), and a tag
    // write never erases a note it wasn't handed (COALESCE) — see set_purpose's branches.
    const tss = p.startTss || (await tssForIds(p.ids))
    const tagId = p.tagId ?? null
    const noteIn = `${p.note ?? ''}`.trim() || null
    for (const start_ts of tss) {
      if (tagId == null && noteIn == null) {
        // clear → drop an empty overlay row, but keep an excluded row's exclusion
        const prev = await idb.get('trip_purpose', start_ts)
        if (prev?.excluded)
          await idb.put('trip_purpose', { ...prev, tag_id: null, note: null, source: p.source ?? 'user', updated_ts: editedS })
        else await idb.del('trip_purpose', start_ts)
        continue
      }
      const prev = tagId != null ? await idb.get('trip_purpose', start_ts) : null
      // `clearNote` is an authoritative note edit: an empty note blanks the stored one even under
      // a tag (mirrors set_purpose's clear_note branch). Without it, an absent note COALESCEs to
      // the existing one, which is what protects a note from being wiped by a plain re-tag.
      const noteOut = p.clearNote ? noteIn : (noteIn ?? prev?.note ?? null)
      await idb.put('trip_purpose', {
        start_ts, tag_id: tagId, note: noteOut, excluded: 0,
        source: p.source ?? 'user', updated_ts: editedS,
      })
    }
  } else if (kind === 'mileageExclude') {
    const tss = p.startTss || (await tssForIds(p.ids))
    for (const start_ts of tss)
      await idb.put('trip_purpose', {
        start_ts, tag_id: null, note: null, excluded: p.excluded ? 1 : 0,
        source: 'user', updated_ts: editedS,
      })
  } else if (kind === 'hide') {
    // The overlay store is what rebuildLocal honors; the row flip is instant UI.
    // Stored state in BOTH directions (1=hidden, 0=visible) — never a delete: born-hidden
    // jitter loops (auto_hidden) need the explicit 0 to stay unhidden across rebuilds.
    const tss = p.startTss || (await tssForIds(p.ids))
    for (const start_ts of tss) {
      await idb.put('hidden_trips', { start_ts, created_ts: now, state: p.hidden ? 1 : 0, updated_ts: editedS })
    }
    await setHidden(p.ids, p.hidden)
  } else if (kind === 'delete') {
    await purgeDrivesLocal(p.ids, p.startTss)
  } else if (kind === 'merge') {
    // Write the same trip_merges overlay the server keeps (left = earlier leg's end,
    // right = later leg's start): rebuildLocal then actually merges the phone-owned
    // legs. Server-synced legs can't be recombined locally — hide those rows and let
    // down-sync deliver the merged drive.
    // Matched by id OR by start_ts: an undo of an unmerge knows only the legs' stable start
    // timestamps (the ids the unmerge minted are thrown away by the resegment that follows it),
    // and start_ts is the identity the server honours for the same reason. One row per leg —
    // matching on start_ts can hit BOTH the phone's row and the server's copy of the same leg,
    // and a pair like that would fabricate a boundary from a drive's own end to its own start.
    const wantIds = new Set(p.ids || [])
    const wantTss = new Set(p.startTss || [])
    const byTs = new Map()
    for (const d of await idb.getAll('detail_trips')) {
      if (!wantIds.has(d.id) && !wantTss.has(d.start_ts)) continue
      const cur = byTs.get(d.start_ts)
      if (!cur || (d._local && !cur._local)) byTs.set(d.start_ts, d) // the phone's row wins
    }
    const rows = [...byTs.values()].sort((a, b) => a.start_ts - b.start_ts)
    for (let i = 1; i < rows.length; i++) {
      const left_ts = rows[i - 1].end_ts
      const right_ts = rows[i].start_ts
      await idb.put('trip_merges', { left_ts, right_ts, created_ts: now, pk: `${left_ts}|${right_ts}` })
    }
    await setHidden(rows.filter((d) => !d._local).map((d) => d.id), true)
  } else if (kind === 'unmerge') {
    // Drop the merge overlays this drive's layovers came from; the next rebuild re-cuts it into
    // legs. Keyed by the later leg's start (right_ts) — the same stable edge the server deletes on.
    const rows = await idb.getAll('trip_merges')
    const right = new Set(p.rightTss || [])
    for (const m of rows) if (right.has(m.right_ts)) await idb.del('trip_merges', m.pk)
  } else if (kind === 'labelPlace') {
    // Mirror places.label_coordinate's snap decision so a rename is visible NOW, not
    // after the round-trip: rename the place within LABEL_SNAP_KM, else mint a
    // provisional local place. The server's authoritative row arrives on down-sync;
    // provisional ids (>= TEMP_PLACE_BASE) are swept once a synced place lands nearby.
    const { lat, lon, label, address, place_id } = p.body || {}
    if (lat != null && lon != null) {
      const clean = (label || '').trim() || null
      // An explicit place_id is a RENAME of that exact place — resolve it directly, and
      // exempt the fallback scan from the neighbour guard (replacing the old name is the
      // point; the guard would read it as a different place and mint a duplicate).
      const renameIntent = place_id != null
      let best = renameIntent ? await idb.get('places', place_id) : null
      if (!best) {
        const places = await idb.getAll('places')
        // The nearest place we may RENAME: within LABEL_SNAP_KM, and (for a coordinate-only
        // label) not one the user already named something else — that's the neighbour (Big Y
        // vs Walgreens, one plaza), so skip past it to a same-named/unnamed place, or mint.
        // Labeling a stop never clobbers a name you set. Mirrors places.label_coordinate.
        let bestd = LABEL_SNAP_KM
        for (const pl of places) {
          const d = haversineKm(lat, lon, pl.lat, pl.lon)
          if (d >= bestd) continue
          if (clean && !renameIntent) {
            const nm = await idb.get('place_meta', pl.id)
            const ul = (nm?.user_label || '').trim()
            if (ul && ul.toLowerCase() !== clean.toLowerCase()) continue
          }
          best = pl; bestd = d
        }
      }
      if (best) {
        const m = (await idb.get('place_meta', best.id)) || { place_id: best.id }
        await idb.put('place_meta', {
          ...m, place_id: best.id, user_label: clean, updated_ts: editedS,
          ...(address ? { address } : {}),
        })
      } else if (clean) {
        const id = TEMP_PLACE_BASE + (Date.now() % 1_000_000_000)
        await idb.put('places', { id, lat, lon, label: clean })
        await idb.put('place_meta', { place_id: id, user_label: clean, updated_ts: editedS, ...(address ? { address } : {}) })
      }
    }
  } else if (kind === 'split') {
    await idb.put('trip_splits', { at_ts: p.atTs, created_ts: now })
  } else if (kind === 'unsplit') {
    // An exact cut when the caller knows it (it always does for the undo of a split, and for any
    // leg whose `split_of` it resolved) — the seam window is ±30 min, wide enough to swallow a
    // second cut made nearby and rejoin a drive nobody asked about. Keep in step with
    // trips_api.unsplit_trip.
    if (p.atTs != null) {
      await idb.del('trip_splits', p.atTs)
    } else {
      // The split ts sits at the seam: just past this leg's end, or just before its start.
      const near = [
        ...(await idb.getAllRange('trip_splits', p.endTs, p.endTs + SPLIT_SEAM_S)),
        ...(await idb.getAllRange('trip_splits', p.startTs - SPLIT_SEAM_S, p.startTs)),
      ]
      for (const s of near) await idb.del('trip_splits', s.at_ts)
    }
  } else if (kind === 'dismissSuggest') {
    for (const { left_ts, right_ts } of p.pairs || [])
      await idb.put('suggest_dismissed', { left_ts, right_ts, created_ts: now, pk: `${left_ts}|${right_ts}` })
  } else if (kind === 'noticeDismiss') {
    for (const { key, kind: k } of p.items || [])
      await idb.put('notice_state', { key, kind: k, state: 'dismissed', created_ts: now, updated_ts: now })
  } else if (kind === 'routeExclude') {
    const tss = p.startTss || (await tssForIds(p.ids))
    for (const start_ts of tss) {
      if (p.excluded) await idb.put('route_excluded', { start_ts, created_ts: now })
      else await idb.del('route_excluded', start_ts)
    }
  } else if (kind === 'tagUpdate') {
    const rows = await idb.getAll('mileage_tags')
    const t = rows.find((r) => r.id === p.id)
    if (t) {
      const patch = { ...p.patch }
      if ('deductible' in patch) patch.deductible = patch.deductible ? 1 : 0
      await idb.put('mileage_tags', { ...t, ...patch, updated_ts: editedS })
    }
  } else if (kind === 'tagDelete') {
    await idb.del('mileage_tags', p.id)
    // mirror delete_tag: drives on this tag drop to unclassified (and empty overlays go away)
    const purposes = await idb.getAll('trip_purpose')
    for (const tp of purposes) {
      if (tp.tag_id !== p.id) continue
      if (tp.note == null && !tp.excluded) await idb.del('trip_purpose', tp.start_ts)
      else await idb.put('trip_purpose', { ...tp, tag_id: null, updated_ts: now })
    }
  } else if (kind === 'markerCreate' || kind === 'markerUpdate') {
    // markers.js already wrote the row (the phone is the source of truth, online or not);
    // repeating the put here keeps enqueueWrite self-contained and is idempotent.
    await idb.put('markers', p.body)
  } else if (kind === 'markerDelete') {
    await idb.del('markers', p.id)
  } else if (kind === 'tagRuleCreate' || kind === 'tagRuleUpdate') {
    // tagrules.js already wrote the row; repeating the put is idempotent (like markers).
    await idb.put('tag_rules', p.body)
  } else if (kind === 'tagRuleDelete') {
    await idb.del('tag_rules', p.id)
  } else if (kind === 'vehicleCreate' || kind === 'vehicleUpdate') {
    // vehicles.js already wrote the row; repeating the put is idempotent (like tag rules).
    await idb.put('vehicles', p.body)
  } else if (kind === 'vehicleDelete') {
    await idb.del('vehicles', p.id)
  } else if (kind === 'tripVehicle') {
    // The per-drive vehicle overlay, keyed by start_ts like trip_purpose. A null/'' vehicle
    // clears the stamp (drops the row); otherwise upsert it.
    const tss = p.startTss || (await tssForIds(p.ids))
    for (const start_ts of tss) {
      if (p.vehicleId == null || p.vehicleId === '') await idb.del('trip_vehicle', start_ts)
      else await idb.put('trip_vehicle', { start_ts, vehicle_id: p.vehicleId, updated_ts: editedS })
    }
  } else if (kind === 'tagCreate') {
    // temp negative id so the tag lists offline; GC'd once the replay lands and the real
    // (server-id'd) row arrives on down-sync. Note: classifying drives with a brand-new
    // offline tag before reconnect isn't supported (the replay can't remap the temp id).
    const rows = await idb.getAll('mileage_tags')
    const sort = rows.reduce((m, t) => Math.max(m, t.sort ?? 0), -1) + 1
    await idb.put('mileage_tags', {
      id: p.tempId, name: p.body.name, rate: p.body.rate || 0,
      deductible: p.body.deductible ? 1 : 0, color: p.body.color || '#8b98a8', sort, _temp: 1,
    })
  }
}

/** Record an edit made (possibly) offline: update the replica now, queue the replay.
 *  Drive edits get their stable startTss resolved HERE, while the replica rows still
 *  exist — the replay must address the server by start_ts, never by a local id. */
export async function enqueueWrite(kind, payload) {
  if (DRIVE_KINDS.has(kind) && !payload.startTss?.length && payload.ids?.length) {
    payload = { ...payload, startTss: await tssForIds(payload.ids) }
  }
  // Edit-time LWW: stamp the edit time so the replay carries it (driveActions already stamps,
  // but a direct caller may not) — the server applies later-edit-wins from it, and the
  // replica's own copy carries the same stamp so the pull's LWW guard agrees (idb.applyDelta).
  payload.editedTs ??= Date.now()
  await applyOptimistic(kind, payload)
  await idb.add('outbox', { kind, payload, ts: Date.now(), tries: 0 })
}

/**
 * Run a write online, or queue it for offline replay. `apiCall` returns a postJSON result
 * ({ok,status}); a thrown error means the fetch never reached the server (offline) → we
 * enqueue(kind,payload) so it replays later. With no server configured (standalone) the
 * fetch is skipped entirely — queueing is the intended path, not an error fallback.
 * Returns {ok, offline, status} so the caller can show the right toast. This is the
 * single wrapper every offline-capable write uses.
 */
export async function writeOrQueue(apiCall, kind, payload) {
  if (!hasServer()) {
    await enqueueWrite(kind, payload)
    return { ok: true, offline: true }
  }
  try {
    const r = await apiCall()
    return { ok: !!r?.ok, offline: false, status: r?.status }
  } catch (e) {
    await enqueueWrite(kind, payload)
    return { ok: true, offline: true }
  }
}

/** A unique, collision-proof temp id for an offline-created row (negative → never a
 *  server id; the counter keeps two creates in the same millisecond distinct). */
let _tempSeq = 0
export const tempId = () => -(Date.now() * 100 + (_tempSeq++ % 100))

// An op the server definitively rejected (or whose kind we no longer know) moves to
// outbox_dead instead of blocking the queue or being silently dropped.
async function deadLetter(it, reason) {
  console.warn(`[sync] outbox op dead-lettered (${reason}):`, it.kind, it.payload)
  await idb.add('outbox_dead', { ...it, reason, deadTs: Date.now() })
  await idb.del('outbox', it.id)
}

// A replay attempt that throws before reaching the network (a malformed payload after a
// version skew) is indistinguishable from being offline — cap attempts so one poison op
// can't block the queue forever. Generous: 25 ticks ≈ 25 minutes of genuine offline is
// re-counted from zero after every successful flush pass anyway (tries only persist).
const MAX_TRIES = 25

/** Replay queued edits in order. Keeps an op on network failure, 401 (expired/rotated
 *  credential — retry after re-auth) and 5xx (server hiccup); dead-letters it on a
 *  definitive 4xx rejection or an unknown kind. */
export async function flushOutbox() {
  if (!hasServer()) return
  const items = (await idb.getAll('outbox')).sort((a, b) => a.ts - b.ts)
  for (const it of items) {
    const fn = REPLAY[it.kind]
    if (!fn) {
      await deadLetter(it, 'unknown kind')
      continue
    }
    let r
    try {
      r = await fn(it.payload)
    } catch (e) {
      it.tries = (it.tries || 0) + 1
      if (it.tries >= MAX_TRIES) {
        await deadLetter(it, `failed ${it.tries} attempts`)
        continue
      }
      await idb.put('outbox', it)
      return // still offline — stop; retry on the next sync (order preserved)
    }
    if (r && r.ok === false) {
      if (r.status === 401 || (r.status ?? 500) >= 500) return // retryable — keep, stop
      await deadLetter(it, `rejected ${r.status}`)             // definitive 4xx
      continue
    }
    // The temp offline tag has now been created server-side; drop the placeholder so the
    // canonical (real-id) row from down-sync doesn't duplicate it.
    if (it.kind === 'tagCreate' && it.payload.tempId != null) await idb.del('mileage_tags', it.payload.tempId)
    await idb.del('outbox', it.id)
  }
}

/** How many edits are waiting to sync (for a UI badge). */
export async function pendingWrites() {
  return (await idb.getAll('outbox')).length
}

/** How many edits the server rejected (kept in outbox_dead for inspection). */
export async function deadWrites() {
  return (await idb.getAll('outbox_dead')).length
}

// ---- declare: the phone tells the server where its drives begin and end ----

/** How many sealed drives to declare per tick. The backfill enqueues every drive the phone has
 *  ever sealed, and each declaration journals a tombstone for the server row it replaces. */
const DECLARE_BATCH = 200
/** Below this ratio of the phone's fix count, the server is missing enough of a drive that its
 *  own segmentation of it can't be trusted — the uploader's queue dropped them. Re-send. */
const FIX_GAP_RATIO = 0.8
const FIX_UPLOAD_CHUNK = 500

/** A declared drive is a detail_trips row minus the things only the phone keeps: its local id,
 *  the `_local` flag, and the embedded series (heavy, and the server recomputes it anyway). */
const declarePayload = ({ id, _local, series, ...cols }) => cols

/**
 * Hand the server the boundaries of every sealed drive the phone owns, one batch per tick.
 *
 * `window` is what makes the declaration authoritative rather than additive: the phone is
 * stating the COMPLETE set of drives it owns across that span, so a drive missing from the list
 * — merged, split, or deleted on the device — is removed server-side. That means the drives
 * list must be read fresh from the replica, not reconstructed from the queued keys: a key whose
 * row is gone should be absent, and its absence is the instruction.
 */
async function drainDeclareQueue() {
  const queued = (await idb.getMeta(DECLARE_QUEUE, [])) || []
  if (!queued.length) return
  const batch = queued.slice(0, DECLARE_BATCH)
  const from_ts = Math.min(...batch)
  const lastStart = Math.max(...batch)

  // Sealed rows only: an unsealed drive's start_ts can still move, and declaring it would hand
  // the server a boundary the phone is about to change.
  //
  // MANUAL drives are excluded even though they are `_local` (manual.js). A declaration says
  // "here are the drives I SEGMENTED from fixes over this span" — the server adopts each one as
  // origin='phone' and reconciles it against the fix stream. A manual drive has no fix stream:
  // declaring it would re-stamp it as a tracked drive, lose the `manual` origin the whole audit
  // trail rests on, and set `queueFixGaps` hunting for fixes that were never recorded. It gets
  // to the server on its own endpoint (`/api/drives/manual`), and the server's declare sweep
  // knows not to delete what it holds under origin='manual'.
  const floor = await getFloor()
  const drives = (await idb.getAll('detail_trips'))
    .filter((r) => r._local && !isManual(r) && r.end_ts != null && r.start_ts < floor)
    .filter((r) => r.start_ts >= from_ts && r.start_ts <= lastStart)
    .sort((a, b) => a.start_ts - b.start_ts)
  const to_ts = Math.max(lastStart, ...drives.map((d) => d.end_ts))

  const r = await api.declareDrives({ from_ts, to_ts }, drives.map(declarePayload))
  if (!r.ok) throw new Error(`declare rejected ${r.status}`)

  await idb.setMeta(DECLARE_QUEUE, queued.slice(batch.length))
  await queueFixGaps(drives, r.data?.fix_counts || {})
}

/** One-time: declare every drive the phone has already sealed, so the server adopts a history
 *  it segmented for itself long before any of this existed. */
async function backfillDeclarations() {
  if (await idb.getMeta('declare_backfill_v1', 0)) return
  const floor = await getFloor()
  const starts = (await idb.localDriveStartTss()).filter((s) => s < floor)
  await enqueueDeclare(starts)
  await idb.setMeta('declare_backfill_v1', 1)
}

// ---- fix-gap self-healing ----

/** The intervals whose fixes the server is missing, oldest first. */
const FIX_GAP_QUEUE = 'fix_gap_queue'

/** The declaration told us how many fixes the server holds for each drive. Where that falls far
 *  short of what the phone holds, the uploader's queue dropped them under its size cap — which
 *  is the divergence that made the two segmenters disagree in the first place. Queue those
 *  intervals for re-upload: the phone is the durable archive, and the server heals from it. */
async function queueFixGaps(drives, fixCounts) {
  const gaps = []
  for (const d of drives) {
    const mine = await idb.countRange('fixes', d.start_ts, d.end_ts)
    const theirs = fixCounts[String(d.start_ts)] ?? 0
    if (mine > 0 && theirs < FIX_GAP_RATIO * mine) gaps.push([d.start_ts, d.end_ts])
  }
  if (!gaps.length) return
  const q = (await idb.getMeta(FIX_GAP_QUEUE, [])) || []
  await idb.setMeta(FIX_GAP_QUEUE, [...q, ...gaps])
}

/** Re-send one drive's worth of fixes per tick. `/api/ingest` is idempotent on (ts, source), so
 *  a fix the server already has costs an INSERT OR IGNORE and nothing else. */
async function drainFixGaps() {
  const q = (await idb.getMeta(FIX_GAP_QUEUE, [])) || []
  if (!q.length) return
  const [start, end] = q[0]
  const fixes = await idb.getAllRange('fixes', start, end)
  for (let i = 0; i < fixes.length; i += FIX_UPLOAD_CHUNK) {
    const r = await api.ingestFixes(fixes.slice(i, i + FIX_UPLOAD_CHUNK))
    if (!r.ok) throw new Error(`ingest rejected ${r.status}`)
  }
  await idb.setMeta(FIX_GAP_QUEUE, q.slice(1))
  if (fixes.length) console.info(`[sync] re-sent ${fixes.length} fixes for drive ${start}`)
}

// ---- one-time replica repair ----

/**
 * Remove the duplicate drives already sitting in the replica.
 *
 * A server row whose `start_ts` drifted off the phone's row for the same physical drive was
 * invisible to every mechanism we had: `supersede` and `dedupPreferLocal` both keyed on exact
 * equality. Once the phone's row sealed, the pair was permanent, and the drive rendered twice
 * in Drives, in the ledger, and in the totals. `dedupPreferLocal` now hides the server copy and
 * `applyDelta` refuses to re-insert it — but the row is still on disk, and any tag or hide the
 * user set on THAT copy is keyed to a `start_ts` nothing will render again. So: physically drop
 * the row, and rescue its overlays onto the phone's key first.
 *
 * Meta-gated (`dup_repair_v1`) rather than run every launch: it is a full-store scan, and after
 * `applyDelta`'s guard lands no new duplicate can appear. Idempotent regardless — a second run
 * finds nothing.
 *
 * The rescued overlays are on SYNCED stores, so the server may re-offer them at the old
 * `start_ts` on a later pull. Until the server adopts the phone's boundaries and remaps them at
 * the source, that stale key simply dangles: it joins to a drive that no longer exists and that
 * `applyDelta` will not re-insert. Harmless, and not worth a client-side band-aid.
 */
export async function repairDuplicateDrives() {
  if (await idb.getMeta('dup_repair_v1', 0)) return 0
  const rows = await idb.getAll('detail_trips')
  const locals = rows.filter((d) => d._local && d.end_ts != null)
  const localStarts = new Set(locals.map((d) => d.start_ts))
  let removed = 0
  for (const s of rows) {
    if (s._local || s.end_ts == null) continue
    if (localStarts.has(s.start_ts)) continue // boundaries agree: the enrichment cache, keep it
    const own = locals.find((l) => sameDrive(s, l))
    if (!own) continue
    await idb.migrateOverlays(s.start_ts, own.start_ts)
    await idb.del('detail_trips', s.id)
    removed += 1
  }
  await idb.setMeta('dup_repair_v1', 1)
  if (removed) console.info(`[sync] removed ${removed} duplicate server drive(s)`)
  return removed
}

let started = false
/** Start the background sync loop + connectivity/focus triggers. Idempotent. */
export function startSync() {
  if (started) return
  started = true
  // Before the first pull, so the first paint is already free of duplicates. Never fatal: a
  // failed repair leaves the replica exactly as it was, and read-time dedup still hides them.
  repairDuplicateDrives()
    .catch((e) => console.warn('[sync] duplicate repair failed', e))
    .then(syncNow)
  // Skip the tick while the app is backgrounded — the foreground handler below syncs on the
  // way back in, so nothing is lost, and a phone in a pocket stops pulling deltas all day.
  // (The native logger keeps buffering fixes regardless; it doesn't go through here.)
  setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return
    syncNow()
  }, 60_000)
  addEventListener('online', () => {
    syncStatus.update((s) => ({ ...s, online: true }))
    syncNow()
  })
  addEventListener('offline', () => syncStatus.update((s) => ({ ...s, online: false })))
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncNow()
  })
}

// ---- offline reads from the replica ----

/** One drive by id, without scanning the store. Server rows key on a numeric id; a drive the
 *  phone segmented itself keys on `L<start_ts>` — the route param is a string either way. */
async function getDriveByLocalId(id) {
  const s = String(id)
  const direct = await idb.get('detail_trips', s)
  if (direct) return direct
  const n = Number(s)
  return Number.isFinite(n) ? idb.get('detail_trips', n) : undefined
}

/** The tag most recently applied to this drive's origin→destination route, or null. Reads
 *  every drive (the map is cross-drive by nature), so callers gate it on "unclassified". */
async function suggestedTagFor(path) {
  const [drives, purposes] = await Promise.all([
    idb.getAll('detail_trips'),
    idb.getAll('trip_purpose'),
  ])
  return buildSuggestionMap(drives, purposes).get(odKey(path)) ?? null
}

/**
 * Rebuild the /api/trips/recent shape from the replica, fully — including the
 * `start_label`/`dest_label` route and the `suggested_tag_id` route default, which used to
 * be hardcoded null because `places` wasn't replicated. It is now (labels.js), so a drive
 * reads "Home → bankESB" straight from disk instead of showing its raw corridor until the
 * server answers. Nothing here touches the network.
 *
 * `limit: null` returns every drive in the window. The cost of the cap was never the read —
 * every drive is already in memory by the line above, and the cap only trimmed the map + the
 * rows handed back — so a caller that wants to *know* how many drives it has (rather than be
 * quietly handed 300 of them and never told) can ask for all of them and cap its own rendering.
 * That is what the Drives list's "All time" does.
 */
export async function recentTripsLocal({ limit = 300, includeHidden = false, days = null } = {}) {
  const cap = limit == null || limit <= 0 ? Infinity : limit
  const [drives, purposes, places, placeMeta, geoCache, vehiclesOverlay, isSplitLeg] = await Promise.all([
    idb.getAll('detail_trips'),
    idb.getAll('trip_purpose'),
    idb.getAll('places'),
    idb.getAll('place_meta'),
    idb.getAll('geo_cache'),
    idb.getAll('trip_vehicle'),
    splitLegLookup(),
  ])
  const purposeByTs = new Map(purposes.map((p) => [p.start_ts, p]))
  const vehicleByTs = new Map(vehiclesOverlay.map((v) => [v.start_ts, v.vehicle_id]))
  const cutoff = days ? Date.now() / 1000 - days * 86400 : null
  const labeler = makeLabeler({ places, placeMeta, geoCache })
  const deduped = dedupPreferLocal(drives)
  // Route defaults are keyed over ALL drives, not just the visible window (mileage.py).
  const suggestions = buildSuggestionMap(deduped, purposes)

  return deduped
    .filter((d) => (includeHidden ? true : !d.hidden))
    .filter((d) => cutoff == null || d.start_ts >= cutoff)
    .sort((a, b) => b.start_ts - a.start_ts)
    .slice(0, cap)
    .map((d) => {
      const tp = purposeByTs.get(d.start_ts)
      let layovers = []
      try {
        layovers = d.stops ? JSON.parse(d.stops) : []
      } catch (e) {}
      // Only the two endpoints, sliced out of the path JSON — never the whole blob.
      const ends = pathEnds(d.path)
      const a = ends[0]
      const b = ends[ends.length - 1]
      const tagId = tp?.tag_id ?? null
      const excluded = tp?.excluded ? 1 : 0
      // `series` is embedded per-drive for the detail page — drop it from the list rows.
      const { path, stops, series, _ts, ...rest } = d
      return {
        ...rest,
        tag_id: tagId,
        note: tp?.note ?? null,
        excluded,
        source: tagId ? tp?.source ?? null : null, // 'rule:<id>' → the row shows an "auto" glyph
        vehicle_id: vehicleByTs.get(d.start_ts) ?? null,
        layovers,
        // the two track edits, as the lists show them: this drive absorbed a stop (a merge), or
        // it is one half of a cut you made (a split). Both are reversible from its detail page.
        split_leg: isSplitLeg(d),
        has_path: ends.length > 0,
        start_label: a ? labeler.endpointLabel(a[0], a[1]) : null,
        dest_label: b ? labeler.endpointLabel(b[0], b[1]) : null,
        suggested_tag_id: !tagId && !excluded ? (suggestions.get(odKey(ends)) ?? null) : null,
        _local: true,
      }
    })
}

/**
 * The drive just before and just after this one in time, for the detail page's prev/next
 * chevrons. Fully offline: reads the replica, prefers the phone's own rows, skips hidden
 * drives (they're off the Drives list too), and orders by start_ts. `prevId` is the older
 * neighbour, `nextId` the newer; either is null at the ends of the list.
 */
export async function adjacentDriveIds(startTs) {
  const rows = dedupPreferLocal(await idb.getAll('detail_trips'))
    .filter((d) => !d.hidden)
    .sort((a, b) => a.start_ts - b.start_ts)
  const i = rows.findIndex((d) => d.start_ts === startTs)
  if (i < 0) return { prevId: null, nextId: null }
  return {
    prevId: i > 0 ? rows[i - 1].id : null,
    nextId: i < rows.length - 1 ? rows[i + 1].id : null,
  }
}

/**
 * The server's precomputed detail for a drive, tolerant of a drifted `start_ts`.
 *
 * `trip_extra` is keyed by the SERVER's idea of where the drive began, and until the server
 * adopts the phone's boundaries the two can differ by a sample or two — an exact get then
 * misses, and a phone-tracked drive silently loses its time-by-road and engine panels. The
 * nearest row within a few minutes is the same drive: drives are minutes apart at worst, and
 * the drift this corrects is seconds. Reads the 0–1 rows in the window, not the store.
 */
async function tripExtraFor(start_ts) {
  const exact = await idb.get('trip_extra', start_ts)
  if (exact) return exact
  const near = await idb.getAllRange('trip_extra', start_ts - 300, start_ts + 300)
  if (!near.length) return undefined
  return near.reduce((best, r) =>
    Math.abs(r.start_ts - start_ts) < Math.abs(best.start_ts - start_ts) ? r : best)
}

/** The id of whatever drive now spans `ts`, preferring the phone's own row. An edit that re-cuts
 *  a drive replaces it with drives under different ids; this is how the open detail page finds
 *  where it went. Null if nothing covers that moment any more. */
export async function driveIdSpanning(ts) {
  const rows = dedupPreferLocal(await idb.getAll('detail_trips'))
  return rows.find((r) => r.start_ts <= ts && (r.end_ts ?? r.start_ts) >= ts)?.id ?? null
}

// `coverageGapsFor` lived here — it merged the fix-stream silences the local buffer and the
// server each knew about, and the notification centre read it as evidence the tracker had died.
// It is gone, and its absence is deliberate: a gap in the fixes is not evidence of anything. The
// only thing that writes a fix is the phone's location callback, so a parked car and a killed
// tracker are indistinguishable in that stream, and every consumer of this function was, in the
// end, telling the user a lie with a straight face.
//
// The question it was standing in for has a real answer now: the logger keeps a liveness ledger
// and states its own outages (`health.js` → `downtimeFor`). Read that. Do not reintroduce a
// helper that dresses silence up as a finding — that is the whole bug, and it will look
// reasonable again the next time someone reaches for it.

/** Does the phone still hold the raw fixes a drive was segmented from? Re-cutting a drive —
 *  unmerging it, splitting it — means re-segmenting it, and once the buffer below the seal floor
 *  is trimmed there is nothing left to segment. The row survives; the ability to re-cut it
 *  doesn't. Callers say so plainly rather than queueing an edit that can never apply. */
export async function hasFixesFor(start_ts, end_ts) {
  return (await idb.countRange('fixes', start_ts, end_ts)) > 0
}

/**
 * Where this drive would split, computed on device — the `at_ts` an offline split writes
 * to `trip_splits`, and the same one the server's `find_split_point` would pick.
 *
 * ANY drive with a long-enough internal stop can be cut there — not just round trips: a
 * wrongly merged one-way errand chain (store → store → home) needs splitting too.
 * Offered only when the drive has no layover already (an explicit merge outranks a guess).
 */
async function localSplitPoint(d, path) {
  if (d.layover_min || path.length < 2) return null
  const fixes = await idb.getAllRange('fixes', d.start_ts, d.end_ts)
  return fixes.length ? longestInternalStop(fixes) : null
}

/** The split this drive is one half of, if any — a `trip_splits` ts sitting at either seam. */
async function localSplitOf(d) {
  const near = [
    ...(await idb.getAllRange('trip_splits', d.end_ts, d.end_ts + SPLIT_SEAM_S)),
    ...(await idb.getAllRange('trip_splits', d.start_ts - SPLIT_SEAM_S, d.start_ts)),
  ]
  return near.length ? { at_ts: near[0].at_ts } : null
}

/**
 * The same seam test as `localSplitOf`, batched for a whole list: load `trip_splits` once and get
 * back a predicate. A user-cut drive is marked as such wherever it's listed (Drives, Mileage), so
 * a track you edited says so before you open it — otherwise the only place the app admits a drive
 * isn't the one the segmenter cut is inside an overflow menu on its own detail page.
 *
 * Deliberately the same window (and so the same answer) as the detail page's `split_of`: a row
 * that shows the split mark must be a row that offers Rejoin when you open it.
 */
export async function splitLegLookup() {
  return splitSeamPredicate(await idb.getAll('trip_splits').catch(() => []))
}

/**
 * The track edits, keyed by each drive's stable `start_ts` — what the Mileage ledger draws its
 * split/merged marks from.
 *
 * It is a separate read, and not two more fields on the ledger row, because that report is a
 * key-for-key mirror of `backend/mileage.py` (pinned by a golden fixture): a row carries figures
 * the server also computes, and a mark on the drive is not one of those. Drives gets the same two
 * facts inline (`recentTripsLocal`) because ITS rows are the replica's rows, not a report's.
 */
export async function trackEditsByTs() {
  const [drives, isSplitLeg] = await Promise.all([
    idb.getAll('detail_trips').catch(() => []),
    splitLegLookup(),
  ])
  const out = new Map()
  for (const d of dedupPreferLocal(drives)) {
    if (d.start_ts == null) continue
    out.set(d.start_ts, { split: isSplitLeg(d), layover_min: d.layover_min || 0 })
  }
  return out
}

/**
 * Rebuild the /api/trips/{id} shape from the replica for the drive-detail page offline.
 * The replicated detail_trips row already carries the drive's stats, `path`, speed bands,
 * and layovers; trip_purpose + mileage_tags give the mileage classification. The parts the
 * server computes on demand from raw fixes / the route graph — `roads` (time-by-road),
 * `engine`, the raw `pids` bag, the `od` route link, and the high-res speed `series` — aren't
 * replicated, so they degrade honestly (empty/null) and the view shows an offline note. The
 * map still draws the route as a plain polyline from `path` (drawTrip falls back when the
 * per-second series is absent). Throws if the drive isn't in the replica.
 */
export async function tripLocal(id) {
  const d = await getDriveByLocalId(id)
  if (!d) throw new Error('drive not in local replica')

  // Point-gets, not table scans. `trip_extra` carries a per-drive downsampled speed series;
  // getAll-ing it to find one row deserialized every drive's series to open a single drive.
  const [ex, tp, tv, tb, tags, places, placeMeta, geoCache] = await Promise.all([
    tripExtraFor(d.start_ts),
    idb.get('trip_purpose', d.start_ts),
    idb.get('trip_vehicle', d.start_ts),
    idb.get('trip_battery', d.start_ts),
    idb.getAll('mileage_tags'),
    idb.getAll('places'),
    idb.getAll('place_meta'),
    idb.getAll('geo_cache'),
  ])

  const parse = (v, fb) => {
    if (v && typeof v === 'object') return v
    try { return v ? JSON.parse(v) : fb } catch (e) { return fb }
  }
  const path = parse(d.path, [])
  const layovers = parse(d.stops, [])
  const tagsById = new Map(tags.map((t) => [t.id, t]))
  const tagId = tp?.tag_id ?? null
  const excluded = !!tp?.excluded
  const miles = Math.round((d.distance_km || 0) * KM_TO_MI * 10) / 10
  const rate = tagId ? tagsById.get(tagId)?.rate ?? 0 : 0
  // The route-default lookup is the one genuinely cross-drive read here, so it only pays for
  // the scan when the drive is actually unclassified.
  const suggested = !tagId && !excluded ? await suggestedTagFor(path) : null
  const sortedTags = tags.slice().sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.id - b.id)
  const labeler = makeLabeler({ places, placeMeta, geoCache })
  // Split/rejoin work with no server: both read the phone's own fixes and `trip_splits`.
  const sp = await localSplitPoint(d, path)

  const { path: _p, stops: _s, series: _se, _ts, ...rest } = d
  return {
    ...rest,
    path,
    layovers,
    vehicle_id: tv?.vehicle_id ?? null,
    // How much battery this drive cost (Phase 5), from the local trip_battery overlay the
    // native logger fed. Null for drives the phone didn't track (nothing measured it).
    battery: tb && tb.start_pct != null && tb.end_pct != null
      ? { start: tb.start_pct, end: tb.end_pct, used: tb.start_pct - tb.end_pct }
      : null,
    bands: {
      stopped: d.band_stopped, local: d.band_local, surface: d.band_surface,
      arterial: d.band_arterial, highway: d.band_highway,
    },
    // The drive's start/end, named from the replicated places + geocode cache (labels.js).
    stops: labeler.tripStops(path),
    od: null,        // route-graph link — server-only
    roads: parse(ex?.roads, []),   // time-by-road, replicated via trip_extra
    engine: parse(ex?.engine, null), // engine health, replicated via trip_extra
    pids: parse(ex?.pids, null),     // last PID bag, replicated via trip_extra
    split: sp ? { ...sp, label: labeler.endpointLabel(sp.lat, sp.lon) } : null,
    split_of: await localSplitOf(d),
    mileage: {
      tag_id: tagId, note: tp?.note ?? null, excluded, suggested_tag_id: suggested,
      source: tagId ? tp?.source ?? null : null,
      miles, rate: Math.round(rate * 10000) / 10000,
      amount: Math.round(miles * rate * 100) / 100, tags: sortedTags,
    },
    _local: true,
  }
}

/**
 * The drive-detail speed/engine series offline (the chart + map heatmap). Phone-primary
 * order: (1) the drive's OWN embedded series when the phone segmented it (`_local` row —
 * self-sufficient, no server), (2) the server-precomputed series replicated in trip_extra
 * (for drives the phone didn't track), (3) recompute from the device's buffered fixes as a
 * last resort. [] when there's nothing to plot. Mirrors /api/trips/{id}/series (no DEM alt).
 */
export async function tripSeriesLocal(id) {
  const d = await getDriveByLocalId(id)
  if (!d) return []
  const parseSeries = (v) => {
    try {
      const s = typeof v === 'string' ? JSON.parse(v) : v
      return Array.isArray(s) && s.length ? s : null
    } catch (e) {
      return null
    }
  }
  // 1) the phone's own embedded series (authoritative for a drive it captured)
  const own = parseSeries(d.series)
  if (own) return own
  // 2) server enrichment / a drive the phone didn't track — one row, by key
  const ex = await tripExtraFor(d.start_ts)
  const srv = ex && parseSeries(ex.series)
  if (srv) return srv
  // 3) recompute from the raw fix buffer — a key range, not a scan of every fix ever recorded.
  // Empty for a drive sealed long enough ago that its fixes were trimmed; (1) and (2) cover
  // every drive that has a series to show, so this only ever loses an unreplicated stranger.
  const fixes = (await idb.getAllRange('fixes', d.start_ts, d.end_ts)).sort((a, b) => a.ts - b.ts)
  return seriesFromFixes(fixes)
}

/** The mileage tag list from the replica (offline fallback for the shared tags store). */
export async function tagsLocal() {
  const tags = await idb.getAll('mileage_tags')
  return tags.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.id - b.id)
}

/** The multi-vehicle registry from the replica, ordered for display (name, then id). Lets
 *  stores.js populate the `vehicles` store on boot without importing vehicles.js (a cycle). */
export async function vehiclesLocal() {
  const rows = await idb.getAll('vehicles')
  return rows.sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id)))
}
