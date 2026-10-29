// Golden test for the on-device segmentation port (src/lib/segment.js): assert it
// reproduces backend/detail.py's fixes→trips output. The fixture is SYNTHETIC data run
// through the real Python pipeline (see gen-segment-fixture.py) — regenerate it when
// detail.py changes, then update segment.js until this passes again.
//
// Run: `npm test` (from frontend/) or `node tests/segment.test.mjs`.
//
// Tolerances are tiered on purpose:
//   EXACT   — drive identity + structure (boundaries, fix count, dates). Any diff = drift.
//   TIGHT   — geometry/accumulation (distance, durations, move bounds) to 1e-6.
//   PARITY  — values that pass through pyround at a band/coord boundary may differ by one
//             in the last kept digit. JS can't cheaply match CPython dtoa's exact-decimal
//             rounding; this is documented parity, not a bug (segment.js › pyround).
import fs from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { segmentFixes } from '../src/lib/segment.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const G = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'segment.synthetic.json'), 'utf8'))

const EXACT = ['start_ts', 'end_ts', 'n_fixes', 'dow', 'depart_minute', 'date',
               'start_local', 'has_obd', 'hidden']
const TIGHT = { distance_km: 1e-6, duration_min: 1e-6, moving_min: 1e-6, stopped_min: 1e-6,
  stop_pct: 1e-6, move_start_ts: 1e-6, move_end_ts: 1e-6, moving_span_min: 1e-6,
  layover_min: 1e-6, avg_rpm: 1e-6, max_rpm: 1e-6, avg_load: 1e-6, max_coolant_c: 1e-6,
  min_voltage: 1e-6, fuel_gal: 1e-6, mpg: 1e-6 }
const PARITY = { max_mph: 0.11, avg_moving_mph: 0.11, band_stopped: 0.11, band_local: 0.11,
  band_surface: 0.11, band_arterial: 0.11, band_highway: 0.11, start_fuel_pct: 0.11,
  end_fuel_pct: 0.11 }
const COORD_TOL = 1.1e-5 // ~1 m — last-digit lat/lon rounding parity

const near = (a, b, t) => (a == null && b == null ? true : a == null || b == null ? false : Math.abs(a - b) <= t)

function run() {
  const actual = segmentFixes(G.fixes, { splits: G.splits, merges: G.merges, hidden: G.hidden })
  const expected = G.expected
  const fails = []
  if (actual.length !== expected.length)
    fails.push(`trip count: expected ${expected.length}, got ${actual.length}`)

  for (let i = 0; i < Math.min(expected.length, actual.length); i++) {
    const e = expected[i]
    const a = actual[i]
    const tag = `trip ${i} (start_ts ${e.start_ts})`
    for (const k of EXACT)
      if (String(e[k]) !== String(a[k])) fails.push(`${tag}.${k}: expected ${e[k]}, got ${a[k]}`)
    for (const [k, t] of Object.entries(TIGHT))
      if (!near(e[k], a[k], t)) fails.push(`${tag}.${k}: expected ${e[k]}, got ${a[k]} (>1e-6)`)
    for (const [k, t] of Object.entries(PARITY))
      if (!near(e[k], a[k], t)) fails.push(`${tag}.${k}: expected ${e[k]}, got ${a[k]} (>${t})`)
    const ep = JSON.parse(e.path)
    const ap = a.path
    if (ep.length !== ap.length) fails.push(`${tag}.path length: ${ep.length} vs ${ap.length}`)
    else
      for (let j = 0; j < ep.length; j++)
        if (Math.abs(ep[j][0] - ap[j][0]) > COORD_TOL || Math.abs(ep[j][1] - ap[j][1]) > COORD_TOL) {
          fails.push(`${tag}.path[${j}]: expected ${ep[j]}, got ${ap[j]} (>${COORD_TOL}°)`)
          break
        }
    if (JSON.parse(e.stops).length !== a.stops.length) fails.push(`${tag}.stops length differs`)
  }

  if (fails.length) {
    console.error(`❌ segment.js FAILED (${fails.length}):\n  ` + fails.join('\n  '))
    process.exit(1)
  }
  console.log(`✅ segment.js matches detail.py on ${expected.length} synthetic trips`)
}

run()
