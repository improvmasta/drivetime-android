// Legs: the stretches of a drive between its leg points (MARKERS.md §3).
//
// Vocabulary, because "leg" was overloaded three ways before this file existed:
//   leg point — a boundary inside a drive: its start, its end, a layover, or a marker
//   leg       — the driving stretch between two consecutive leg points
//
// A `mark-mark` leg is the authoritative unit: it is the stretch the driver actually
// delimited, it is what gets named ("Shop → Kowalski"), and it is what cross-drive stats
// will aggregate on. The `partial` legs around it (start→mark, mark→end, mark→stop) are
// still measured and shown, because the miles have to add up.
//
// Computed on the phone, like every other derived value. Pure — no IndexedDB, no network.

import { accumulate, haversineKm, KM_TO_MI, pyround } from './segment.js'

/** 50 yards. Two points this close describe the same spot: a marker stamped as you pull
 *  into the gas station IS the gas stop, not a 20-yard leg away from it. The same constant
 *  governs name inheritance (§4) — both encode one intuition, "this is the same place". */
export const ABSORB_M = 45.72

const metres = (a, b) => haversineKm(a.lat, a.lon, b.lat, b.lon) * 1000

/**
 * The ordered boundaries of a drive: its endpoints, the layovers a merge absorbed into it,
 * and the driver's markers — with markers absorbing any natural point they land on top of.
 *
 * `trip` needs `start_ts`/`end_ts`, a `path` (for the endpoint coordinates) and `layovers`.
 * `markers` are the rows `markersFor(trip)` returned.
 */
export function legPoints(trip, markers = []) {
  if (!trip?.start_ts || !trip?.end_ts) return []
  const path = trip.path || []
  if (!path.length) return []
  const at = (p) => ({ lat: p[0], lon: p[1] })

  const natural = [
    { kind: 'start', ts: trip.start_ts, ...at(path[0]) },
    ...(trip.layovers || []).map((s) => ({
      kind: 'stop', ts: s.start_ts, lat: s.lat, lon: s.lon, layover_min: s.min,
    })),
    { kind: 'end', ts: trip.end_ts, ...at(path[path.length - 1]) },
  ].filter((p) => p.ts != null && p.lat != null)

  const marks = markers.map((m) => ({
    kind: 'mark', ts: m.ts, lat: m.lat, lon: m.lon,
    marker_id: m.id, label: m.label || null,
  }))

  const all = [...natural, ...marks].sort((a, b) => a.ts - b.ts || rank(a) - rank(b))
  return absorb(all)
}

// When two points share a ts, the natural boundary sorts first so a mark absorbs INTO it
// and inherits its position rather than displacing it.
const rank = (p) => (p.kind === 'mark' ? 1 : 0)

/**
 * Collapse a mark into an adjacent point within ABSORB_M — the natural point keeps its
 * position and `layover_min` (a drive's start must stay at `start_ts` or the legs no longer
 * span it), the mark contributes its identity, label and `mark` kind. Two marks stamped at
 * one spot (a double-tap, or a post-drive mark placed where one already exists) collapse the
 * same way. Without this, marking your arrival at a gas stop mints a spurious 20-yard leg.
 */
function absorb(points) {
  const out = []
  for (const p of points) {
    const prev = out[out.length - 1]
    if (prev && (prev.kind === 'mark' || p.kind === 'mark') && metres(prev, p) <= ABSORB_M) {
      out[out.length - 1] = merge(prev, p)
      continue
    }
    out.push(p)
  }
  return out
}

// The natural point wins position; the mark wins identity. Two marks: the earlier wins both.
function merge(a, b) {
  const anchor = a.kind === 'mark' && b.kind !== 'mark' ? b : a
  const mark = a.kind === 'mark' ? a : b.kind === 'mark' ? b : null
  return {
    ...anchor,
    kind: mark ? 'mark' : anchor.kind,
    marker_id: mark?.marker_id ?? anchor.marker_id,
    label: mark?.label ?? anchor.label ?? null,
    layover_min: a.layover_min ?? b.layover_min,
    absorbed: [a.kind, b.kind].filter((k) => k !== 'mark')[0] || undefined,
  }
}

/** The fixes of `series` inside [t0, t1], endpoints included, so adjacent slices share a
 *  boundary fix and their distances partition the drive's. */
function slice(series, t0, t1) {
  return series.filter((f) => f.ts >= t0 && f.ts <= t1)
}

/**
 * Measure the legs between a drive's leg points over its fix series.
 *
 * `series` is any [{ts, lat, lon, speed_mph?}] covering the drive — the raw fix buffer for a
 * phone-tracked drive, or the downsampled chart series for one the phone never held. The
 * downsampled case loses a little distance to chord-cutting, so the legs are rescaled to sum
 * to the drive's own `distance_km`: the invariant a mileage log lives or dies by is that the
 * legs add up to the drive, and a leg table that quietly disagrees with the headline figure
 * is worse than no leg table. On an exact fix series the scale factor is 1 to float noise.
 */
export function computeLegs(trip, markers = [], series = []) {
  const points = labelPoints(legPoints(trip, markers))
  if (points.length < 2 || series.length < 2) return { points, legs: [] }

  const layovers = (trip.layovers || []).map((s) => [s.start_ts, s.end_ts])
  const raw = []
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]
    const to = points[i]
    const seg = slice(series, from.ts, to.ts)
    const a = accumulate(seg, layovers)
    raw.push({
      from, to,
      kind: from.kind === 'mark' && to.kind === 'mark' ? 'mark-mark' : 'partial',
      _dist: a.dist,
      duration_min: (to.ts - from.ts) / 60,
      moving_min: a.movingS / 60,
      _movingSpeedTime: a.movingSpeedTime,
      _movingTime: a.movingTime,
    })
  }

  const sum = raw.reduce((t, l) => t + l._dist, 0)
  const scale = sum > 0 && trip.distance_km > 0 ? trip.distance_km / sum : 1
  return {
    points,
    legs: raw.map((l) => {
      const km = l._dist * scale
      return {
        from: l.from, to: l.to, kind: l.kind,
        distance_km: pyround(km, 3),
        miles: pyround(km * KM_TO_MI, 1),
        duration_min: pyround(l.duration_min, 1),
        moving_min: pyround(l.moving_min, 1),
        avg_mph: l._movingTime ? pyround(l._movingSpeedTime / l._movingTime, 1) : 0,
      }
    }),
  }
}

/**
 * Display names for a drive's leg points: a marker's own label, else "Marker N" numbered in
 * route order (the same numbering the live bar's "since #N" uses), else what the point is.
 */
export function labelPoints(points) {
  let n = 0
  return points.map((p) => {
    if (p.kind === 'mark') {
      n += 1
      return { ...p, n, display: p.label || `Marker ${String(n).padStart(2, '0')}` }
    }
    const display = p.kind === 'start' ? 'Start' : p.kind === 'end' ? 'End' : 'Stop'
    return { ...p, display: p.label || display }
  })
}
