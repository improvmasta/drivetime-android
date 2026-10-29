// A coarse GPS fix must not be able to invent a speed, a top speed, or a mile.
//
// This is the drive that produced these tests: a 15-minute trip through town, average 16 mph,
// that the app reported as touching 100 mph with 96 mph of "highway average" — and drew leaving
// the road entirely. The phone was stuck in its LIGHT tier (see DriveDetector.onFix), where the
// fused provider answers with wifi/cell-derived positions that carry NO Doppler. Every step of
// that drive therefore took `speedBetween`'s derived distance/time guess, computed between two
// positions that could be a kilometre out — and the guess was then `Math.min(…, 100.0)`'d into a
// number that looks like a speed a car can do.
//
// Three separate defects had to line up, and each gets a test here:
//   1. the clamp made an impossible value look plausible instead of rejecting it,
//   2. robustMaxMph's neighbour test cannot fire on a teleport (it makes TWO adjacent spikes,
//      each shielding the other) — the shape it was written for is the one shape a position
//      jump never produces,
//   3. the fabricated distance went into the odometer, which on a mileage log is the product.
//
// Run: `npm test` (from frontend/) or `node tests/spikes.test.mjs`.
import { computeTrip, robustMaxMph } from '../src/lib/segment.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

const M_PER_DEG_LAT = 111320.0
const LAT0 = 41.577, LON0 = -73.409   // New Milford, CT

/** A fix `metresNorth` up the road at `ts`. `speed_mph`/`acc_m` omitted when null. */
const fix = (ts, metresNorth, speed_mph = null, acc_m = null) => {
  const f = { ts, lat: LAT0 + metresNorth / M_PER_DEG_LAT, lon: LON0 }
  if (speed_mph != null) f.speed_mph = speed_mph
  if (acc_m != null) f.acc_m = acc_m
  return f
}

const trip = (fixes) => computeTrip({ fixes, layovers: [] }, false)

// ---- 1. the clamp -------------------------------------------------------------------------
// A LIGHT-tier drive: no Doppler on any fix, 60 s apart, ~16 mph of real ground track. Then one
// fix lands 500 m off true and the next (a dense onset probe, 3 s later) snaps back to reality.
// That correction used to be billed as travel: 500 m in 3 s is ~370 mph, clamped to exactly 100.
{
  const fixes = []
  let m = 0
  for (let i = 0; i < 10; i++) { fixes.push(fix(i * 60, m)); m += 429 }   // ~16 mph, no Doppler
  fixes.push(fix(600, m + 500))                                          // the coarse fix, 500 m off
  fixes.push(fix(603, m))                                                // probe snaps back: ~370 mph
  for (let i = 1; i <= 5; i++) { m += 429; fixes.push(fix(603 + i * 60, m)) }

  const t = trip(fixes)
  ok(t != null, 'clamp: the drive should still segment')
  ok(t.max_mph !== 100, `clamp: max_mph is exactly 100 — the clamp is still there (got ${t?.max_mph})`)
  ok(t.max_mph < 60, `clamp: a 16 mph drive must not report a highway top speed (got ${t?.max_mph})`)
  ok(!t.hwy_avg_mph || t.hwy_avg_mph < 60,
    `clamp: phantom highway average from a GPS jump (got ${t?.hwy_avg_mph})`)
  ok(!t.hwy_share_pct, `clamp: phantom highway share from a GPS jump (got ${t?.hwy_share_pct})`)
}

