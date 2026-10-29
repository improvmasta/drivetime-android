// Seal-time extraction (INSIGHTS P0): everything a drive can only tell us while its raw
// fixes still exist is derived into a compact `drive_stats` row the moment the drive is
// settled — because at trim (FIX_KEEP_DAYS) the fixes are gone forever.
//
// One pipeline stage, two consumers today (the leg graph in leggraph.js + the Insights perf
// cards) and any future stat as a third. The row is LOCAL-only (never synced; it rides the
// backup snapshot like every other store) and keyed by the drive's stable `start_ts`.
//
// What a row holds:
//  - the drive's **timed cell sequence**: its full-res path quantized to ~120 m spatial cells
//    (dedup-consecutive), each with its entry ts, a representative point, and the stopped
//    seconds spent in it. This is the traversal substrate — any node's crossing time is a
//    lookup into it, so node discovery (leggraph) can change without re-reading raw fixes.
//  - **perf marks**: fastest 0→40 / 0→60 (method-tagged), hardest braking, plus the native
//    accel extractor's hard-brake/hard-launch events that fell inside the drive.
//  - `excl`: per-traversal exclusion overlay (leg ids the user dropped this drive from).
//
// Quality is honest and carried on the row: `sealed-exact` = sliced from raw fixes
// (crossings ±half the fix interval); `series-interp` = interpolated from the embedded
// 150-point series (path + series fusion — historical drives, merged/split synthesis).
//
// The pass is idempotent and CHUNKED — the sealed-window lesson: never a full-history pass
// on a sync tick. `ensureDriveStats` does a bounded slice of pending work per call and
// re-schedules itself until the backlog is drained.

import { writable } from 'svelte/store'
import * as idb from './idb.js'
import { dedupPreferLocal } from './localseg.js'
import { haversineKm, pyround } from './segment.js'

/** Bump to re-derive every row (cell size change, new mark, changed thresholds).
 *  v2: collapse A→B→A boundary flaps in the cell sequence — without it, GPS wobble minted a
 *  distinct content-address for the same physical way on nearly every traversal, and every
 *  node pair read as "≥2 ways" (the leg list drowned in same-route legs). */
export const DS_ALGO_V = 2

/** Cell size in meters. ~120 m absorbs GPS wobble (what snap-to-road did server-side)
 *  while preserving corridor identity. Validated against the two-parallel-streets
 *  false-merge case before freezing (INSIGHTS §8). */
export const CELL_M = 120
const M_PER_DEG_LAT = 111320

/** Quantize a coordinate to its ~CELL_M grid cell key ("ix,iy", integers). Longitude is
 *  scaled by cos(lat) so cells stay ~square away from the equator. */
export function cellOf(lat, lon) {
  const iy = Math.floor((lat * M_PER_DEG_LAT) / CELL_M)
  const ix = Math.floor((lon * M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180)) / CELL_M)
  return ix + ',' + iy
}

const STOP_MPH = 3.0 // matches segment.js: a pause inside a drive
const GAP_SKIP_S = 240 // an interval longer than this is a layover/outage, not time-in-cell

/** A brief excursion into a neighbouring cell that returns within this is boundary
 *  flapping (a road riding a cell edge), not geometry — fold it back. A real loop away
 *  and back dwells far longer. */
const FLAP_MAX_S = 30

/**
 * Pure: a drive's track → its timed cell sequence.
 * `points`: [{ts, lat, lon, mph}] sorted by ts (mph may be null).
 * Returns [[cell, enterTs, lat, lon, stopS], ...] — dedup-consecutive cells; `stopS` is the
 * stopped (≤ STOP_MPH) seconds accumulated while the track sat in that cell entry.
 *
 * A→B→A flaps are collapsed (FLAP_MAX_S): a way is content-addressed by this sequence, and
 * without the collapse the same physical route hashed differently on nearly every drive —
 * every leg then claimed "≥2 distinct ways" and the Insights list drowned in duplicates.
 */
