// Minimal promise-wrapped IndexedDB for the local-first replica (see ../../LOCAL_FIRST.md).
// One object store per syncable table (keyed by its PK) + a `meta` store for the sync
// cursor. Composite-PK tables get a synthetic `pk` key ("left|right"). No dependency —
// the browser + the Android WebView both ship IndexedDB.

const DB_NAME = 'drivetime'
// v9 adds the four tables the phone needs to name a drive's endpoints itself: places (+ the
// place_meta overlay it was useless without), the two coordinate caches, and trip_splits.
// v10 re-bootstraps the replica so those tables actually arrive — see REBOOTSTRAP_BELOW.
// v11 re-bootstraps to run the new bootstrap PURGE (applyDelta Phase B): the 2026-07-10
// incident where server-deleted trip_purpose rows were resurrected by a purge-less bootstrap
// and drives kept rendering tagged after they were untagged on another client.
// v12 adds the `tag_rules` store (auto-tagging rules engine) — a new synced store, so the
// upgrade resets the cursor (addedSynced) to bootstrap it full.
// v13 adds the multi-vehicle stores `vehicles` (registry) + `trip_vehicle` (which vehicle
// drove a drive) — two new synced stores, so the upgrade resets the cursor to bootstrap them.
// v14 adds the LOCAL-only `trip_battery` overlay (Phase 5 — how much battery a drive cost,
// drained from the native logger). Not a synced store, so the cursor is left untouched.
// v15 adds `notice_state` — the notification centre's durable dismissals (NOTIFICATIONS.md).
// A new synced store, so the upgrade resets the cursor to bootstrap it full.
// v16 adds the LOCAL-only `health` store — the tracker's liveness ledger, drained from the
// native Health buffer. Not a synced store, so the cursor is left untouched (the v14 precedent).
// v17 adds `manual_drives` — drives the user TYPED IN rather than drove with the tracker on
// (manual.js). A new synced store, so the upgrade resets the cursor to bootstrap it full.
// v18 adds the LOCAL-only `elev_cache` store — DEM elevation per ~11 m cell, fetched by the
// phone itself from OpenTopoData (lib/elevation.js) so the silhouette renders with no server.
// Not a synced store, so the cursor is left untouched (the v14 precedent).
// v19 adds the three LOCAL-only Insights stores (INSIGHTS → LOCAL_FIRST.md): `drive_stats`
// (per-drive seal-time extraction: timed ~120 m cell sequence + perf marks — the traversal
// substrate, extracted while the raw fixes still exist), `leg_graph` (the derived, deletable,
// rebuildable comparable-legs cache), and `accel_events` (hard brake/launch events drained
// from the native accel extractor). None are synced; the cursor is left untouched.
const VERSION = 19

// Adding a synced store is not enough to fill it. The journal carries *changes*, and
// places/geo_cache/junction_cache are insert-only: their one-time backfill sits at a fixed
// seq. A client on the older schema drops unknown tables in applyDelta() but still commits
// the cursor, so once it advances past that seq those rows are never offered again and the
// new store stays empty forever (drives then show their corridor — labels.js has no places
// to snap endpoints to). Resetting the cursor makes the next pull a bootstrap: applyDelta's
// upserts are idempotent, and delta(since=0) sends no tombstones.
// Raise to VERSION whenever an upgrade adds a store to STORES, or (as in v11) whenever a
// forced re-bootstrap is the repair itself — here to run the bootstrap purge over every
// stale replica so the 2026-07-10 zombie rows are swept on first load of the new build.
const REBOOTSTRAP_BELOW = 11

// store name -> keyPath. Composite PKs use the synthetic 'pk' set in applyDelta().
const STORES = {
  detail_trips: 'id',
  trip_extra: 'start_ts', // precomputed heavy detail (series/roads/engine/pids) for offline
  trip_purpose: 'start_ts',
  place_meta: 'place_id',
  trip_merges: 'pk',
  hidden_trips: 'start_ts',
  route_excluded: 'start_ts',
  suggest_dismissed: 'pk',
  mileage_tags: 'id',
  // Auto-tagging rules (tagrules.js): map day/time/vehicle conditions → a tag, applied to
  // unclassified drives on the device. Two-way synced, client-minted uuid id like markers.
  tag_rules: 'id',
  // Multi-vehicle registry (vehicles.js) + the per-drive vehicle overlay. Two-way synced;
  // `vehicles` has a client-minted uuid id like tag_rules, `trip_vehicle` is a start_ts
  // overlay like trip_purpose (replay-safe through the fixes→trips rebuild).
  vehicles: 'id',
  trip_vehicle: 'start_ts',
  // What the user has decided about a notification-centre item (NOTIFICATIONS.md). The items
  // themselves are DERIVED live from the replica (an untagged drive, a merge suggestion, a
  // coverage gap) and auto-resolve by no longer being produced; only the decision persists.
  // Keyed "kind|stableId" — a single-column PK, so no synthetic `pk`.
  notice_state: 'key',
  // The driver's waypoints inside a drive (MARKERS.md). Two-way synced as of v8: keyed
  // by a client-minted uuid, indexed on `ts` — the moment along the route that decides
  // which drive owns it. It is deliberately NOT keyed to a drive; see markers.js.
  markers: 'id',
  // The force-split overlay — sibling of trip_merges/hidden_trips, and synced with them so
  // the phone's own segmentation honours a split instead of silently re-merging it.
  trip_splits: 'at_ts',
  // Drives the user typed in (manual.js). This is the SOURCE OF TRUTH for a manual drive —
  // its detail_trips row is only a materialized copy, re-injected on every rebuild. It has to
  // be an overlay for exactly the reason trip_purpose is one: `rebuildLocal` rewrites
  // detail_trips from the raw fix buffer, and a manual drive has no fixes to be rebuilt from.
  manual_drives: 'start_ts',
  // Endpoint naming, entirely on-device (labels.js). `places` is the base table the
  // already-synced `place_meta` overlay annotates; without it the phone held annotations
  // for places it couldn't locate. The two caches are immutable-per-coordinate.
  places: 'id',
  geo_cache: 'pk',
  junction_cache: 'pk',
  meta: 'k',
}

