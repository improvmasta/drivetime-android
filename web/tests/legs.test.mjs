// legs.js: a drive's leg points and the stretches between them (MARKERS.md §3).
//
// Three things must hold or the Legs tab lies to the driver:
//   1. the ABSORB rule — a marker stamped on a gas stop IS that stop, not a 20-yard leg
//      away from it, and a double-tap is one point, not two;
//   2. mark-mark vs partial classification — only a stretch the driver delimited at BOTH
//      ends is authoritative;
//   3. the leg distances SUM to the drive's own distance_km. A mileage log whose legs
//      disagree with its headline mileage is worse than one with no legs at all.
//
// Run: `node tests/legs.test.mjs` (part of `npm test`).
import assert from 'node:assert/strict'
import { computeLegs, legPoints, ABSORB_M } from '../src/lib/legs.js'
import { KM_TO_MI } from '../src/lib/segment.js'

// A straight 1 Hz drive north at ~40 mph: 0.00016° lat/s ≈ 17.8 m/s.
const T0 = 1_700_000_000
const STEP = 0.00016
const N = 600 // 10 minutes
const fixes = Array.from({ length: N }, (_, i) => (
  { ts: T0 + i, lat: 40 + i * STEP, lon: -83, speed_mph: 40 }))
const latAt = (i) => 40 + i * STEP

// distance_km computed the way computeTrip would (accumulate over every interval)
import { accumulate } from '../src/lib/segment.js'
const DIST_KM = accumulate(fixes).dist

const trip = {
  start_ts: T0, end_ts: T0 + N - 1, distance_km: DIST_KM,
  path: [[40, -83], [latAt(N - 1), -83]],
  layovers: [],
}
const mk = (id, i, extra = {}) => ({ id, ts: T0 + i, lat: latAt(i), lon: -83, ...extra })

const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }

// ---- 1. no markers → one leg, start→end, and it IS the drive ----
{
  const { points, legs } = computeLegs(trip, [], fixes)
  ok(points.length === 2, `bare drive has 2 leg points, got ${points.length}`)
  ok(legs.length === 1 && legs[0].kind === 'partial', 'start→end is a partial leg (nobody delimited it)')
  ok(Math.abs(legs[0].distance_km - DIST_KM) < 1e-3, 'the single leg is the whole drive (to the metre it rounds to)')
}

// ---- 2. two markers → three legs, the middle one authoritative ----
{
  const markers = [mk('a', 200), mk('b', 400)]
  const { points, legs } = computeLegs(trip, markers, fixes)
  ok(points.length === 4, `start + 2 marks + end = 4 points, got ${points.length}`)
  ok(legs.map((l) => l.kind).join(',') === 'partial,mark-mark,partial',
    `only the driver-delimited middle is mark-mark, got ${legs.map((l) => l.kind).join(',')}`)
  ok(legs[1].from.marker_id === 'a' && legs[1].to.marker_id === 'b', 'the mark-mark leg runs a→b')

  const sum = legs.reduce((t, l) => t + l.distance_km, 0)
  ok(Math.abs(sum - trip.distance_km) < 0.002, `legs sum to the drive (${sum} vs ${trip.distance_km})`)
  ok(legs.every((l) => l.avg_mph > 35 && l.avg_mph < 45), 'each leg reports the ~40 mph it was driven at')
  ok(Math.abs(legs[1].duration_min - 200 / 60) < 0.05, 'the middle leg lasted 200 s')
  ok(Math.abs(legs[1].miles - legs[1].distance_km * KM_TO_MI) < 0.06, 'miles track km')
}

// ---- 3. ABSORB: a marker on the drive's start collapses into it ----
{
  // 2 fixes in ≈ 35 m — inside the 45.72 m (50 yd) rule
  const near = mk('m', 2)
  ok(legPoints(trip, [near]).length === 2, 'a mark within 50 yd of the start absorbs into it')
  const [p0] = legPoints(trip, [near])
  ok(p0.kind === 'mark', 'the merged point is a mark (the driver named this spot)')
  ok(p0.ts === trip.start_ts, 'but it keeps the START ts — else the legs no longer span the drive')
  ok(p0.marker_id === 'm', 'and the marker\'s identity')

  // 4 fixes in ≈ 71 m — outside it
  ok(legPoints(trip, [mk('m', 4)]).length === 3, 'a mark beyond 50 yd of the start is its own point')
}