export function cellSeq(points) {
  const out = []
  for (let i = 0; i < points.length; i++) {
    const p = points[i]
    if (p.lat == null || p.lon == null) continue
    const c = cellOf(p.lat, p.lon)
    const last = out[out.length - 1]
    const prev = out[out.length - 2]
    if (last && last[0] === c) {
      // same cell — nothing to add
    } else if (last && prev && prev[0] === c && Math.round(p.ts) - last[1] <= FLAP_MAX_S) {
      // A→B→A: fold the brief B excursion (and its stopped time) back into the first A
      prev[4] += last[4]
      out.pop()
    } else {
      out.push([c, Math.round(p.ts), pyround(p.lat, 5), pyround(p.lon, 5), 0])
    }
    const next = points[i + 1]
    if (next) {
      const dt = next.ts - p.ts
      if (dt > 0 && dt <= GAP_SKIP_S && p.mph != null && p.mph <= STOP_MPH) {
        out[out.length - 1][4] += dt
      }
    }
  }
  // round the accumulated stop seconds once, at the end
  for (const e of out) e[4] = Math.round(e[4])
  return out
}

// ---- perf marks ----------------------------------------------------------------

const LAUNCH_MPH = 1.5 // "standstill" for a 0→X run
const MARK_MAX_STEP_S = 20 // a sample gap wider than this breaks a 0→X window
const MARK_MAX_WINDOW_S = 120
const HARD_BRAKE_MPHS = -7.0 // GPS-delta hard-brake threshold (mph per second)
const DECEL_MAX_STEP_S = 6

/** Method tag for a mark measured over samples with max step `maxDt` (s). */
const methodOf = (maxDt, interp) => (interp ? 'series-interp' : maxDt <= 1.6 ? 'gps-1s' : 'gps')

/**
 * Pure: fastest standstill→target run over the track. Returns {s, method, ts} or null.
 * The clock starts at the LAST sample at/below LAUNCH_MPH and stops at the (interpolated)
 * crossing of `target`; a window with a sample gap > MARK_MAX_STEP_S, or longer than
 * MARK_MAX_WINDOW_S, doesn't count.
 */
export function zeroToTarget(points, target, interp = false) {
  let best = null
  let t0 = null // launch instant: last ts at/below LAUNCH_MPH
  let maxDt = 0
  let prev = null
  for (const p of points) {
    if (p.mph == null) continue
    if (prev) {
      const dt = p.ts - prev.ts
      if (dt > MARK_MAX_STEP_S) { t0 = null } else if (t0 != null && dt > maxDt) maxDt = dt
    }
    if (p.mph <= LAUNCH_MPH) {
      t0 = p.ts
      maxDt = 0
    } else if (t0 != null && p.mph >= target && prev && prev.mph != null) {
      // interpolate the crossing between prev and p
      const frac = p.mph > prev.mph ? (target - prev.mph) / (p.mph - prev.mph) : 1
      const tX = prev.ts + Math.min(Math.max(frac, 0), 1) * (p.ts - prev.ts)
      const dur = tX - t0
      if (dur > 0 && dur <= MARK_MAX_WINDOW_S && (!best || dur < best.s)) {
        best = { s: pyround(dur, 1), method: methodOf(maxDt, interp), ts: Math.round(t0) }
      }
      t0 = null
    }
    prev = p
  }
  return best
}

/**
 * Pure: hardest GPS-delta braking over the track: the most negative mph/s across adjacent
 * samples ≤ DECEL_MAX_STEP_S apart. Returns {mphs, ts, from, to} or null.
 */
export function maxDecel(points, interp = false) {
  let best = null
  let prev = null
  for (const p of points) {
    if (p.mph == null) { prev = null; continue }
    if (prev) {
      const dt = p.ts - prev.ts
      if (dt > 0 && dt <= DECEL_MAX_STEP_S) {
        const rate = (p.mph - prev.mph) / dt
        if (rate <= HARD_BRAKE_MPHS && (!best || rate < best.mphs)) {
          best = {
            mphs: pyround(rate, 1), ts: Math.round(prev.ts),
            from: pyround(prev.mph, 1), to: pyround(p.mph, 1),
            method: interp ? 'series-interp' : 'gps',
          }
        }
      }
    }
    prev = p
  }
  return best
}