// The offline write queue (P3): pending annotation edits, replayed on reconnect.
// Autoincrement id so ordering is stable and each op has a stable key to delete by.
const OUTBOX = 'outbox'
// Where an op goes when the server definitively rejects it (4xx) or its kind is
// unknown (version skew) — kept for inspection instead of blocking the queue or
// being silently dropped. Separate autoincrement key ('did') so re-adds never clash.
const OUTBOX_DEAD = 'outbox_dead'

// Local-only stores (NOT synced — applyDelta ignores anything outside STORES):
//   fixes — the raw GPS buffer the device fills so it can segment its own drives with no
//   server (segment.js). Keyed by `ts` (integer seconds, mirroring what we'd POST to
//   /api/ingest) so re-appending the same fix is idempotent. See localseg.js.
//   trip_battery — how much battery a drive cost (start_ts → {start_pct, end_pct}), drained
//   from the native WebBatteryBuffer. Phone-local diagnostic, not synced (applyDelta ignores
//   anything outside STORES); backed up with the SPA snapshot like every other store.
//   health — the tracker's liveness ledger (health.js), drained from the native Health buffer:
//   the windows the logger was NOT running, and why. This is the store that lets the app say
//   "you lost 14:02–15:10" as a fact; every other signal it has is an ABSENCE of GPS fixes, and
//   a parked car is indistinguishable from a dead tracker in the fix stream. Keyed by a synthetic
//   `kind|ts` — a `down` row and the `cond` row that follows it are written in the same second,
//   so keying on `ts` alone would have one silently overwrite the other.
//   elev_cache — DEM elevation per rounded-coordinate cell (lib/elevation.js), fetched from
//   OpenTopoData by the phone itself. Keyed "lat,lon" at 4 decimals like the server's old
//   elev_cache; `ele` null is a cached negative (looked, no data).
//   drive_stats — per-drive derived record extracted at seal time (lib/drivestats.js), keyed by
//   the drive's stable `start_ts`: the timed ~120 m cell sequence (the leg-graph's traversal
//   substrate), stopped-time per stretch, and perf marks (fastest 0-60/0-40, hardest braking).
//   Extracted while the drive's raw fixes still exist, because at trim (day 14) they are gone.
//   leg_graph — the comparable-legs graph cache (lib/leggraph.js): derived, deletable,
//   rebuildable; never a source of record.
//   accel_events — hard brake / hard launch events from the native accel extractor
//   (web_events.jsonl → pullEvents), keyed `kind|ts` since two kinds can share a second.
const LOCAL_STORES = {
  fixes: 'ts', trip_battery: 'start_ts', health: 'k', elev_cache: 'k',
  drive_stats: 'start_ts', leg_graph: 'k', accel_events: 'k',
}

// Tables whose PK spans >1 column — their replica rows carry a synthetic 'pk'.
const COMPOSITE = {
  trip_merges: ['left_ts', 'right_ts'],
  suggest_dismissed: ['left_ts', 'right_ts'],
  geo_cache: ['lat_r', 'lon_r'],
  junction_cache: ['lat_r', 'lon_r'],
}

// The trust split (LOCAL_FIRST.md, formerly SERVER_DEMOTION D3): the pull is merge-with-proof,
// never a blind clobber.
//
// OVERLAY_LWW — the user's own decisions. An incoming row (or tombstone) is applied only when
// it is provably NEWER than the replica's copy (strictly greater edit stamp). A row the phone
// wrote and hasn't pushed yet can therefore never be clobbered by any pull, regardless of what
// the server sends — the phone's integrity no longer depends on server correctness.
const OVERLAY_LWW = new Set(['trip_purpose', 'place_meta', 'trip_merges', 'hidden_trips',
  'route_excluded', 'suggest_dismissed', 'mileage_tags', 'tag_rules', 'vehicles',
  'trip_vehicle', 'markers', 'trip_splits', 'notice_state', 'manual_drives'])
// INSERT_ONLY — machine caches (immutable-per-key by design). The pull may fill a key the
// replica lacks and never overwrites one it holds, so a cell the phone geocoded itself stands.
const INSERT_ONLY = new Set(['places', 'geo_cache', 'junction_cache'])

/** The edit stamp an overlay row competes with, in SECONDS. `updated_ts`/`created_ts` are the
 *  columns every overlay table stamps (both seconds); rows predating the stamps compare as
 *  oldest, so the first sync after they ship is a no-op either way. place_meta deliberately
 *  reads ONLY `updated_ts`: its `geocoded_ts`/`inferred_ts` are machine write times, and a
 *  machine pass must never outrank a user's label edit. */
