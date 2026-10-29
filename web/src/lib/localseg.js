// Device-side segmentation: turn the local raw-fix buffer into detail_trips in the
// replica so the phone produces AND OWNS its own drives with NO server (phone-primary —
// see [[drivetime-phone-primary]] / GO_TO_MARKET.md / LOCAL_FIRST.md). segment.js is the
// engine (a verified port of backend/detail.py); this wires it to IndexedDB.
//
// Phone-primary: the device segments its OWN fixes into full drives — stats, bands, path,
// AND the speed/engine `series` (embedded, so the drive's detail renders offline without a
// server round-trip). Those local rows (string id `L<start_ts>`, `_local` flag) are
// AUTHORITATIVE for the drives the phone captured. The server is support: it backs the
// same data up, repopulates a wiped phone, and ENRICHES with things only it can compute
// (Valhalla roads/route-graph, geocoded labels, elevation) — grafted onto the phone's
// drives by start_ts. A server-synced detail_trips row is used only for drives the phone
// has no fixes for (pre-app history, another device). Read-time dedup prefers the LOCAL row.
//
// The pure functions (computeLocalTrips/dedupPreferLocal) hold the logic and are unit
// tested in node (tests/localseg.test.mjs); appendFixes/rebuildLocal are the thin IDB glue.

import { segmentFixes, seriesFromFixes, computeTrip, pyround, KM_TO_MI } from './segment.js'
import * as idb from './idb.js'
import { materializeManual } from './manual.js'

export const localId = (start_ts) => 'L' + start_ts

/** A replica row stores path/stops/series as JSON text; a freshly computed one has them live. */
const parseJson = (v, fb) => {
  if (v && typeof v === 'object') return v
  try { return v ? JSON.parse(v) : fb } catch (e) { return fb }
}
const num = (v) => (v == null ? 0 : v)
/** max/min over the values that exist, null when neither drive measured it. */
const pick = (fn, a, b) => (a == null ? (b ?? null) : b == null ? a : fn(a, b))
/** A weighted mean of two optional measurements — the weights of absent ones don't count. */
function weighted(aVal, aW, bVal, bW) {
  const pairs = [[aVal, aW], [bVal, bW]].filter(([v, w]) => v != null && w > 0)
  if (!pairs.length) return null
  const w = pairs.reduce((s, [, x]) => s + x, 0)
  return pairs.reduce((s, [v, x]) => s + v * x, 0) / w
}

/** Downsample to `points` the way `seriesFromFixes` does, so a merged drive's chart carries the
 *  same number of plot points as any other. */
function resample(series, points = 150) {
  if (series.length <= points) return series
  const step = (series.length - 1) / (points - 1)
  return Array.from({ length: points }, (_, k) => series[Math.min(series.length - 1, Math.round(k * step))])
}

/**
 * Pure: join two adjacent sealed drives into the row a re-segmentation WOULD have produced,
 * using only the rows themselves — no raw fixes.
 *
 * A merge is normally applied by re-segmenting: `unsealedFloor` drags the window back over the
 * boundary and `computeLocalTrips` derives the joined drive from the fixes. That stops working
 * the moment the fix buffer is trimmed below the seal floor (STANDALONE.md thread 1) — the
 * window reopens onto nothing, the merge is written, acknowledged, and silently never applied.
 * A sealed row is complete on its own, so the arithmetic can be done on the rows instead.
 *
 * Exact for everything additive, because `accumulate()` skips the layover interval entirely:
 * the legs' distance, moving/stopped seconds, and speed bands sum to the merged drive's. The
 * gap between them becomes the layover — a stop, not driving — exactly as `applyMerges` does.
 *
 * Approximate for two derived stats, and deliberately so: `max_mph` is the greater of the legs'
 * robust maxima (a re-segmentation would additionally see the one step spanning the junction,
 * which is a stop), and `avg_moving_mph` is recovered by weighting each leg's average by its own
 * moving time. Both are within a rounding step of the re-derived value.
 */
export function synthesizeMergedRow(left, right) {
  const gapS = Math.max(0, right.start_ts - left.end_ts)
  const leftPath = parseJson(left.path, [])
  const rightPath = parseJson(right.path, [])
  const last = leftPath[leftPath.length - 1] || [null, null]
  const layover = {
    lat: last[0], lon: last[1],
    start_ts: left.end_ts, end_ts: right.start_ts, min: pyround(gapS / 60, 1),
  }
  const offsetMin = (right.start_ts - left.start_ts) / 60
  const series = resample([
    ...parseJson(left.series, []),
    ...parseJson(right.series, []).map((p) => ({ ...p, t: pyround(p.t + offsetMin, 2) })),
  ])

  const dist = num(left.distance_km) + num(right.distance_km)
  const movingMin = num(left.moving_min) + num(right.moving_min)
  const stoppedMin = num(left.stopped_min) + num(right.stopped_min)
  const totalMin = movingMin + stoppedMin || 1
  const fuelGal = left.fuel_gal != null || right.fuel_gal != null
    ? num(left.fuel_gal) + num(right.fuel_gal) : null
  const nFixes = num(left.n_fixes) + num(right.n_fixes)
  const avgLoad = weighted(left.avg_load, num(left.n_fixes), right.avg_load, num(right.n_fixes))
  const avgRpm = weighted(left.avg_rpm, num(left.n_fixes), right.avg_rpm, num(right.n_fixes))
  const moveStart = left.move_start_ts ?? left.start_ts
  const moveEnd = right.move_end_ts ?? right.end_ts

  return {
    ...left,
    id: localId(left.start_ts), _local: 1,
    start_ts: left.start_ts, end_ts: right.end_ts,
    n_fixes: nFixes,
    distance_km: pyround(dist, 3),
    duration_min: pyround((right.end_ts - left.start_ts) / 60, 4),
    moving_min: pyround(movingMin, 4),
    stopped_min: pyround(stoppedMin, 4),
    stop_pct: pyround((100 * stoppedMin) / totalMin, 1),
    max_mph: pick(Math.max, left.max_mph, right.max_mph),
    avg_moving_mph: pyround(
      weighted(left.avg_moving_mph, num(left.moving_min), right.avg_moving_mph, num(right.moving_min)) ?? 0, 1),
    band_stopped: pyround(num(left.band_stopped) + num(right.band_stopped), 1),
    band_local: pyround(num(left.band_local) + num(right.band_local), 1),
    band_surface: pyround(num(left.band_surface) + num(right.band_surface), 1),
    band_arterial: pyround(num(left.band_arterial) + num(right.band_arterial), 1),
    band_highway: pyround(num(left.band_highway) + num(right.band_highway), 1),
    path: JSON.stringify([...leftPath, ...rightPath]),
    stops: JSON.stringify([...parseJson(left.stops, []), layover, ...parseJson(right.stops, [])]),
    series: JSON.stringify(series),
    layover_min: pyround(num(left.layover_min) + num(right.layover_min) + gapS / 60, 4),
    avg_rpm: avgRpm == null ? null : pyround(avgRpm),
    max_rpm: pick(Math.max, left.max_rpm, right.max_rpm),
    avg_load: avgLoad == null ? null : pyround(avgLoad, 1),
    max_coolant_c: pick(Math.max, left.max_coolant_c, right.max_coolant_c),
    min_voltage: pick(Math.min, left.min_voltage, right.min_voltage),
    fuel_gal: fuelGal ? pyround(fuelGal, 3) : null,
    mpg: fuelGal ? pyround((dist * KM_TO_MI) / fuelGal, 1) : null,
    start_fuel_pct: left.start_fuel_pct ?? null,
    end_fuel_pct: right.end_fuel_pct ?? null,
    has_obd: left.has_obd || right.has_obd ? 1 : 0,
    move_start_ts: moveStart,
    move_end_ts: moveEnd,
    moving_span_min: pyround((moveEnd - moveStart) / 60, 2),
  }
}