/** Pure: perf block for one drive from its track + the native accel events inside it. */
export function perfMarks(points, events = [], interp = false) {
  const evs = events
    .filter((e) => e && e.ts != null)
    .map((e) => ({
      ts: e.ts, kind: e.kind,
      mag: e.mag ?? null, mphs: e.mphs ?? null,
      from: e.from ?? null, to: e.to ?? null,
    }))
  const decel = maxDecel(points, interp)
  // The native extractor's braking magnitude (m/s², accel-measured) outranks the GPS delta
  // when both exist — each mark says which method produced it.
  const evBrakes = evs.filter((e) => e.kind === 'brake' && e.mphs != null)
  const evBest = evBrakes.length
    ? evBrakes.reduce((a, b) => (b.mphs < a.mphs ? b : a))
    : null
  const brake = evBest && (!decel || evBest.mphs <= decel.mphs)
    ? { mphs: evBest.mphs, ts: evBest.ts, from: evBest.from, to: evBest.to, mag: evBest.mag, method: 'accel' }
    : decel
  return {
    z40: zeroToTarget(points, 40, interp),
    z60: zeroToTarget(points, 60, interp),
    brake,
    events: evs,
  }
}

// ---- track sources -------------------------------------------------------------

const parseJson = (v, fb) => {
  if (v && typeof v === 'object') return v
  try { return v ? JSON.parse(v) : fb } catch (e) { return fb }
}

/** Track points from a drive's raw fixes. */
const pointsFromFixes = (fixes) =>
  fixes.map((f) => ({ ts: f.ts, lat: f.lat, lon: f.lon, mph: f.speed_mph ?? null }))

/** Track points from a drive row's embedded (or trip_extra) 150-point series. */
function pointsFromSeries(row, series) {
  return (series || []).map((p) => ({
    ts: row.start_ts + Math.round((p.t || 0) * 60),
    lat: p.lat, lon: p.lon, mph: p.mph ?? null,
  }))
}

/** Native accel events that fell inside [start_ts, end_ts]. */
async function eventsFor(start_ts, end_ts) {
  const all = await idb.getAll('accel_events').catch(() => [])
  return all.filter((e) => e.ts >= start_ts - 5 && e.ts <= end_ts + 5)
}

/**
 * Build one drive's `drive_stats` row from the best track available:
 * raw fixes covering the drive → `sealed-exact`; the embedded/replicated series →
 * `series-interp`; no track at all (a manual drive) → a stub row so the pass doesn't
 * retry it forever. `existing` carries the user's `excl` overlay across re-derivation.
 */
export async function extractDriveStats(row, existing = null) {
  const base = {
    start_ts: row.start_ts, end_ts: row.end_ts, algo_v: DS_ALGO_V,
    excl: existing?.excl || [],
  }
  const events = await eventsFor(row.start_ts, row.end_ts)
  const fixes = (await idb.getAllRange('fixes', row.start_ts, row.end_ts)).sort((a, b) => a.ts - b.ts)
  if (fixes.length >= 10 && fixes[0].ts === row.start_ts) {
    const pts = pointsFromFixes(fixes)
    return { ...base, quality: 'sealed-exact', cells: cellSeq(pts), perf: perfMarks(pts, events) }
  }
  let series = parseJson(row.series, null)
  if (!series || !series.length) {
    const ex = await idb.get('trip_extra', row.start_ts)
    series = parseJson(ex?.series, null)
  }
  if (series && series.length >= 3) {
    const pts = pointsFromSeries(row, series)
    return { ...base, quality: 'series-interp', cells: cellSeq(pts), perf: perfMarks(pts, events, true) }
  }
  // No geometry (a manual drive): it sits out of Insights, on purpose.
  return { ...base, quality: 'none', cells: [], perf: { z40: null, z60: null, brake: null, events } }
}

// ---- the chunked pass ----------------------------------------------------------

/** Backfill progress for the Insights tab's note: {pending, total} — total is the size of
 *  the backlog when the current drain began; null when idle/done. */
export const statsBackfill = writable(null)

let _running = false

/**
 * Bring `drive_stats` up to date with the replica: extract rows for drives that lack one
 * (or whose boundary/algo changed — a merge/split re-derives from the synthesized row's own
 * embedded track, correct-by-construction), and sweep rows whose drive no longer exists.
 *
 * Chunked and self-rescheduling: at most `maxPerPass` drives are extracted per slice, with a
 * yield between slices, so the one-time historical backfill never stalls a sync tick — the
 * ordinary steady state is one freshly-settled drive, done in one slice. Idempotent; safe on
 * every tick. Returns the number of rows written this call (including rescheduled slices).
 */