function editStamp(table, row) {
  if (!row) return -1 // absent local row: anything incoming wins
  if (table === 'place_meta') return row.updated_ts || 0
  return Math.max(row.updated_ts || 0, row.created_ts || 0)
}
/** A tombstone's own clock is the journal `_ts` (ms) — the moment the delete happened. */
const tombStamp = (t) => (t._ts ? Math.floor(t._ts / 1000) : 0)

// Stores a bootstrap may PURGE (applyDelta Phase B): server-authoritative overlays + two-way
// synced rows. A bootstrap pull carries no tombstones (backend/sync.py), so a row deleted
// server-side before the bootstrap would otherwise survive forever in the replica ("zombie",
// the 2026-07-10 incident). On a bootstrap we instead treat the payload as authoritative and
// delete replica rows it doesn't mention. detail_trips is handled separately (phone-owned
// protection, see applyDelta). places/geo_cache/junction_cache are DELIBERATELY absent: they
// are insert-only coordinate caches the phone still uses offline — a purge after a server
// restore would only destroy geocodes with nothing to refill them.
const PURGE_ON_BOOTSTRAP = ['trip_purpose', 'hidden_trips', 'route_excluded', 'trip_merges',
  'suggest_dismissed', 'trip_splits', 'trip_extra', 'place_meta', 'mileage_tags', 'markers',
  'tag_rules', 'vehicles', 'trip_vehicle', 'notice_state', 'manual_drives']

/** A client-minted primary key. Markers use one because two marks can share a second and
 *  post-drive marks are inserted between existing ones — neither `ts` nor an ordinal can
 *  key them (MARKERS.md §2). Falls back for the rare context without `randomUUID`. */
export function uuid() {
  const c = globalThis.crypto
  if (c?.randomUUID) return c.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

/**
 * v7 kept `markers` local-only, keyed by an unrounded float `ts` (the only way to dodge
 * same-second collisions) and stamped with a `drive_ts` that never joined back to a drive.
 * v8 rekeys the store to a uuid `id` and syncs it. The store's keyPath can't be altered in
 * place, so: read the old rows, drop the store, recreate it, write them back.
 *
 * The reads are chained off `getAll`'s callback rather than awaited — an `await` inside
 * onupgradeneeded lets the versionchange transaction auto-commit, and the schema changes
 * below would then throw. Pending requests keep it open; this is the one safe idiom.
 */
function rekeyMarkers(db, tx) {
  const grab = tx.objectStore('markers').getAll()
  grab.onsuccess = () => {
    const old = grab.result || []
    db.deleteObjectStore('markers')
    const os = db.createObjectStore('markers', { keyPath: 'id' })
    os.createIndex('ts', 'ts')
    const now = Math.floor(Date.now() / 1000)
    for (const m of old) {
      if (m?.lat == null || m?.lon == null || m?.ts == null) continue
      // Rounding is safe now that `id` — not `ts` — carries uniqueness.
      const ts = Math.round(m.ts)
      os.put({
        id: uuid(), ts, lat: m.lat, lon: m.lon,
        label: null, address: null, intersection: null, label_src: null,
        origin: 'live', created_ts: ts, updated_ts: now,
      })
    }
  }
}

let _db = null
function open() {
  if (_db) return Promise.resolve(_db)
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION)
    req.onupgradeneeded = (ev) => {
      const db = req.result
      const tx = req.transaction
      // Decide before the create loop below: while the rekey's callback is pending the
      // old `markers` store still exists, so the loop must not treat it as already-correct.
      const rekeying = db.objectStoreNames.contains('markers') &&
        tx.objectStore('markers').keyPath === 'ts'
      if (rekeying) rekeyMarkers(db, tx)

      let addedSynced = false
      for (const [name, keyPath] of Object.entries({ ...STORES, ...LOCAL_STORES })) {
        if (db.objectStoreNames.contains(name)) continue
        db.createObjectStore(name, { keyPath })
        if (name in STORES && name !== 'meta') addedSynced = true
      }
      // A fresh install (oldVersion 0) has no cursor to reset — it bootstraps anyway.
      if (ev.oldVersion > 0 && (addedSynced || ev.oldVersion < REBOOTSTRAP_BELOW)) {
        tx.objectStore('meta').put({ k: 'cursor', v: 0 })
      }
      // detail_trips is keyed by the server's volatile autoincrement id, but start_ts is
      // the drive's stable identity — indexed so applyDelta can supersede the rows a
      // server rebuild re-issues under a fresh id (see applyDelta).
      const dt = req.transaction.objectStore('detail_trips')
      if (!dt.indexNames.contains('start_ts')) dt.createIndex('start_ts', 'start_ts')
      // markers are read by `ts` range (which drive spans them) — rekeyMarkers() indexes
      // the store it creates; a fresh install needs the index added here.
      if (!rekeying) {
        const mk = tx.objectStore('markers')
        if (!mk.indexNames.contains('ts')) mk.createIndex('ts', 'ts')
      }
      if (!db.objectStoreNames.contains(OUTBOX)) {
        db.createObjectStore(OUTBOX, { keyPath: 'id', autoIncrement: true })
      }
      if (!db.objectStoreNames.contains(OUTBOX_DEAD)) {
        db.createObjectStore(OUTBOX_DEAD, { keyPath: 'did', autoIncrement: true })
      }
    }
    req.onsuccess = () => {
      _db = req.result
      resolve(_db)
    }
    req.onerror = () => reject(req.error)
  })
}