// ---- 2. robustMaxMph, on the shape a teleport actually makes -------------------------------
// One bad FIX sits between two good ones, so it makes TWO adjacent bad STEPS — out and back.
// The old neighbour test compared each spike against the other, saw a difference of ~0, and kept
// both. It could only ever catch the lone spike a position jump cannot produce.
{
  const town = (n) => Array.from({ length: n }, () => [16, 1])
  ok(robustMaxMph([...town(3), [370, 1], ...town(3)]) === 16,
    'robustMax: a lone spike must be rejected')
  ok(robustMaxMph([...town(3), [370, 1], [370, 1], ...town(3)]) === 16,
    'robustMax: a TELEPORT (two adjacent spikes) must be rejected — this is the real shape')
  ok(robustMaxMph([[16, 60], [16, 60], [370, 60], [370, 60], [16, 60]]) === 16,
    'robustMax: same at the LIGHT tier\'s 60 s sampling')
  // ...without rejecting a car that genuinely accelerates.
  ok(robustMaxMph([[0, 1], [10, 1], [20, 1], [30, 1], [40, 1], [50, 1]]) === 50,
    'robustMax: a real hard acceleration must survive')
  ok(robustMaxMph([[70, 60], [72, 60], [71, 60]]) === 72,
    'robustMax: steady highway cruising must survive')
}

// ---- 3. the odometer ----------------------------------------------------------------------
// The snap-back is the part that was billed. A coarse fix sits 500 m off true; three seconds
// later a dense onset probe lands on the real position. `dist` accrued from the raw positions
// unconditionally, so that 500 m correction — a measurement error being cancelled, not a metre
// of road — went onto the odometer. And it went on TWICE, out and back.
//
// Note what this test does NOT claim: that the coarse fix's own 500 m offset can be removed. At
// 60 s spacing an 800 m sideways drift implies 30 mph, which is a perfectly ordinary speed, and
// nothing in the data distinguishes it from a real detour. Only `acc_m` can — which is why it is
// now recorded, and why drives logged before it was cannot be fully repaired.
{
  const clean = []
  let m = 0
  for (let i = 0; i < 12; i++) { clean.push(fix(i * 60, m, 16)); m += 429 }

  const jumped = clean.map((f) => ({ ...f }))
  // Fix #6 lands 500 m off with no Doppler; #7 is a probe fix 3 s later, back on the road.
  jumped[6] = fix(6 * 60, 6 * 429 + 500)
  jumped[7] = fix(6 * 60 + 3, 6 * 429, 16)   // ~370 mph of "travel" between them

  const a = trip(clean), b = trip(jumped)
  ok(a != null && b != null, 'odometer: both drives should segment')
  ok(b.max_mph < 60, `odometer: the snap-back must not read as a top speed (got ${b?.max_mph})`)

  // One bad fix bills its error TWICE — once going out (929 m at 34.6 mph: plausible, and so
  // uncatchable here) and once snapping back (500 m in 3 s: impossible, and now rejected). So
  // this asserts the halving, not a cure. Curing it means dropping the bad FIX and re-linking
  // 5→7 — an outlier pre-pass over the fix stream, which is a bigger change than this one and is
  // written up as open work. The detection fix is what stops the bad fix arriving at all.
  const drift = Math.abs(b.distance_km - a.distance_km)
  ok(drift < 0.6,
    `odometer: expected ≤ the one-way offset (~500 m); got ${(drift * 1000).toFixed(0)} m — the ` +
    `snap-back is being billed again`)
}

// ---- 4. what must NOT change ---------------------------------------------------------------
// The gates reject fiction, not fast driving. A real highway run reports its real numbers.
{
  const fixes = []
  let m = 0
  for (let i = 0; i < 30; i++) { fixes.push(fix(i * 10, m, 70)); m += 313 }  // 70 mph, 10 s apart
  const t = trip(fixes)
  ok(t != null && Math.abs(t.max_mph - 70) < 0.5, `highway: real 70 mph must survive (got ${t?.max_mph})`)
  ok(t.hwy_share_pct > 90, `highway: a real highway run must still read as highway (got ${t?.hwy_share_pct})`)
}

if (fails.length) {
  console.error('❌ spikes:')
  for (const f of fails) console.error('   - ' + f)
  process.exit(1)
}
console.log('✅ spikes: a coarse fix cannot invent a speed, a top speed, or a mile')