// A sealed row carries its track only as the downsampled `series` (t-minutes + lat/lon + speed +
// obd); reconstruct plottable "fixes" from it so the same tested `computeTrip` can re-derive a
// half. The field names are the series' → the fix accessor's (`g(f, …)`): mph→speed_mph,
// coolant→coolant_c, load→engine_load, volt→voltage.
function fixesFromSeries(row) {
  return parseJson(row.series, []).map((p) => ({
    ts: row.start_ts + Math.round((p.t || 0) * 60),
    lat: p.lat, lon: p.lon,
    speed_mph: p.mph,
    rpm: p.rpm, coolant_c: p.coolant, engine_load: p.load, throttle: p.throttle,
    fuel_lph: p.fuel_lph, fuel_level: p.fuel_level, voltage: p.volt,
  }))
}

// A layover is honoured by `accumulate` only when its [start,end] is a CONSECUTIVE pair in the
// fix stream (it matches the interval literally). The downsampled series won't have samples
// exactly on those instants, so drop any interior samples and pin the two boundary samples — the
// same shape the raw fix stream has across a park (samples at one spot, then a jump).
function withLayoverBoundaries(seg, layovers) {
  if (!layovers.length) return seg
  let out = seg
  for (const [l, r, la, lo] of layovers) {
    out = out.filter((f) => f.ts <= l || f.ts >= r)
    if (!out.some((f) => f.ts === l)) out.push({ ts: l, lat: la, lon: lo })
    if (!out.some((f) => f.ts === r)) out.push({ ts: r, lat: la, lon: lo })
  }
  return out.sort((a, b) => a.ts - b.ts)
}

function decorateHalf(seg, layovers) {
  const { auto_hidden, ...t } = computeTrip({ fixes: seg, layovers }, false) || {}
  if (t.start_ts == null) return null
  return {
    ...t, id: localId(t.start_ts), _local: 1,
    path: JSON.stringify(t.path), stops: JSON.stringify(t.stops),
    series: JSON.stringify(seriesFromFixes(seg)),
  }
}

/**
 * Cut a sealed `_local` row in two at `atTs`, from its OWN embedded track — no raw fixes.
 *
 * The offline twin of `synthesizeMergedRow`: a split is normally applied by re-segmenting the raw
 * fixes (`computeLocalTrips` with the split ts), which stops working once the fix buffer is
 * trimmed below the seal floor (STANDALONE.md thread 1). A sealed row is complete on its own —
 * its downsampled `series` is the track — so each half is re-derived from that by the same
 * `computeTrip` the live path uses (minFilter off: a half the user explicitly cut is a trip
 * because they said so). The halves share the cut sample's position but not its instant (left
 * ends at `atTs`, right starts just after), so they stay disjoint.
 *
 * Approximate exactly where a sealed merge is: the track is the ~150-point series, not the raw
 * ~1 Hz fixes, so boundary stats differ from a raw re-cut by a sample. Returns [left, right] rows
 * ready for the replica, or null if the cut is out of range or leaves a half too small to derive.
 */
export function synthesizeSplitRows(row, atTs) {
  const cut = Math.round(atTs)
  if (row?.start_ts == null || row?.end_ts == null || !(row.start_ts < cut && cut < row.end_ts)) return null
  const fixes = fixesFromSeries(row)
  const stops = parseJson(row.stops, []).filter((s) => s && s.start_ts != null && s.end_ts != null)
  const half = (segFixes) => {
    if (segFixes.length < 3) return null
    const lo = segFixes[0].ts, hi = segFixes[segFixes.length - 1].ts
    const los = stops
      .filter((s) => { const m = (s.start_ts + s.end_ts) / 2; return m > lo && m < hi })
      .map((s) => [s.start_ts, s.end_ts, s.lat, s.lon])
    return decorateHalf(withLayoverBoundaries(segFixes, los), los)
  }
  const left = half(fixes.filter((f) => f.ts <= cut))
  const right = half(fixes.filter((f) => f.ts > cut))
  return left && right ? [left, right] : null
}