function reqDone(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/** Composite ("left|right") or scalar key for a {col: val} pk object. */
function keyForPk(table, pkObj) {
  const cols = COMPOSITE[table]
  if (cols) return cols.map((c) => pkObj[c]).join('|')
  return pkObj[STORES[table]] // single-column pk value
}

export async function getAll(store) {
  const db = await open()
  return reqDone(db.transaction(store).objectStore(store).getAll())
}

/** One row by primary key, or undefined. */
export async function get(store, key) {
  const db = await open()
  return reqDone(db.transaction(store).objectStore(store).get(key))
}

export async function put(store, obj) {
  const db = await open()
  const tx = db.transaction(store, 'readwrite')
  tx.objectStore(store).put(obj)
  return txDone(tx)
}

export async function del(store, key) {
  const db = await open()
  const tx = db.transaction(store, 'readwrite')
  tx.objectStore(store).delete(key)
  return txDone(tx)
}

/** Append to an autoincrement store (the outbox); returns the generated key. */
export async function add(store, obj) {
  const db = await open()
  return reqDone(db.transaction(store, 'readwrite').objectStore(store).add(obj))
}

/** Delete every row whose key falls in [lower, upper] (e.g. a deleted drive's fixes). */
export async function delRange(store, lower, upper) {
  const db = await open()
  const tx = db.transaction(store, 'readwrite')
  tx.objectStore(store).delete(IDBKeyRange.bound(lower, upper))
  return txDone(tx)
}

/** Every row with a primary key >= `lower`, ascending. The rebuild window: `rebuildLocal`
 *  re-segments only the fixes at or after the seal floor, so a year of buffered GPS is never
 *  deserialized to segment this morning's drive (localseg.js). */
export async function getAllFrom(store, lower) {
  const db = await open()
  const os = db.transaction(store).objectStore(store)
  return reqDone(os.getAll(IDBKeyRange.lowerBound(lower)))
}

/** Every row with a primary key in [lower, upper], ascending — e.g. one drive's slice of the
 *  fix buffer, without deserializing every other drive's. */
export async function getAllRange(store, lower, upper) {
  const db = await open()
  const os = db.transaction(store).objectStore(store)
  return reqDone(os.getAll(IDBKeyRange.bound(lower, upper)))
}

/** How many rows have a primary key >= `lower` — the windowed half of `count`. */
export async function countFrom(store, lower) {
  const db = await open()
  const os = db.transaction(store).objectStore(store)
  return reqDone(os.count(IDBKeyRange.lowerBound(lower)))
}

/** Rows whose `ts` index falls in [lower, upper], ascending. Markers are keyed by uuid but
 *  *addressed* by time — this is how a drive finds the markers it spans (MARKERS.md §1). */
export async function getAllByTs(store, lower, upper) {
  const db = await open()
  const ix = db.transaction(store).objectStore(store).index('ts')
  return reqDone(ix.getAll(IDBKeyRange.bound(lower, upper)))
}

/** Delete every row whose `ts` index falls in [lower, upper] (a deleted drive's markers). */
export async function delRangeByTs(store, lower, upper) {
  const db = await open()
  const tx = db.transaction(store, 'readwrite')
  const os = tx.objectStore(store)
  const req = os.index('ts').getAllKeys(IDBKeyRange.bound(lower, upper))
  req.onsuccess = () => {
    for (const k of req.result) os.delete(k)
  }
  return txDone(tx)
}

/** How many rows have a key in [lower, upper] — e.g. "does the phone hold raw fixes for
 *  this drive?" without materializing them. */
export async function countRange(store, lower, upper) {
  const db = await open()
  const os = db.transaction(store).objectStore(store)
  return reqDone(os.count(IDBKeyRange.bound(lower, upper)))
}

/** Upsert many rows into a keyPath store in one transaction (e.g. buffering fixes). */
export async function putMany(store, rows) {
  if (!rows?.length) return
  const db = await open()
  const tx = db.transaction(store, 'readwrite')
  const os = tx.objectStore(store)
  for (const r of rows) os.put(r)
  return txDone(tx)
}

/**
 * Swap out the device-segmented detail_trips (rows flagged `_local`) for a fresh set, in one
 * transaction, leaving server-synced rows untouched. `newRows` must already carry `_local` +
 * their local ids.
 *
 * Scoped to the rebuild window, twice over. A local row is replaced only if it sits at or above
 * `floor` AND `covered(start_ts)` says the fixes it was segmented from are still buffered.
 * Everything else is **sealed**: the row already embeds its own path/stops/series, so it is
 * complete on its own, and deleting it would destroy a drive nothing can re-derive.
 *
 * Both guards are load-bearing. The floor is the ordinary case. `covered` catches the sharp
 * one: `unsealedFloor` drags the floor back across drives whose fixes were long since trimmed
 * (to re-cut a merge), and without it this pass would sweep every sealed row in between and
 * re-insert only the handful it could still segment. A drive's `start_ts` IS one of its fixes
 * (`seg[0].ts`), so "is there still a fix at exactly `start_ts`" is an exact coverage test.
 *
 * Local rows are identified by their key TYPE, not by reading them: the device mints string
 * ids (`L<start_ts>`), the server's are numbers — the same test `supersede()` uses. That keeps
 * this off the row bodies, which carry a `path` and a 150-point `series` each.
 *
 * MANUAL drives (`M<start_ts>`, manual.js) are string-keyed too, and this pass must never touch
 * them: they are re-injected from the `manual_drives` store, not derived from fixes, so there is
 * nothing here that could put one back. They happen to be spared by `covered()` as well (no fix
 * exists at their start_ts), but that is a coincidence of having no GPS — not a guarantee. The
 * explicit prefix test is the guarantee.
 *
 * Keys are collected before anything is written: a delete-as-you-cursor pass would race the
 * puts below (both address `start_ts >= floor`) and could drop a row it had just inserted.
 */
export async function replaceLocalDetailTrips(newRows, floor = 0, covered = () => true) {
  const db = await open()
  const tx = db.transaction('detail_trips', 'readwrite')
  const os = tx.objectStore('detail_trips')
  const doomed = []
  const cur = os.index('start_ts').openKeyCursor(IDBKeyRange.lowerBound(floor))
  cur.onsuccess = () => {
    const c = cur.result
    if (c) {
      const k = c.primaryKey
      if (typeof k === 'string' && k[0] !== 'M' && covered(c.key)) doomed.push(k)
      c.continue()
      return
    }
    for (const k of doomed) os.delete(k)
    for (const r of newRows) os.put(r)
  }
  return txDone(tx)
}

/** The greatest drive `start_ts` at or before `ts` — i.e. the start of the drive that spans
 *  `ts`. Used to widen the rebuild window back over a sealed drive when a merge/split
 *  boundary inside it changes (localseg.unsealedFloor). Walks one cursor entry. */
export async function startTsAtOrBefore(ts) {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const req = ix.openKeyCursor(IDBKeyRange.upperBound(ts), 'prev')
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result ? req.result.key : null)
    req.onerror = () => reject(req.error)
  })
}

