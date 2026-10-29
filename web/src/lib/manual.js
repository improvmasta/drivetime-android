// Manually-added drives — a drive the user typed in rather than one the phone tracked.
//
// The tester's case is the whole point: a driving business where some trips are logged after
// the fact (phone was dead, tracker was off, a run made in someone else's truck). Those miles
// are real money at tax time, so they have to be in the log — but they must never PRETEND to be
// measured data.
//
// ## Where a manual drive lives (and why it isn't just a detail_trips row)
//
// `rebuildLocal()` re-derives every `_local` detail_trips row from the raw fix buffer on each
// sync tick. A manual drive has NO fixes — nothing to re-derive it from — so a row written only
// to detail_trips is a row waiting to be swept. It would survive today by accident
// (`replaceLocalDetailTrips`'s `covered()` guard can't find a fix at its start_ts), and an
// accident is not an invariant.
//
// So `manual_drives` is the SOURCE OF TRUTH — a start_ts-keyed table synced like any other
// overlay (trip_purpose, trip_vehicle), which rides through the fixes→trips rebuild untouched.
// detail_trips only ever holds a MATERIALIZED copy, re-injected by `materializeManual()` on
// every rebuild. Delete the detail_trips row and the next tick puts it back; delete the
// manual_drives row and the drive is gone. That asymmetry is the design.
//
// The record is FLAT (start_lat, start_lon, …) rather than nested, because it is a row in a
// SQLite table on the server and it comes back down the sync journal in exactly that shape. One
// shape on both sides means a down-synced row and a locally-written one are indistinguishable,
// which is what makes the upsert idempotent when the outbox replays it.
//
// ## Nulls, not zeros
//
// A manual drive knows its distance and its duration. It does NOT know its speeds, its speed
// bands, or how much of it was spent stopped — nobody measured them. Those fields are `null`,
// never 0, because the stats engines are built to SKIP a null and to AVERAGE IN a zero:
// `computeTotals` weights avg speed by moving_min but only over drives with a non-null
// `avg_moving_mph`, and MEDIAN filters nulls (localmileage.js). Write 0 into `avg_moving_mph`
// and every manual drive silently drags the user's average speed toward zero.
//
// `moving_min` IS set (to the drive's duration): the user gave a start and an end, so the driving
// TIME is known even though its composition isn't. That is what makes a manual drive count toward
// the "driving time" total without touching the speed averages.
//
// Deliberately free of any sync.js import: `localseg.rebuildLocal` calls `materializeManual`, and
// sync.js already imports localseg — pulling the outbox in here would close that ring into an
// import cycle. The WRITES (save/delete, which need writeOrQueue + a toast) live with every other
// drive mutation in driveActions.js; this module is the domain and the replica, nothing more.

import { localParts, pyround, haversineKm, KM_TO_MI } from './segment.js'
import { pyRound } from './labels.js'
import * as idb from './idb.js'

/** Manual rows are string-keyed like the phone's own `L<start_ts>` rows (both are `_local`, so
 *  dedupPreferLocal keeps them over any server copy) but carry their own prefix — the id alone
 *  says "a human typed this", with no row read. */
export const manualId = (start_ts) => 'M' + start_ts

/** Is this drive a manual entry? Works on a replica row or a bare id. */
export function isManual(d) {
  const id = typeof d === 'object' && d !== null ? d.id : d
  return typeof id === 'string' && id[0] === 'M'
}

/** Straight-line distance between the endpoints, km. The floor for a sanity check, and the
 *  fallback estimate when there is no router — a real road route is always longer. */
export const crowKm = (a, b) => haversineKm(a.lat, a.lon, b.lat, b.lon)

/** Road distance is never shorter than the crow flies. A typed distance below it is either a
 *  units mix-up or the wrong endpoints — worth saying so before it becomes a tax figure. */
export function distanceSanity({ start, end, distance_km }) {
  if (!start || !end || !distance_km) return null
  const crow = crowKm(start, end)
  if (crow < 0.2) return null // a loop drive has no meaningful floor
  if (distance_km < crow * 0.95) {
    const mi = (crow * KM_TO_MI).toFixed(1)
    return `Shorter than the straight line between these two places (${mi} mi). Check the distance.`
  }
  return null
}