/**
 * Rejoin two split halves back into ONE CONTINUOUS drive — the inverse of `synthesizeSplitRows`,
 * and what an undo/rejoin of a split needs.
 *
 * Deliberately NOT `synthesizeMergedRow`: a merge joins two SEPARATE drives and marks the gas-stop
 * gap between them as a layover, which is what makes a drive read "merged from N drives". A rejoin
 * un-does a split of ONE drive, so it invents no seam layover — the reconstructed row shows no
 * "merged from N" and (with its `trip_splits` ts gone) no split marker. Real internal layovers the
 * halves carried are preserved, so rejoining a drive that genuinely WAS merged restores that.
 * Rebuilds from the concatenated series through the same `computeTrip`, so every stat is honest.
 */
export function synthesizeRejoinedRow(left, right) {
  const fixes = [...fixesFromSeries(left), ...fixesFromSeries(right)].sort((a, b) => a.ts - b.ts)
  const los = [...parseJson(left.stops, []), ...parseJson(right.stops, [])]
    .filter((s) => s && s.start_ts != null && s.end_ts != null)
    .map((s) => [s.start_ts, s.end_ts, s.lat, s.lon])
  return decorateHalf(withLayoverBoundaries(fixes, los), los)
}

/**
 * Pure: raw `fixes` (+ synced overlays) → detail_trips rows ready for the replica. Each row
 * embeds its speed/engine `series` (computed from the drive's own fixes) so the phone renders
 * the full drive-detail offline and stays self-sufficient even if raw fixes are later trimmed.
 * path/stops/series are stringified to match how server rows carry them in the replica.
 */
export function computeLocalTrips(fixes, { merges = [], hidden = [], splits = [], bridges = [] } = {}) {
  const sorted = isSortedByTs(fixes) ? fixes : [...fixes].sort((a, b) => a.ts - b.ts)
  return segmentFixes(sorted, { merges, hidden, splits, bridges }).map((t) => {
    // Binary-search the drive's slice of the buffer. This used to be `fixes.filter(...)` per
    // drive — a full scan of every fix ever recorded, once per drive, i.e. O(drives × fixes)
    // on a timer. At a year of driving that is the app's single largest cost.
    const own = sorted.slice(lowerBound(sorted, t.start_ts), upperBound(sorted, t.end_ts))
    return {
      ...t, id: localId(t.start_ts), _local: 1,
      path: JSON.stringify(t.path), stops: JSON.stringify(t.stops),
      series: JSON.stringify(seriesFromFixes(own)),
    }
  })
}

const isSortedByTs = (a) => a.every((f, i) => i === 0 || a[i - 1].ts <= f.ts)