/** The `start_ts` of every drive the phone segmented itself, ascending. Reads index keys only —
 *  no row bodies, each of which carries a `path` and a 150-point `series`. */
export async function localDriveStartTss() {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const req = ix.openKeyCursor()
  const out = []
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const c = req.result
      if (!c) return resolve(out)
      if (typeof c.primaryKey === 'string') out.push(c.key)
      c.continue()
    }
    req.onerror = () => reject(req.error)
  })
}

/** Does the phone hold its OWN (device-segmented) row for this drive? That row is the
 *  ownership marker: it is written only by `rebuildLocal` from raw fixes the device
 *  captured, and it now outlives those fixes (sealed rows above). See protectedTombstones. */
export async function hasLocalDrive(start_ts) {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const keys = await reqDone(ix.getAllKeys(start_ts))
  return keys.some((k) => typeof k === 'string')
}

/** Same rule as `localseg.sameDrive`, duplicated because localseg imports THIS module and the
 *  back-import would cycle. Keep the two identical. */
function sameSpan(aStart, aEnd, bStart, bEnd) {
  const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart)
  const dur = (s, e) => Math.max(1, e - s)
  return overlap >= 0.5 * Math.min(dur(aStart, aEnd), dur(bStart, bEnd))
}

/**
 * Does a drive the phone segmented itself overlap `[start_ts, end_ts]` enough to BE that drive?
 *
 * `hasLocalDrive` answers the same question only when both producers agreed on the boundary.
 * They often don't (see localseg.sameDrive), and a server row whose start drifted a sample is
 * a duplicate of the phone's row, not a drive of its own. This finds the phone's row anyway.
 *
 * Walks the start_ts index backwards from `end_ts`: a local drive can only overlap if it starts
 * at or before `end_ts`, and since drives are disjoint their ends ascend too — so the first
 * local row ending before `start_ts` proves nothing earlier can reach the interval, and we stop.
 * Reads row bodies only for string-keyed (phone-owned) rows.
 *
 * Its own read tx: safe to await BEFORE applyDelta's write tx opens, never inside it.
 */
export async function localRowSpanning(start_ts, end_ts) {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const req = ix.openCursor(IDBKeyRange.upperBound(end_ts), 'prev')
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const c = req.result
      if (!c) return resolve(false)
      if (typeof c.primaryKey === 'string' && c.value?.end_ts != null) {
        if (sameSpan(c.value.start_ts, c.value.end_ts, start_ts, end_ts)) return resolve(true)
        if (c.value.end_ts < start_ts) return resolve(false)
      }
      c.continue()
    }
    req.onerror = () => reject(req.error)
  })
}

/** The replica row — phone-owned OR server-synced — that STRICTLY contains `ts`
 *  (start_ts < ts < end_ts), or null. Used to find the row a split ts falls inside so it can be
 *  cut from its embedded track (localseg.applySealedSplits): a phone `_local` row from its own
 *  series, a server row (imported, server since turned off) adopted from its replicated trip_extra
 *  series. Strict bounds so a ts sitting exactly on an existing boundary isn't re-split.
 *
 *  Walks the start_ts index backwards from `ts`: the newest drive starting at or before `ts`
 *  either contains it or ends before it (drives are disjoint, so ends ascend with starts), and
 *  nothing earlier can reach past it. */
export async function rowSpanningAt(ts) {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const req = ix.openCursor(IDBKeyRange.upperBound(ts), 'prev')
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const c = req.result
      if (!c) return resolve(null)
      const v = c.value
      if (v?.end_ts != null) {
        if (v.start_ts < ts && ts < v.end_ts) return resolve(v)
        if (v.end_ts <= ts) return resolve(null) // newest drive ≤ ts; nothing spans it
      }
      c.continue()
    }
    req.onerror = () => reject(req.error)
  })
}

/** The phone's own row immediately AFTER `start_ts`, or null — the adjacency partner a rejoin
 *  re-merges with (localseg.applySealedRejoins). */