const parsePath = (p) => {
  if (Array.isArray(p)) return p
  try {
    return p ? JSON.parse(p) : []
  } catch (e) {
    return []
  }
}

/**
 * The durable record — one row of `manual_drives`, on the phone and on the server.
 *
 * `draft` is the form's shape: { start: {lat,lon,label}, end: {…}, start_ts, end_ts, … }.
 */
export function buildManualRecord(d) {
  const path = d.path?.length ? d.path : crowPathFromDraft(d)
  return {
    start_ts: d.start_ts,
    end_ts: d.end_ts,
    distance_km: pyround(d.distance_km, 3),
    start_lat: d.start?.lat ?? null,
    start_lon: d.start?.lon ?? null,
    start_label: d.start?.label ?? null,
    end_lat: d.end?.lat ?? null,
    end_lon: d.end?.lon ?? null,
    end_label: d.end?.label ?? null,
    path: JSON.stringify(path),
    // How the geometry was arrived at, so the UI can be honest about the line it draws:
    // 'route' = a real road route from the router; 'crow' = a straight line we made up.
    path_src: d.path_src || (d.path?.length ? 'route' : 'crow'),
    // Optional audit trail. Kept ON the drive (an odometer reading is what the IRS actually asks
    // for) but deliberately NOT chained into a running per-vehicle odometer — that is the number
    // that drifts, and the drift would silently corrupt every later drive.
    start_odo: d.start_odo ?? null,
    end_odo: d.end_odo ?? null,
    note: d.note ?? null,
    updated_ts: Math.floor(Date.now() / 1000),
  }
}

const crowPathFromDraft = (d) =>
  d.start && d.end ? [[d.start.lat, d.start.lon], [d.end.lat, d.end.lon]] : []

/**
 * A record → the detail_trips row the app renders.
 *
 * `path` is a real 2-point line (or the router's road geometry) so the drive gets a map, endpoint
 * labels, and a route-default tag suggestion for free — every one of those is derived from the
 * path's endpoints and nothing else, and a drive without a path is a second-class citizen forever.
 */
export function buildManualRow(m) {
  const start_ts = m.start_ts
  const end_ts = m.end_ts
  const duration_min = end_ts != null ? pyround((end_ts - start_ts) / 60, 2) : null
  const path = parsePath(m.path)
  return {
    id: manualId(start_ts),
    _local: 1,
    _manual: 1,
    start_ts,
    end_ts,
    ...localParts(start_ts),
    n_fixes: 0,
    distance_km: m.distance_km,
    duration_min,
    // The driving time is known (start → end). Its COMPOSITION is not: we have no idea how much
    // was spent stopped at lights, so stopped_min/stop_pct stay null rather than claim zero.
    moving_min: duration_min,
    stopped_min: null,
    stop_pct: null,
    // Nobody measured a speed on this drive. NOT zero — see the header.
    max_mph: null,
    avg_moving_mph: null,
    band_stopped: null,
    band_local: null,
    band_surface: null,
    band_arterial: null,
    band_highway: null,
    hwy_min: null,
    hwy_avg_mph: null,
    hwy_median_mph: null,
    hwy_share_pct: null,
    path: JSON.stringify(path),
    stops: JSON.stringify([]),
    layover_min: null,
    has_obd: 0,
    hidden: 0,
    origin: 'manual',
    path_src: m.path_src || 'crow',
    start_odo: m.start_odo ?? null,
    end_odo: m.end_odo ?? null,
    note: m.note ?? null,
  }
}

/**
 * Teach the endpoint labeller the names the user just typed.
 *
 * Nothing stores a drive's "start → destination": it is derived, per read, from the path's two
 * endpoints via `places` → `geo_cache` (labels.js). So a manual drive to a typed address would
 * render as a bare "Drive" unless the coordinate is already known — which, for the one-off
 * customer visit this feature exists for, it never is.
 *
 * `geo_cache` is precisely the right home: it is the app's "what is at this coordinate" cache,
 * keyed by a ~110 m cell, insert-only, already replicated, and already what `endpointLabel` falls
 * back to. Seeding it means the label works offline, needs no read-path special case, survives the
 * rebuild — and any FUTURE GPS drive that ends at the same spot inherits the name for free.
 *
 * `qlat`/`qlon` are the exact point the name belongs to; `labels.cellNameOk` only uses a cell's
 * name within 130 m of it, so this can't misname the far side of a big cell.
 */