/** First index with ts >= target. */
function lowerBound(a, target) {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (a[mid].ts < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** First index with ts > target. */
function upperBound(a, target) {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (a[mid].ts <= target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** A drive's span, floored at 1s so a degenerate one-fix row never divides by zero. */
const drvDur = (r) => Math.max(1, (r.end_ts ?? r.start_ts) - r.start_ts)

/**
 * Pure: do these two rows describe the SAME physical drive?
 *
 * `start_ts` alone can't answer that. A drive's identity is the ts of its first fix after the
 * leading-stop trim, and the phone and the server trim over DIFFERENT fix streams (the native
 * logger fans each fix to an uploader whose queue drops oldest, and to the WebView buffer).
 * One dropped or late fix near the start moves the trim onto the next sample, and the two
 * producers mint different `start_ts` for the same drive — after which nothing keyed on exact
 * equality ever collapses them. That is how a drive comes to render twice.
 *
 * So compare intervals: an overlap of at least half the SHORTER drive means same drive. That
 * threshold collapses T±δ boundary drift (near-total overlap), a server row merged across two
 * local legs, and two server legs under one merged local row — while a genuine neighbouring
 * drive that merely grazes a tail (a gap-split disagreement) stays its own drive.
 *
 * Keep identical to `sameSpan` in idb.js, which needs this rule without importing this module.
 */
export function sameDrive(a, b) {
  const overlap = Math.min(a.end_ts, b.end_ts) - Math.max(a.start_ts, b.start_ts)
  return overlap >= 0.5 * Math.min(drvDur(a), drvDur(b))
}

/** First index with a[i] > x, over an ascending numeric array. */
function firstGt(a, x) {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (a[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Pure: collapse detail_trips rows to one per physical drive, preferring the phone's own
 * (`_local`) row over a server-synced one — phone-primary: the device owns the drives it
 * captured; the server row is the source only for drives the phone never tracked.
 *
 * Two passes, and the second is not redundant. Exact `start_ts` equality collapses the common
 * case, but the phone and the server segment different fix streams, so the same drive routinely
 * lands under two different `start_ts` (see `sameDrive`). The overlap pass is what catches those.
 *
 * Only SERVER rows are ever dropped. A local row is never dropped by a server row, and two
 * server rows never collapse each other — a server-only drive the phone never captured must
 * survive even when it abuts one the phone did.
 *
 * Runs on every repaint over the whole store, so the overlap pass is an indexed walk (locals
 * sorted by start_ts, binary-searched by end_ts) rather than a scan per server row.
 */
export function dedupPreferLocal(rows) {
  const byTs = new Map()
  for (const r of rows) {
    const cur = byTs.get(r.start_ts)
    if (!cur || (!cur._local && r._local)) byTs.set(r.start_ts, r)
  }
  const kept = [...byTs.values()]

  const locals = kept
    .filter((r) => r._local && r.end_ts != null)
    .sort((a, b) => a.start_ts - b.start_ts)
  if (!locals.length) return kept
  // Drives are disjoint, so their end_ts ascend with their start_ts.
  const ends = locals.map((r) => r.end_ts)

  return kept.filter((r) => {
    if (r._local || r.end_ts == null) return true
    // A local can only overlap r if it ends after r starts and starts before r ends.
    for (let i = firstGt(ends, r.start_ts); i < locals.length && locals[i].start_ts < r.end_ts; i++) {
      if (sameDrive(r, locals[i])) return false
    }
    return true
  })
}

/**
 * How far back a routine rebuild re-segments. A drive that starts before `now - WINDOW_DAYS` is
 * SEALED: its `_local` row is final (the row already embeds path, stops and series) and
 * `rebuildLocal` does not read its fixes again.
 *
 * Why a window at all: re-segmenting the whole buffer is O(fixes) on every sync tick, and the
 * buffer grows ~174k fixes/month. Measured, a year of driving costs ~7s of compute and ~1.5GB
 * of heap *per rebuild* on an x86 dev box — several times worse in an ARM WebView, where it
 * would exhaust the heap long before the year was out. Nothing about an eight-month-old drive
 * can change, so nothing should re-derive it.
 *
 * Why THREE days rather than a cautious sixty: the only thing a rebuild can still learn about a
 * past drive is a fix that arrives late, and fixes arrive in `ts` order behind a cursor
 * (`drainNativeFixes`) — days of margin is already generous. The other way a settled drive
 * changes is a merge or split, and that no longer needs a wide window: `unsealedFloor` reopens
 * exactly the drive whose boundary moved, however old it is. Sizing the window for merges cost
 * ~20x on every tick to serve an edit made a few times a month.
 *
 * This is NOT a data-retention setting. Sealed fixes stay on disk; sealing only says nothing
 * re-reads them. Trimming them is a separate decision — see the note on `covered` in
 * `idb.replaceLocalDetailTrips` and STANDALONE.md thread 1.
 */
export const WINDOW_DAYS = 3

/**
 * Segmentation-rules version. Bump when segment.js's boundary rules change in a way
 * sealed rows should pick up: rebuildLocal then reopens the window to the whole
 * remaining fix buffer ONCE, re-derives every drive it can still derive, re-seals, and
 * re-declares — so the phone's rows converge on the new rules instead of a sealed old
 * boundary shadowing the server's corrected one forever (dedupPreferLocal prefers local).
 * v2: positional (anchor) park detection, displacement-aware min-trip filter with
 * born-hidden rows, inferred outage bridges, jitter-proof leading trim.
 * v3: a trip that never reached VEHICLE_MPH is born hidden — a walk is not a slow drive.
 * v4: a step with no honest speed is dropped rather than invented. The derived distance/time
 * guess is no longer clamped to a plausible-looking 100 mph, and no longer contributes its
 * fictional distance to the odometer. This one is worth the rebuild: a drive logged at the LIGHT
 * tier gets coarse fixes carrying no Doppler, so it took that guess on EVERY step — the rebuild
 * retroactively lifts the 100 mph spikes and the phantom highway time back off those drives.
 * v5: the trailing trim ends a drive at its last real vehicle motion, so a sit in the car and
 * the walk to the door (sub-vehicle drift that never returns to vehicle speed) no longer ride on
 * the drive and inflate its duration — the errand hop ends where the car parked, not where you
 * reached the store.
 * v6: the leading trim starts a drive at its departure — the rest just before its first real
 * vehicle motion — so the walk from the store door across the lot (2-4 mph, over the stopped
 * threshold the old trim keyed on) no longer rides on the drive's head. The trailing walk-off's
 * mirror; observed 6-8 min of parking-lot walk logged as "stopped" driving time on real trips.
 * v7: a terminal stop absorbs the arrival — a split-point-grade stop (≥2 min) whose position is
 * within 150 m of where the car finally parked IS the destination (the gas pump / drive-thru /
 * drop-off in its own lot), so the drive ends where it pulled up and the intra-lot shuffle
 * after it comes off. Closed segments only — a live drive's end isn't settled yet.
 */
export const SEG_ALGO_V = 7

/**
 * Pure: where to seal, given the drives the current window produced.
 *
 * The floor must land exactly on a drive's `start_ts`, never inside a drive. `segmentFixes` is
 * causal — every decision reads only the previous fix *within the current segment* — and a
 * row's `start_ts` is its trimmed segment's first fix. So a window opening on a `start_ts`
 * re-derives that drive, and every drive after it, byte-identically. Cut anywhere else and the
 * window's first drive is silently truncated, or dropped entirely by `MIN_TRIP_KM`/`MIN_TRIP_MIN`.
 *
 * A merge can't be bisected either: a post-merge row's `start_ts` is its LEFT leg's start,
 * while `trip_merges.right_ts` keys the RIGHT leg, so no floor drawn from these rows is ever a
 * merge boundary.
 *
 * "Now" is the newest fix, not the wall clock — it keeps the window tied to the data, so a
 * phone with a skewed clock (or a test fixture from last year) still retains its own last 60
 * days rather than sealing everything at once.
 *
 * Clamped to the `floor` it is given, so an ordinary pass only ever seals forward. On a pass
 * that `unsealedFloor` widened, it is handed the widened floor and re-seals from there — which
 * is how a one-shot widening doesn't become the permanent window.
 */
export function sealFloor(rows, { nowTs = null, windowDays = WINDOW_DAYS, floor = 0 } = {}) {
  if (!rows.length) return floor
  const starts = rows.map((r) => r.start_ts).sort((a, b) => a - b)
  const cutoff = (nowTs ?? starts[starts.length - 1]) - windowDays * 86400
  // The oldest drive still inside the window; everything before it seals. If the phone has been
  // parked longer than the window, keep the newest drive live — a drive in progress must stay
  // re-derivable as its remaining fixes arrive.
  const next = starts.find((s) => s >= cutoff) ?? starts[starts.length - 1]
  return Math.max(floor, next)
}

/**
 * The fixes at or after this ts are the rebuild window; older ones are sealed behind it.
 *
 * On the first run after sealing shipped there is no stored floor, and defaulting it to 0 would
 * make that one pass re-segment the entire buffer — precisely the multi-second, gigabyte-heap
 * rebuild that sealing exists to prevent, run on a phone that has a year of fixes and has never
 * done it before. It doesn't need to: the replica already holds a `_local` row for every drive
 * the phone ever segmented, so the floor can be derived from those rows directly. A phone with
 * no local rows (a server-only replica) has nothing to seal and starts at 0 anyway.
 */
export async function getFloor() {
  const stored = await idb.getMeta('fixes_floor', null)
  if (stored != null) return stored
  const [starts, newest] = await Promise.all([idb.localDriveStartTss(), idb.maxKey('fixes')])
  const floor = starts.length && newest != null
    ? sealFloor(starts.map((start_ts) => ({ start_ts })), { nowTs: newest })
    : 0
  await idb.setMeta('fixes_floor', floor)
  return floor
}

/** Pure: the overlay boundaries that decide where segmentation cuts and joins. Everything
 *  else an overlay does (hidden, purpose, exclude) is a flag or a read-time join, and needs
 *  no re-segmentation — these two do. */
export const boundaries = (merges, splits) =>
  [...merges.map((m) => m.right_ts), ...splits.map((s) => s.at_ts)].sort((a, b) => a - b)

/** Pure: which boundaries appeared or disappeared since the last rebuild. */
export const changedBoundaries = (prev, cur) => {
  const p = new Set(prev)
  const c = new Set(cur)
  return [...cur.filter((b) => !p.has(b)), ...prev.filter((b) => !c.has(b))]
}

/**
 * Widen the window back over a sealed drive whose merge/split boundary just changed.
 *
 * Sealing assumes a sealed drive can never change — true of raw GPS, false of the two overlays
 * that re-cut it. Merge two drives from four months ago (or down-sync someone else's split of
 * them) and the boundary lands below the floor, where `rebuildLocal` would never look: the edit
 * would be written, acknowledged, and silently never applied on this device.
 *
 * So a boundary that was ADDED or REMOVED below the floor drags the floor back far enough for
 * segmentation to see both sides of it. It is a one-shot: `sealFloor` re-seals to the retention
 * window on the same pass, and this pass's boundary set is remembered, so the widened window
 * costs one rebuild rather than becoming the permanent one.
 *
 * The snap is to `b - 1`, not `b`, and the difference is the whole point. A merge's `right_ts`
 * IS the right leg's `start_ts`, so snapping to the drive containing `b` opens the window ON the
 * right leg — `applyMerges` never sees a left leg to join it to, and the merge quietly does
 * nothing. One second earlier lies inside the left leg (or, for a split's `at_ts`, still inside
 * the same drive), which is what both cases need.
 *
 * Only *changes* count. A merge made last year is already baked into its sealed row; re-deriving
 * it every tick is exactly the cost sealing exists to avoid.
 */
export async function unsealedFloor(floor, cur) {
  const prev = await idb.getMeta('overlay_bounds', null)
  if (prev == null) return floor // first pass ever — the full buffer is the window anyway
  let out = floor
  for (const b of changedBoundaries(prev, cur)) {
    if (b >= floor) continue
    const start = await idb.startTsAtOrBefore(b - 1)
    out = Math.min(out, start ?? b)
  }
  return out
}

/**
 * The sealed drives waiting to be declared to the server, as a sorted list of `start_ts`.
 *
 * A drive is declared once it SEALS, never before: an unsealed drive's `start_ts` can still
 * legitimately move as late fixes arrive, and declaring it would hand the server a boundary the
 * phone is about to change. Sealing is exactly the moment the phone's answer becomes final.
 *
 * A plain meta list rather than an object store — it holds a handful of integers, and a new
 * store would cost an IDB version bump.
 */
export const DECLARE_QUEUE = 'declare_queue'

export async function enqueueDeclare(startTss) {
  if (!startTss.length) return
  const q = (await idb.getMeta(DECLARE_QUEUE, [])) || []
  const merged = [...new Set([...q, ...startTss])].sort((a, b) => a - b)
  if (merged.length !== q.length) await idb.setMeta(DECLARE_QUEUE, merged)
}

/**
 * Apply the merges that re-segmentation couldn't: join two sealed rows directly.
 *
 * A merge is recorded by its right leg's `start_ts` — and that key is exact. `applyMerges` runs
 * on already-trimmed segments, so `right_ts` IS the right leg's own trimmed first fix, which is
 * the `start_ts` of the row the phone minted for it. So the leg still standing as its own row is
 * proof the merge has not been applied yet: once it is, the row is gone, and this pass finds
 * nothing. That makes it idempotent, and it is why it can run on every rebuild — the ordinary
 * case (a merge inside the window, joined by `computeLocalTrips`) leaves nothing behind for it.
 *
 * The left leg is found by adjacency, not by `left_ts`: that key is the earlier leg's `end_ts`,
 * which the trailing trim can move (`detail._load_merges` keys on `right_ts` for the same reason).
 * `left_ts` still has to roughly agree, though — if the preceding phone row ends nowhere near it,
 * the merge's real left leg is a drive the phone never captured, and only the server can join it.
 *
 * Returns the `start_ts` of every drive it synthesized, so they can be re-declared.
 */
/** How far the trailing trim may have moved a merge's recorded `left_ts` off its leg's `end_ts`. */
const MERGE_LEFT_TOL_S = 600

export async function applySealedMerges(merges) {
  const done = []
  for (const m of [...merges].sort((a, b) => a.right_ts - b.right_ts)) {
    const right = await idb.get('detail_trips', localId(m.right_ts))
    if (!right || right.end_ts == null) continue
    const left = await idb.prevLocalRow(right.start_ts)
    if (!left || left.end_ts == null || left.end_ts > right.start_ts) continue
    if (Math.abs(left.end_ts - m.left_ts) > MERGE_LEFT_TOL_S) continue
    const merged = synthesizeMergedRow(left, right)
    await idb.put('detail_trips', merged)          // same id as the left leg — an overwrite
    await idb.del('detail_trips', right.id)
    done.push(merged.start_ts)
  }
  return done
}

/**
 * Apply the splits that re-segmentation couldn't: cut a drive directly, from its embedded track.
 *
 * The split twin of `applySealedMerges`. For each split `at_ts`, `rowSpanningAt` finds the replica
 * row that STRICTLY contains it — which only a drive the window couldn't re-derive has, because an
 * in-window split was already cut by `computeLocalTrips` and leaves no row spanning the seam. That
 * makes this idempotent (once cut, the halves meet at `at_ts` and neither spans it) and safe to
 * run every rebuild: the ordinary case finds nothing.
 *
 * Two sources for the track:
 *  • a phone `_local` row carries its own `series`;
 *  • a SERVER row (imported from a server since turned off) carries no fixes and no series on the
 *    row, but its track was replicated into `trip_extra` — so the phone ADOPTS it, cutting from
 *    that series into two `_local` halves and dropping the now-superseded server row.
 *
 * The left half keeps the original `start_ts` (so its tag/overlays stay with it); the right half
 * is a new drive at the cut, unclassified. Returns the `start_ts` of every row it wrote, so the
 * newly-sealed halves can be re-declared to the server.
 */
export async function applySealedSplits(atTsList) {
  const done = []
  for (const at of [...atTsList].sort((a, b) => a - b)) {
    const row = await idb.rowSpanningAt(at)
    if (!row) continue
    let cutFrom = row
    if (!row._local) {
      // Adopting a server drive. If it's already been adopted into local halves (a re-synced
      // original can reappear beside them), leave it alone — the halves own this span now.
      if (await idb.localRowSpanning(row.start_ts, row.end_ts)) continue
      const ex = await idb.get('trip_extra', row.start_ts)
      if (!ex?.series) continue // its track never came along — nothing to cut from
      cutFrom = { ...row, series: ex.series, _local: 1 }
    }
    const parts = synthesizeSplitRows(cutFrom, at)
    if (!parts) continue
    const [left, right] = parts
    await idb.put('detail_trips', left)   // same start_ts as the original — an overwrite/adopt
    await idb.put('detail_trips', right)  // the new drive born at the cut
    if (!row._local) await idb.del('detail_trips', row.id) // the server row is superseded by the halves
    done.push(left.start_ts, right.start_ts)
  }
  return done
}

/**
 * Undo a sealed split: re-join the two adjacent sealed halves at a split ts that was REMOVED.
 *
 * The inverse of `applySealedSplits`, and what makes an offline split reversible (its undo bar,
 * the Rejoin button) on a drive with no fixes. Driven off the split boundaries that disappeared
 * since the last rebuild (`prevSplitBounds → cur`), NOT off merges — so it can never re-merge legs
 * an unmerge just separated. It acts only when two adjacent sealed rows actually meet at the ts
 * (an in-window rejoin already fused them into one row via `computeLocalTrips`, leaving no pair),
 * which keeps it idempotent. Rebuilds via `synthesizeRejoinedRow` (NOT `synthesizeMergedRow`): a
 * rejoin is one continuous drive, so it invents no seam layover — the result carries no "merged
 * from N drives" and no split marker, just the original drive back within a rounding step.
 */
export async function applySealedRejoins(removedSplitTss) {
  const done = []
  for (const at of [...removedSplitTss].sort((a, b) => a - b)) {
    const left = await idb.prevLocalRow(at + 1)          // the half ending at the old cut
    if (!left || left.end_ts == null || left.end_ts !== at) continue
    const right = await idb.nextLocalRow(left.start_ts)  // its adjacency partner
    if (!right || right.start_ts == null || right.start_ts <= at) continue
    const rejoined = synthesizeRejoinedRow(left, right)
    if (!rejoined) continue
    await idb.put('detail_trips', rejoined)              // same id as the left half — an overwrite
    await idb.del('detail_trips', right.id)
    done.push(rejoined.start_ts)
  }
  return done
}

/**
 * A drive whose boundary moved inside the window takes its overlays with it.
 *
 * A late fix arriving near a drive's start moves the leading trim onto a different sample, and
 * the re-derived row lands at a new `start_ts` — which is the key every durable overlay (tag,
 * hide, route-exclude, the enrichment cache) hangs on. Re-derive without moving them and the
 * user's classification silently detaches from a drive that is, physically, still the same one.
 * `sameDrive` recognizes it across the shift.
 *
 * Two guards keep this to that one case. Only rows the pass will actually delete are remapped
 * (`covered`), so a sealed row that survives keeps the overlays it still answers for. And a new
 * row that some old row already matches EXACTLY is off limits: a merge's right leg overlaps the
 * joined drive, and inheriting its tag — or its hidden flag — would contradict the segmenter,
 * which reads both from the drive's first fix. A leg absorbed by a merge leaves its overlays
 * behind, exactly as re-segmentation always has.
 */
export async function remapShiftedBoundaries(before, local, covered) {
  const oldStarts = new Set(before.map((r) => r.start_ts))
  const newStarts = new Set(local.map((r) => r.start_ts))
  // A new row an old row still names exactly is that old row's; nothing else may claim it.
  const free = local.filter((r) => !oldStarts.has(r.start_ts))
  for (const old of before) {
    if (newStarts.has(old.start_ts) || !covered(old.start_ts)) continue
    const match = free.find((r) => sameDrive(old, r))
    if (match) await idb.migrateOverlays(old.start_ts, match.start_ts)
  }
}

/** Append raw fixes to the local buffer (idempotent on `ts`). The native logger / a
 *  WebView bridge calls this; each fix is {ts,lat,lon,speed_mph,...obd}.
 *
 *  Fixes older than the seal floor (an offline queue flushing a multi-day backlog) are
 *  remembered in `fixes_backfill_ts`: the rebuild fingerprint only counts the window, so
 *  without this marker a late backfill would never trigger a rebuild and the sealed rows
 *  it lands under would stay stale forever. rebuildLocal consumes the marker by widening
 *  its window back to it, once. */
export async function appendFixes(fixes) {
  await idb.putMany('fixes', fixes)
  if (!fixes.length) return
  const oldest = Math.min(...fixes.map((f) => f.ts))
  if (oldest < (await getFloor())) {
    const cur = await idb.getMeta('fixes_backfill_ts', null)
    if (cur == null || oldest < cur) await idb.setMeta('fixes_backfill_ts', oldest)
  }
}

/**
 * How many days of raw fixes to keep. The buffer would otherwise grow ~174k fixes/month forever
 * (measured), so anything older is TRIMMED — physically deleted (STANDALONE.md B12 / thread 1).
 *
 * This is only safe now that three things hold. A sealed drive's `_local` row is complete on its
 * own — it embeds path, stops, and the speed/engine series — so the drive still renders, tags,
 * and totals offline with no fixes behind it. `applySealedMerges` re-cuts a merge straight from
 * the sealed rows, no fixes needed. And the server keeps a full backup of every fix (declare +
 * the fix-gap self-heal push it up), so a drive can still be re-segmented — or split — ONLINE,
 * where the server never trims.
 *
 * Kept well past the 3-day seal window so a recently sealed drive can still be split offline and
 * its fixes re-uploaded; only genuinely old drives lose their raw fixes, and those can still be
 * split online. What can't be done for a trimmed drive offline is an on-device split (its fixes
 * are gone) — `driveActions.canRecut` says so honestly.
 */
export const FIX_KEEP_DAYS = 14

/**
 * Delete raw fixes older than `FIX_KEEP_DAYS`, bounding the buffer.
 *
 * The cutoff snaps DOWN to a drive's `start_ts` (like the seal floor) so a drive is never left
 * half-trimmed — early fixes gone, late ones kept. Anything that still reads a full fix range (a
 * fix-gap re-upload, an offline split point) then sees either all of a drive's fixes or none.
 *
 * Two clamps keep the trim behind everything that still needs fixes: never at or above the seal
 * floor (the live rebuild window re-segments from those), and never at or above `guardTs` — the
 * caller passes the earliest interval whose fix-gap re-upload to the server is still pending, so
 * the self-heal archive isn't deleted out from under itself. A meta floor makes it incremental:
 * each run only sweeps the slice newly exposed since the last one.
 *
 * "Now" is the newest fix, not the wall clock — same as sealing, so a test fixture or a
 * clock-skewed phone trims relative to its own data.
 */
export async function trimFixBuffer({ guardTs = Infinity } = {}) {
  const newest = await idb.maxKey('fixes')
  if (newest == null) return 0
  const boundary = await idb.startTsAtOrBefore(newest - FIX_KEEP_DAYS * 86400)
  if (boundary == null) return 0 // no drive old enough to trim behind
  const trimFloor = Math.min(boundary, await getFloor(), guardTs)
  const prev = (await idb.getMeta('fixes_trim_floor', 0)) || 0
  if (trimFloor <= prev) return 0 // nothing newly exposed since the last sweep
  const removed = await idb.countRange('fixes', prev, trimFloor - 1)
  if (removed) await idb.delRange('fixes', prev, trimFloor - 1)
  await idb.setMeta('fixes_trim_floor', trimFloor)
  if (removed) console.info(`[fixes] trimmed ${removed} fixes below ${trimFloor}`)
  return removed
}

/** How many raw fixes are buffered locally. */
export async function fixCount() {
  return idb.count('fixes')
}

/**
 * A cheap fingerprint of everything a rebuild reads. `syncNow` calls rebuildLocal on a 60s
 * timer, on every launch, on every `online` event and on every foreground — so on a parked
 * phone the common case is that nothing has changed at all, and the answer would be
 * byte-identical to last time. Counting keys is O(1)-ish in IndexedDB; reading the buffer is
 * not, so the fingerprint must never materialize a row.
 *
 * Counted over the window, not the buffer: sealing trims fixes below the floor, and a count of
 * everything would then report "changed" on the very tick that trimmed them. `floor` itself is
 * in the fingerprint, so advancing it forces exactly one rebuild of the new (smaller) window.
 *
 * The overlays are tiny, so their keys go in verbatim: an edit that swaps one merge for
 * another leaves the count alone but must still force a rebuild.
 */
async function rebuildSignature(floor) {
  const [nFixes, lastFix, nDrives, merges, hidden, splits, manual] = await Promise.all([
    idb.countFrom('fixes', floor),
    idb.maxKey('fixes'),
    idb.count('detail_trips'),
    idb.getAll('trip_merges'),
    idb.getAll('hidden_trips'),
    idb.getAll('trip_splits'),
    idb.getAll('manual_drives'),
  ])
  const keys = (rows, k) => rows.map((r) => r[k]).sort().join(',')
  // hidden carries its state (1=hide, 0=explicit unhide): flipping the state of an
  // auto-hidden drive changes no key count, but must still force a rebuild.
  const hiddenKeys = hidden.map((r) => `${r.start_ts}:${r.state ?? 1}`).sort().join(',')
  // A manual drive that arrived on DOWN-SYNC (created on another device, or restored from a
  // backup) lands in `manual_drives` with no detail_trips row yet — and materializing it is
  // this rebuild's job. Its arrival changes no fix count and no drive count, so without it in
  // the fingerprint the rebuild would short-circuit and the drive would never appear.
  // `updated_ts` rides along so an EDIT re-materializes too, not just a create.
  const manualKeys = manual.map((r) => `${r.start_ts}:${r.updated_ts ?? 0}`).sort().join(',')
  return [
    floor, nFixes, lastFix ?? '-', nDrives,
    keys(merges, 'right_ts'), hiddenKeys, keys(splits, 'at_ts'), manualKeys,
  ].join('|')
}

/**
 * Segment the local fixes buffer into the replica's detail_trips (phone-primary: the device
 * owns the drives it captured), honoring the synced merge/hidden/split overlays. Each row
 * embeds its own speed/engine series. Idempotent: re-run anytime (new fixes, or a sync).
 * Returns the count of local drives in the WINDOW, or -1 when nothing changed and it skipped.
 * (Sealed drives below the floor still exist — they just weren't re-derived.)
 *
 * Only the window is re-segmented. The floor advances to the oldest drive still inside
 * `WINDOW_DAYS` (`sealFloor`), so the cost of a rebuild is bounded by how much you've driven
 * recently rather than by how long you've owned the app. Sealed rows are complete on their own,
 * and `unsealedFloor` reopens one when a merge or split moves its boundary.
 *
 * Splits replicate as of v9, so a split the user made on any device now holds on this one
 * instead of silently re-merging until the server re-segmented.
 */
export async function rebuildLocal({ force = false } = {}) {
  // One-shot migrations that must reopen the sealed window:
  //  - seg algo version: the segmentation rules changed (positional park detection,
  //    displacement min-filter, inferred bridges). Every drive still re-derivable from
  //    the fix buffer gets new-rule boundaries; sealed rows with no fixes left behind
  //    them keep their old ones (the server, which never trims fixes, re-derives those
  //    and its corrected rows sync down for any drive the phone no longer owns).
  //  - fixes_backfill_ts: an offline flush delivered fixes below the seal floor; the
  //    sealed rows over that range are stale until re-derived from the fuller buffer.
  const algoStored = await idb.getMeta('seg_algo_v', null)
  const backfillTs = await idb.getMeta('fixes_backfill_ts', null)
  let migrateFloor = null
  if (algoStored !== SEG_ALGO_V) {
    // Bounded to the fix-retention horizon (and snapped to a drive start so the first
    // drive isn't bisected): on a trimmed buffer that IS everything; on an untrimmed
    // legacy buffer it keeps this one-shot from re-segmenting a year of GPS.
    const newest = await idb.maxKey('fixes')
    if (newest != null) {
      migrateFloor = (await idb.startTsAtOrBefore(newest - FIX_KEEP_DAYS * 86400))
        ?? (await idb.minKey('fixes')) ?? 0
    }
  } else if (backfillTs != null) migrateFloor = backfillTs
  if (migrateFloor != null) force = true

  const sealed = migrateFloor != null ? Math.min(await getFloor(), migrateFloor) : await getFloor()
  const sig = await rebuildSignature(sealed)
  if (!force && sig === (await idb.getMeta('rebuild_sig', null))) return -1

  // Manual drives (manual.js) are re-materialized from their own store, not derived from fixes.
  // This runs BEFORE the `!fixes.length` bail below on purpose: a driver who logs every trip by
  // hand and never runs the tracker has an empty fix buffer, and his drives still have to exist.
  await materializeManual()

  const [merges, hidden, splits, bridges] = await Promise.all([
    idb.getAll('trip_merges'),
    idb.getAll('hidden_trips'),
    idb.getAll('trip_splits'),
    idb.getMeta('drive_bridges', []),
  ])
  const bounds = boundaries(merges, splits)
  const floor = await unsealedFloor(sealed, bounds)
  // Split boundaries are tracked on their own (not just inside `bounds`) so a removed split can be
  // told apart from a removed merge: only the former is a rejoin, and re-merging the wrong pair
  // would silently undo an unmerge. `applySealedRejoins` acts on exactly this set's removals.
  const curSplitTss = splits.map((s) => s.at_ts)
  const removedSplits = ((await idb.getMeta('split_bounds', null)) || []).filter((b) => !curSplitTss.includes(b))

  // The window's fixes (empty on an imported/manual-only phone, or one fully trimmed). The sealed
  // edits below run regardless — they re-cut sealed rows from their own embedded track.
  const fixes = (await idb.getAllFrom('fixes', floor)).sort((a, b) => a.ts - b.ts)
  let local = []
  if (fixes.length) {
    local = computeLocalTrips(fixes, {
      merges: merges.map((m) => m.right_ts),
      hidden, // whole rows: {start_ts, state} — state 0 is an explicit unhide override
      splits: curSplitTss,
      bridges: bridges || [],
    })
    // Replace only the local rows this pass can actually re-derive. A widened window reaches back
    // over drives whose fixes were trimmed long ago; their rows are sealed and must survive it.
    // A drive's start_ts is one of its own fixes, so an exact hit in the buffer is exact coverage.
    const covered = (start_ts) => fixes[lowerBound(fixes, start_ts)]?.ts === start_ts
    // The overlays of a drive whose start_ts moved must follow it — read the spans it is about to
    // overwrite before it does.
    await remapShiftedBoundaries(await idb.localRowSpansFrom(floor), local, covered)
    await idb.replaceLocalDetailTrips(local, floor, covered)
  }
  // Edits the window couldn't apply because their drives' fixes are trimmed (or the buffer is
  // empty): joined/cut/rejoined straight from the sealed rows, which are complete on their own.
  // Nothing to do in the ordinary in-window case — computeLocalTrips already did it and left no
  // row for these to find, so they are idempotent and cheap to run every pass.
  const synthesized = await applySealedMerges(merges)
  const synthSplits = await applySealedSplits(curSplitTss)
  const rejoined = await applySealedRejoins(removedSplits)
  // Seal only against drives this pass actually derived, and only once their rows are durable
  // — a floor that outran the rows it was computed from would strand a drive with no `_local`
  // row and no re-derivable fixes. `sealFloor` re-seals a window widened by unsealedFloor. With no
  // fixes there is nothing to seal forward; the floor stays put.
  const next = fixes.length ? sealFloor(local, { nowTs: fixes[fixes.length - 1].ts, floor }) : sealed
  if (next !== sealed) await idb.setMeta('fixes_floor', next)
  // A drive this pass derived that now sits below the floor has just sealed: its boundary is
  // final, so the server can adopt it (sync.js drains this). On an ordinary pass the window
  // opens exactly at the floor, so nothing qualifies and this is free. A pass that
  // `unsealedFloor` widened re-derives and re-seals drives whose merge/split boundary moved —
  // those enqueue again, which is how an edit to a sealed drive reaches the server. A drive
  // synthesized from sealed rows is below the floor by definition and enqueues the same way; the
  // declaration's window is what removes the right leg it absorbed from the server.
  await enqueueDeclare([
    ...local.filter((r) => r.start_ts < next).map((r) => r.start_ts),
    ...synthesized, ...synthSplits, ...rejoined,
  ])
  // Recorded only after the rebuild that consumed them, so a rebuild that throws re-sees the
  // same boundary change on the next tick instead of dropping it.
  await idb.setMeta('overlay_bounds', bounds)
  await idb.setMeta('split_bounds', curSplitTss)
  // Migration markers clear only after the rebuild they forced has landed its rows.
  if (algoStored !== SEG_ALGO_V) await idb.setMeta('seg_algo_v', SEG_ALGO_V)
  if (backfillTs != null) await idb.setMeta('fixes_backfill_ts', null)
  // Written AFTER the rows land, and re-derived rather than reused: replaceLocalDetailTrips
  // changes detail_trips' count, and the floor may have moved — both are in the fingerprint.
  await idb.setMeta('rebuild_sig', await rebuildSignature(next))
  return local.length
}