export async function nextLocalRow(start_ts) {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const req = ix.openCursor(IDBKeyRange.lowerBound(start_ts, true))
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const c = req.result
      if (!c) return resolve(null)
      if (typeof c.primaryKey === 'string') return resolve(c.value)
      c.continue()
    }
    req.onerror = () => reject(req.error)
  })
}

/** The phone's own row immediately before `start_ts`, or null. A merge overlay names its right
 *  leg by `start_ts` but its left leg by an `end_ts` that the trailing trim can move (detail.py
 *  `_load_merges`), so the left leg is found by adjacency, never by matching that key. */
export async function prevLocalRow(start_ts) {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const req = ix.openCursor(IDBKeyRange.upperBound(start_ts, true), 'prev')
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const c = req.result
      if (!c) return resolve(null)
      if (typeof c.primaryKey === 'string') return resolve(c.value)
      c.continue()
    }
    req.onerror = () => reject(req.error)
  })
}

/** The spans of the phone's own drives at or after `floor` — exactly the rows a rebuild of that
 *  window may replace. Reads bodies (for `end_ts`), so it is scoped to the window rather than
 *  the store: a `_local` row carries a path and a 150-point series. */
export async function localRowSpansFrom(floor) {
  const db = await open()
  const ix = db.transaction('detail_trips').objectStore('detail_trips').index('start_ts')
  const req = ix.openCursor(IDBKeyRange.lowerBound(floor))
  const out = []
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const c = req.result
      if (!c) return resolve(out)
      if (typeof c.primaryKey === 'string' && c.value?.end_ts != null) {
        out.push({ start_ts: c.value.start_ts, end_ts: c.value.end_ts })
      }
      c.continue()
    }
    req.onerror = () => reject(req.error)
  })
}

/** Every drive overlay is keyed by `start_ts`, so a drive whose identity moves takes them all. */
export const OVERLAY_STORES = ['trip_purpose', 'hidden_trips', 'route_excluded', 'trip_extra',
  'trip_vehicle']

/**
 * Move a drive's overlays from one `start_ts` to another — used wherever a drive's identity is
 * reconciled: a duplicate server row collapsing onto the phone's row (sync.repairDuplicateDrives),
 * and a re-derived window row whose boundary shifted (localseg.rebuildLocal).
 *
 * Only where the destination key is VACANT. If the user classified both keys, the destination's
 * own classification is the one that stands — deterministic, never a merge of two tags.
 */
export async function migrateOverlays(fromTs, toTs) {
  if (fromTs === toTs) return
  for (const store of OVERLAY_STORES) {
    const src = await get(store, fromTs)
    if (!src) continue
    if (!(await get(store, toTs))) await put(store, { ...src, start_ts: toTs })
    await del(store, fromTs)
  }
}

/** Row count of a store (cheap — doesn't materialize the rows). */
export async function count(store) {
  const db = await open()
  return reqDone(db.transaction(store).objectStore(store).count())
}

/** The largest primary key in a store, or null when empty. Walks one cursor entry — it does
 *  NOT materialize the rows, so `rebuildLocal` can ask "did the fix buffer grow?" without
 *  reading a year of GPS back out of IndexedDB. */
export async function maxKey(store) {
  const db = await open()
  const req = db.transaction(store).objectStore(store).openKeyCursor(null, 'prev')
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result ? req.result.key : null)
    req.onerror = () => reject(req.error)
  })
}

/** All primary keys at/after `lower` — keys only, so scanning the fix buffer for
 *  coverage gaps never materializes the rows. */
export async function keysFrom(store, lower) {
  const db = await open()
  const range = IDBKeyRange.lowerBound(lower)
  return reqDone(db.transaction(store).objectStore(store).getAllKeys(range))
}

/** The smallest primary key in a store, or null when empty — maxKey's mirror. */
export async function minKey(store) {
  const db = await open()
  const req = db.transaction(store).objectStore(store).openKeyCursor(null, 'next')
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result ? req.result.key : null)
    req.onerror = () => reject(req.error)
  })
}

/**
 * True once the replica holds anything usable offline: we've synced at least once
 * (cursor set), or the device has segmented its own drives / buffered raw fixes. This is
 * the signal that the app can boot straight into local mode instead of the /login shell
 * when the server is unreachable (B7 / STANDALONE.md).
 */
export async function hasLocalData() {
  if (await getMeta('cursor', 0)) return true
  if (await getMeta('standalone', 0)) return true // native no-server mode (A3) opts in explicitly
  for (const s of ['detail_trips', 'fixes']) {
    if (await count(s)) return true
  }
  return false
}

/** Every object store in the open DB — synced + local + outboxes. The backup exporter
 *  iterates this instead of a hardcoded list so a store added in a future schema version
 *  is captured without anyone remembering to update backup.js. */
export async function storeNames() {
  const db = await open()
  return Array.from(db.objectStoreNames)
}

/** Delete every row in a store (restore wipes before it writes). */
export async function clear(store) {
  const db = await open()
  const tx = db.transaction(store, 'readwrite')
  tx.objectStore(store).clear()
  return txDone(tx)
}

export async function getMeta(key, fallback = null) {
  const db = await open()
  const row = await reqDone(db.transaction('meta').objectStore('meta').get(key))
  return row ? row.v : fallback
}

export async function setMeta(key, v) {
  const db = await open()
  const tx = db.transaction('meta', 'readwrite')
  tx.objectStore('meta').put({ k: key, v })
  return txDone(tx)
}