// ---- 4. ABSORB: a double-tap is one leg point, not a zero-length leg ----
{
  const { points, legs } = computeLegs(trip, [mk('x', 300), mk('y', 301)], fixes)
  ok(points.length === 3, `a double-tap yields one mark, got ${points.length} points`)
  ok(!legs.some((l) => l.distance_km === 0), 'no zero-length sliver leg')
  ok(points[1].marker_id === 'x', 'the earlier tap wins identity')
}

// ---- 5. ABSORB: a marker stamped at a gas stop IS the stop, and keeps its layover_min ----
{
  // A merged drive. The layover is the interval between two adjacent fixes (what detail.py
  // stores), and it contributes NO distance — so the drive's own distance_km must exclude it,
  // exactly as computeTrip would. Get that wrong and the sum check below passes vacuously,
  // because computeLegs rescales its legs onto whatever distance_km it is handed.
  const LO = [[T0 + 300, T0 + 301]]
  const withStop = {
    ...trip,
    distance_km: accumulate(fixes, LO).dist,
    layovers: [{ lat: latAt(300), lon: -83, start_ts: T0 + 300, end_ts: T0 + 301, min: 12.5 }],
  }
  ok(withStop.distance_km < DIST_KM, 'the layover interval carries no distance')
  const pts = legPoints(withStop, [mk('g', 301)]) // marked arrival, ~18 m from the stop
  ok(pts.length === 3, `stop + mark collapse to one point, got ${pts.length}`)
  const p = pts[1]
  ok(p.kind === 'mark', 'the collapsed point reads as a mark')
  ok(p.layover_min === 12.5, 'and keeps the layover it absorbed')
  ok(p.marker_id === 'g', 'and the marker id')
  ok(p.ts === T0 + 300, 'anchored on the stop, not the mark')

  // ...and the miles still add up across a layover, which contributes no distance
  const { legs } = computeLegs(withStop, [mk('g', 301)], fixes)
  const sum = legs.reduce((t, l) => t + l.distance_km, 0)
  ok(Math.abs(sum - withStop.distance_km) < 0.002, 'legs sum to the drive across a layover')
}

// ---- 5b. on an EXACT fix series the rescale must be a no-op ----
// computeLegs rescales legs onto trip.distance_km so a downsampled series still adds up.
// That normalisation must never paper over a real measurement error: fed the true fixes,
// each leg has to equal what accumulate() reports for its own slice, untouched.
{
  const markers = [mk('a', 200), mk('b', 400)]
  const { legs } = computeLegs(trip, markers, fixes)
  const bounds = [[T0, T0 + 200], [T0 + 200, T0 + 400], [T0 + 400, T0 + N - 1]]
  bounds.forEach(([t0, t1], i) => {
    const truth = accumulate(fixes.filter((f) => f.ts >= t0 && f.ts <= t1)).dist
    ok(Math.abs(legs[i].distance_km - truth) < 1e-3,
      `leg ${i} measures its own slice (${legs[i].distance_km} vs ${truth}) — no rescale fudge`)
  })
}

// ---- 6. a marker's own label wins; unnamed marks number in route order ----
{
  const { points } = computeLegs(trip, [mk('a', 200, { label: 'Kowalski' }), mk('b', 400)], fixes)
  ok(points[0].display === 'Start' && points[3].display === 'End', 'endpoints name themselves')
  ok(points[1].display === 'Kowalski', 'a named marker uses its label')
  ok(points[2].display === 'Marker 02', 'an unnamed one numbers in route order (zero-padded)')
}

// ---- 7. degrade honestly, never throw ----
{
  ok(legPoints(null, []).length === 0, 'no trip → no points')
  ok(legPoints({ start_ts: 1, end_ts: 2, path: [] }, []).length === 0, 'no path → no points')
  ok(computeLegs(trip, [mk('a', 200)], []).legs.length === 0, 'no series → no legs (but no throw)')
  ok(ABSORB_M > 45 && ABSORB_M < 46, 'ABSORB_M is 50 yards')
}

if (fails.length) {
  console.error('❌ legs failures:')
  for (const f of fails) console.error('   ' + f)
  process.exit(1)
}
console.log('✅ legs: absorb rule (mark on a stop/start = one point), mark-mark vs partial, legs sum to distance_km')