export async function seedEndpointName(lat, lon, label, address = null) {
  if (lat == null || lon == null || !label) return
  const lat_r = pyRound(lat, 3)
  const lon_r = pyRound(lon, 3)
  const pk = `${lat_r}|${lon_r}`
  const existing = await idb.get('geo_cache', pk)
  // Never overwrite a real geocode (or a name the user already gave this cell) with a
  // freshly-typed one — the existing name came from the same place and is at least as good.
  if (existing?.name) return
  await idb.put('geo_cache', {
    pk, lat_r, lon_r,
    name: label,
    address: address || label,
    qlat: lat,
    qlon: lon,
  })
}

/**
 * Re-inject every manual drive into detail_trips. Called from `rebuildLocal()`, because that pass
 * rewrites detail_trips from the fix buffer and a manual drive has no fixes in it. This is what
 * makes a manual row durable rather than incidentally-surviving — and it is also how a manual
 * drive created on ANOTHER device (or restored from a backup) first appears here: it arrives in
 * `manual_drives` on the sync journal, and this materializes the drive the user sees.
 *
 * Cheap: manual drives are typed by hand, so there are tens of them, not tens of thousands.
 */
export async function materializeManual() {
  const recs = await idb.getAll('manual_drives')
  for (const m of recs) await idb.put('detail_trips', buildManualRow(m))
  return recs.length
}

/** Write the record + the row it materializes, and teach the labeller both endpoint names. The
 *  replica half of a save; driveActions.js wraps it with the outbox write and the toast. */
export async function putManual(rec) {
  await idb.put('manual_drives', rec)
  await idb.put('detail_trips', buildManualRow(rec))
  await seedEndpointName(rec.start_lat, rec.start_lon, rec.start_label)
  await seedEndpointName(rec.end_lat, rec.end_lon, rec.end_label)
}

/** Drop the record, the row it materialized, and the overlays keyed to it. The geo_cache names
 *  stay: they describe a place, not a drive, and the next drive there still wants them. */
export async function dropManual(start_ts) {
  await idb.del('manual_drives', start_ts)
  await idb.del('detail_trips', manualId(start_ts))
  await idb.del('trip_purpose', start_ts)
  await idb.del('trip_vehicle', start_ts)
}

/** The record behind a materialized manual row, for the edit form to reopen. */
export const getManual = (start_ts) => idb.get('manual_drives', start_ts)

/** A record → the form's draft shape (the inverse of buildManualRecord). */
export function recordToDraft(m) {
  return {
    start_ts: m.start_ts,
    end_ts: m.end_ts,
    distance_km: m.distance_km,
    start: m.start_lat == null ? null
      : { lat: m.start_lat, lon: m.start_lon, label: m.start_label },
    end: m.end_lat == null ? null
      : { lat: m.end_lat, lon: m.end_lon, label: m.end_label },
    path: parsePath(m.path),
    path_src: m.path_src,
    start_odo: m.start_odo,
    end_odo: m.end_odo,
    note: m.note,
  }
}

/**
 * Drives that overlap [start_ts, end_ts).
 *
 * A manual drive laid over one the phone already tracked double-counts the miles — on a tax
 * return that is the expensive kind of mistake. The form WARNS on this and does not block: a
 * driver may legitimately log a trip made in a second vehicle over the same window, and only he
 * knows that.
 */
export async function overlappingDrives(start_ts, end_ts, { ignoreStartTs = null } = {}) {
  const rows = await idb.getAll('detail_trips')
  return rows.filter((d) => {
    if (d.start_ts === ignoreStartTs) return false
    if (d.hidden) return false
    if (d.start_ts == null || d.end_ts == null) return false
    return d.start_ts < end_ts && start_ts < d.end_ts
  })
}