/**
 * Which server `detail_trips` tombstones must NOT be applied.
 *
 * Only the phone tracks. `detail_trips` is a DERIVED table the server recomputes, and its
 * rebuild is a DELETE + re-INSERT under a fresh autoincrement id — so the server streams
 * "drive N is gone" tombstones as ordinary churn (up to once per 20s while driving). If a
 * server-side bug leaves a drive un-rebuilt, that tombstone is indistinguishable from a
 * real deletion and silently erases a drive the phone itself recorded. It has happened.
 *
 * So: a server tombstone may never remove a drive the phone captured. Those the phone can
 * (and does) re-derive itself; the server row is only a cache. Drives the phone never
 * tracked (pre-app history, another device) are server-owned — delete those.
 *
 * Ownership is proven two ways, and the ORDER matters. The phone's own `_local` row is the
 * durable marker: it is minted only from fixes the device captured, and it survives being
 * sealed. Raw-fix coverage is the secondary proof — still exact inside the rebuild window,
 * and it covers the one gap the row can't: a first-ever sync drains native fixes and applies
 * the delta *before* `rebuildLocal` has minted any row for them.
 *
 * Between them sits the case that made a drive render twice. A server row whose `start_ts`
 * drifted off the phone's (different fix streams, different leading trim) is a DUPLICATE of a
 * phone row, not a drive of its own — and the phone naturally holds fixes across its interval,
 * because they are the same drive's fixes. So the raw-fix fallback would protect that duplicate
 * against its own tombstone, forever. It must be caught first: if a local row SPANS the row
 * being tombstoned, the local row is the protection and the server's copy is free to die.
 * Nothing server-side can reconcile these rows until that tombstone is allowed through.
 *
 * A *user's* delete is unaffected: it goes through the `delete` outbox op, whose
 * `purgeDrivesLocal` drops the local row AND the raw fixes, so the drive stops being
 * phone-owned before its tombstone lands.
 *
 * Reads run in their own transactions, before the write tx opens — an await between two
 * IDB requests can let a shared transaction auto-commit.
 */
/** Drop other SERVER rows for this drive's start_ts — the same drive re-issued under a new
 *  autoincrement id by a rebuild. Local rows (string `L…` ids) are the phone's own and are
 *  left alone; the read-time dedupPreferLocal still prefers them. Fire-and-forget inside
 *  the caller's write tx (chained off the index request, so the tx stays open). */
function supersede(os, row) {
  const req = os.index('start_ts').getAllKeys(row.start_ts)
  req.onsuccess = () => {
    for (const k of req.result) if (typeof k === 'number' && k !== row.id) os.delete(k)
  }
}

async function protectedTombstones(tombs) {
  const keep = new Set()
  for (const t of tombs) {
    const id = keyForPk('detail_trips', t._pk)
    const row = await get('detail_trips', id)
    if (!row || row.start_ts == null || row.end_ts == null) continue
    // Boundaries agree: the phone owns this drive, and the server row is its enrichment cache.
    if (await hasLocalDrive(row.start_ts)) { keep.add(id); continue }
    // Boundaries drifted: this server row duplicates a phone row. Let its tombstone apply.
    if (await localRowSpanning(row.start_ts, row.end_ts)) continue
    if (await countRange('fixes', row.start_ts, row.end_ts)) keep.add(id)
  }
  return keep
}

/**
 * Apply a /api/sync delta: upsert live rows, delete tombstones. `tables` is
 * { tableName: [row | {_deleted, _pk}] }. Idempotent — re-applying is safe.
 *
 * With `{ bootstrap: true }` (a since=0 pull, which sends no tombstones) it ALSO runs a purge
 * pass — see bootstrapPurge — so rows deleted server-side before the bootstrap don't linger.
 *
 * Three `detail_trips` rules keep the phone authoritative without letting the server's
 * rebuild churn accumulate: a tombstone for a drive the phone tracked is IGNORED
 * (protectedTombstones); a freshly-inserted row SUPERSEDES any other server row with
 * the same start_ts — so the row an ignored tombstone kept alive is replaced, not doubled,
 * the moment the server re-issues that drive under a new id; and an insert that DUPLICATES a
 * phone row under a drifted start_ts is dropped entirely, because supersede keys on exact
 * equality and would let it accumulate as a second copy of a drive the phone already owns.
 * Local (`_local`, `L…`) rows are never touched by any of the three.
 *
 * A server row at a phone row's EXACT start_ts is kept, deliberately: it carries server-only
 * enrichment and the read-time `dedupPreferLocal` already hides it behind the phone's row.
 *
 * The overlap lookups run in a pre-pass, before the write tx opens — an await between two IDB
 * requests can let a shared transaction auto-commit.
 */