export async function ensureDriveStats({ maxPerPass = 25 } = {}) {
  if (_running) return 0
  _running = true
  try {
    const [drives, statRows] = await Promise.all([
      idb.getAll('detail_trips'),
      idb.getAll('drive_stats'),
    ])
    const rows = dedupPreferLocal(drives).filter(
      (d) => d.start_ts != null && d.end_ts != null && !String(d.id).startsWith('M'))
    const liveTss = new Set(rows.map((r) => r.start_ts))
    const byTs = new Map(statRows.map((s) => [s.start_ts, s]))

    // Orphans: a merge absorbed the right leg, a split re-keyed a half, a drive was deleted.
    for (const s of statRows) {
      if (!liveTss.has(s.start_ts)) await idb.del('drive_stats', s.start_ts)
    }

    const pending = rows.filter((r) => {
      const cur = byTs.get(r.start_ts)
      return !cur || cur.end_ts !== r.end_ts || cur.algo_v !== DS_ALGO_V
    })
    if (!pending.length) {
      statsBackfill.set(null)
      return 0
    }
    // Newest first: the drives the user is about to look at fill in first.
    pending.sort((a, b) => b.start_ts - a.start_ts)
    const total = pending.length
    let done = 0
    for (const r of pending) {
      statsBackfill.set({ pending: total - done, total })
      await idb.put('drive_stats', await extractDriveStats(r, byTs.get(r.start_ts)))
      done += 1
      // Yield between chunks so a long historical backfill never camps on the main thread.
      if (done % maxPerPass === 0) await new Promise((res) => setTimeout(res, 60))
    }
    statsBackfill.set(null)
    return done
  } finally {
    _running = false
  }
}

// ---- native accel-event drain (P3a) --------------------------------------------

let _drainingEvents = false

/**
 * Drain the native accel extractor's hard-brake / hard-launch events (web_events.jsonl →
 * `DrivetimeNative.pullEvents`) into the local `accel_events` store. Same cursor pattern as
 * the other native buffers; the ring is at-or-after so the key check makes overlap a no-op.
 */
export async function drainNativeEvents() {
  if (_drainingEvents) return 0
  _drainingEvents = true
  try {
    const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
    if (!bridge || typeof bridge.pullEvents !== 'function') return 0
    const since = (await idb.getMeta('nativeEventTs', 0)) || 0
    let events
    try {
      events = JSON.parse(bridge.pullEvents(since))
    } catch (e) {
      return 0
    }
    if (!Array.isArray(events) || !events.length) return 0
    let maxTs = since
    let added = 0
    for (const e of events) {
      if (!e || e.ts == null || !e.kind) continue
      if (e.ts > maxTs) maxTs = e.ts
      const k = `${e.kind}|${e.ts}`
      if (await idb.get('accel_events', k)) continue
      await idb.put('accel_events', {
        k, ts: e.ts, kind: e.kind,
        mag: e.mag ?? null, mphs: e.mphs ?? null, from: e.from ?? null, to: e.to ?? null,
      })
      added += 1
    }
    await idb.setMeta('nativeEventTs', maxTs)
    return added
  } finally {
    _drainingEvents = false
  }
}

/** Point-reads for consumers: one drive's stats row (or undefined). */
export const driveStatsFor = (start_ts) => idb.get('drive_stats', start_ts)

/** Toggle one traversal's exclusion (leg id) on a drive's stats row. The drive stays in
 *  Drives — this only drops it from that leg's comparison (the route_excluded idea reborn,
 *  as a local overlay). Returns the new excluded state. */
export async function toggleTraversalExcluded(start_ts, legId) {
  const row = await idb.get('drive_stats', start_ts)
  if (!row) return false
  const has = (row.excl || []).includes(legId)
  row.excl = has ? row.excl.filter((x) => x !== legId) : [...(row.excl || []), legId]
  await idb.put('drive_stats', row)
  return !has
}

/** Cross-drive perf roll-up for the Insights stat cards. One scan of drive_stats. */
export async function perfSummary() {
  const rows = await idb.getAll('drive_stats').catch(() => [])
  let z60 = null, z40 = null, brake = null
  for (const r of rows) {
    const p = r.perf || {}
    if (p.z60 && (!z60 || p.z60.s < z60.s)) z60 = { ...p.z60, start_ts: r.start_ts }
    if (p.z40 && (!z40 || p.z40.s < z40.s)) z40 = { ...p.z40, start_ts: r.start_ts }
    if (p.brake && (!brake || p.brake.mphs < brake.mphs)) brake = { ...p.brake, start_ts: r.start_ts }
  }
  return { z60, z40, brake }
}