export async function applyDelta(tables, { bootstrap = false } = {}) {
  const names = Object.keys(tables).filter((t) => STORES[t] && tables[t]?.length)
  // Returned (below) so the caller can tell a delta that changed something the user is looking
  // at from one that changed nothing. It used to return void, and sync.js therefore had no way
  // to know a pull had landed new drives — a mounted list stayed on its snapshot until something
  // else happened to invalidate it.

  // Phase A — upsert live rows + apply explicit tombstones. Skipped when there are no rows to
  // write (a bootstrap can legitimately be all-empty, e.g. `{trip_purpose: []}`), but Phase B
  // below still runs in that case — hence no early return, unlike before.
  if (names.length) {
    const tombs = (tables.detail_trips || []).filter((r) => r._deleted)
    const keep = tombs.length ? await protectedTombstones(tombs) : new Set()

    const shadowed = new Set()
    for (const r of tables.detail_trips || []) {
      if (r._deleted || r.start_ts == null || r.end_ts == null) continue
      if (await hasLocalDrive(r.start_ts)) continue
      if (await localRowSpanning(r.start_ts, r.end_ts)) shadowed.add(r.id)
    }

    // LWW / insert-only pre-pass (reads in their own txs, before the write tx opens — the
    // IDB idiom used throughout this function). `stale` collects the incoming rows and
    // tombstones the replica's own copy outranks; the write tx below just skips them.
    const stale = new Set()
    const skey = (table, key) => table + ' ' + key
    for (const table of names) {
      const lww = OVERLAY_LWW.has(table)
      const insertOnly = INSERT_ONLY.has(table)
      if (!lww && !insertOnly) continue
      for (const row of tables[table]) {
        const key = row._deleted
          ? keyForPk(table, row._pk)
          : COMPOSITE[table] ? COMPOSITE[table].map((c) => row[c]).join('|') : row[STORES[table]]
        const local = await get(table, key)
        if (local == null) continue // nothing to protect — inserts always land
        if (insertOnly && !row._deleted) { stale.add(skey(table, key)) } // never overwrite a cell
        else if (lww) {
          const incoming = row._deleted ? tombStamp(row) : editStamp(table, row)
          if (incoming <= editStamp(table, local)) stale.add(skey(table, key))
        }
      }
    }

    const db = await open()
    const tx = db.transaction(names, 'readwrite')
    for (const table of names) {
      const os = tx.objectStore(table)
      for (const row of tables[table]) {
        if (row._deleted) {
          const key = keyForPk(table, row._pk)
          if (table === 'detail_trips' && keep.has(key)) continue  // phone-owned: server can't delete it
          if (stale.has(skey(table, key))) continue  // the replica's row is newer than the delete
          os.delete(key)
        } else {
          if (table === 'detail_trips' && shadowed.has(row.id)) continue  // duplicate of a phone row
          const obj = COMPOSITE[table]
            ? { ...row, pk: COMPOSITE[table].map((c) => row[c]).join('|') }
            : row
          const key = COMPOSITE[table] ? obj.pk : obj[STORES[table]]
          if (stale.has(skey(table, key))) continue  // not provably newer than the phone's copy
          os.put(obj)
          if (table === 'detail_trips' && obj.start_ts != null) supersede(os, obj)
        }
      }
    }
    await txDone(tx)
  }

  // Phase B — a bootstrap carries no tombstones, so reconcile deletes by treating the payload
  // as authoritative and purging replica rows it doesn't mention (see bootstrapPurge). This is
  // what sweeps the 2026-07-10 zombies. It runs even when Phase A found nothing to write.
  if (bootstrap) await bootstrapPurge(tables)
  return names
}

/**
 * Bootstrap reconcile (Phase B). A bootstrap `/api/sync?since=0` deliberately sends no
 * tombstones (backend/sync.py), so a row deleted server-side before the bootstrap would
 * otherwise linger forever in the replica. Here the payload is authoritative: for each
 * PURGE_ON_BOOTSTRAP store the payload *mentions* (membership `t in tables`, so an empty array
 * still purges but an absent key — older server / partial payload — is left alone), delete any
 * replica key the payload didn't carry.
 *
 * detail_trips is special: a stale row can be a phone-owned drive the server can't delete, so
 * only NUMERIC server ids are candidates and they run through the existing protectedTombstones.
 *
 * IDB idiom (see the note above applyDelta): never await between two requests of the same open
 * transaction — collect every doomed key in read txs first, then open one write tx per store.
 */
async function bootstrapPurge(tables) {
  const db = await open()
  for (const t of PURGE_ON_BOOTSTRAP) {
    if (!(t in tables)) continue
    const present = new Set()
    for (const row of tables[t]) {
      if (row._deleted) continue
      present.add(COMPOSITE[t] ? COMPOSITE[t].map((c) => row[c]).join('|') : row[STORES[t]])
    }
    const allKeys = await reqDone(db.transaction(t).objectStore(t).getAllKeys())
    let doomed = allKeys.filter((k) => !present.has(k))
    // Offline temp tags carry negative ids and are GC'd by their own replay landing, not swept
    // by a bootstrap that predates it (see sync.enqueueWrite tagCreate).
    if (t === 'mileage_tags') doomed = doomed.filter((k) => !(typeof k === 'number' && k < 0))
    if (!doomed.length) continue
    const tx = db.transaction(t, 'readwrite')
    const os = tx.objectStore(t)
    for (const k of doomed) os.delete(k)
    await txDone(tx)
  }

  if ('detail_trips' in tables) {
    const live = new Set()
    for (const row of tables.detail_trips) if (!row._deleted && row.id != null) live.add(row.id)
    const allKeys = await reqDone(
      db.transaction('detail_trips').objectStore('detail_trips').getAllKeys())
    // Only server-issued numeric ids are candidates; the phone's own `L…`/`_local` string ids
    // are never deleted by the server (dedupPreferLocal keeps them at read time).
    const staleIds = allKeys.filter((k) => typeof k === 'number' && !live.has(k))
    if (!staleIds.length) return
    const keep = await protectedTombstones(staleIds.map((id) => ({ _deleted: true, _pk: { id } })))
    const tx = db.transaction('detail_trips', 'readwrite')
    const os = tx.objectStore('detail_trips')
    for (const id of staleIds) if (!keep.has(id)) os.delete(id)
    await txDone(tx)
  }
}
