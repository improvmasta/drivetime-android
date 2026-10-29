// Golden test for lib/localmileage.js: the pure computeMileageReport() must reproduce
// backend/mileage.py report() key-for-key (per-tag totals, grand + deductible split,
// unclassified / excluded tallies, route-default suggestions, and the per-drive ledger)
// from the same replica rows. This fixture carries no places, so labels are null on both
// sides; label parity is pinned in tests/labels.test.mjs against the real place tables, which
// replicate now — the ledger names its own endpoints offline. Everything else, including
// suggested_tag_id, is compared exactly.
//
// Fixture (tests/fixtures/mileage.golden.json) is generated from mileage.py over synthetic
// drives (recurring routes on a clean coordinate grid so od_key rounding matches) so this
// stays a JS-vs-Python parity check. To regenerate after a mileage.py change, re-run the
// generator documented in the B4/B7b work (synthetic in-memory DB → report() dump).
//
// Run: `node tests/localmileage.test.mjs` (part of `npm test`).
import fs from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import {
  computeMileageReport, computeTotals,
  buildMileageCsv, mileageCsvPreview, reportFromRows, rowClass, exportRows,
} from '../src/lib/localmileage.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const G = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'mileage.golden.json'), 'utf8'))
const { drives, purposes, tags } = G.raw

const fails = []
for (const [key, expected] of Object.entries(G.reports)) {
  const [frm, to] = key.split('|').map((s) => (s === 'None' ? null : s))
  const got = computeMileageReport({ drives, purposes, tags }, frm, to, null)
  if (JSON.stringify(got) !== JSON.stringify(expected)) {
    for (const k of Object.keys(expected)) {
      if (JSON.stringify(expected[k]) !== JSON.stringify(got[k]))
        fails.push(`window ${key} differs at .${k}\n   exp ${JSON.stringify(expected[k]).slice(0, 240)}\n   got ${JSON.stringify(got[k]).slice(0, 240)}`)
    }
  }
}

if (fails.length) {
  console.error('❌ localmileage: report does not match backend/mileage.py')
  for (const f of fails) console.error('   ' + f)
  process.exit(1)
}
console.log(`✅ localmileage: computeMileageReport matches mileage.py across ${Object.keys(G.reports).length} windows`)

// ---- B5: computeTotals aggregation (windowing / dedup / weighted avg / median) ----
// Deterministic per-drive aggregation checked against hand-computed expectations. (Parity
// of avg/median with the per-fix server figures is inherently approximate and verified
// separately against real data, not asserted here.)
const NOW = 1_000_000_000
const D = (days, o) => ({ start_ts: NOW - days * 86400, ...o })
const totalsDrives = [
  D(1, { id: 999, distance_km: 999, moving_min: 999, max_mph: 999, avg_moving_mph: 999 }), // server dup of the phone's drive → LOSES (phone-primary)
  D(3, { id: 2, distance_km: 20, moving_min: 30, max_mph: 80, avg_moving_mph: 40, hidden: 1 }), // hidden counts (server has no hidden filter)
  D(10, { id: 3, distance_km: 5, moving_min: 10, max_mph: 50, avg_moving_mph: 25 }),
  D(40, { id: 4, distance_km: 100, moving_min: 100, max_mph: 90, avg_moving_mph: 55 }),
  D(1, { id: 'L' + (NOW - 86400), _local: 1, distance_km: 10, moving_min: 20, max_mph: 60, avg_moving_mph: 30 }), // the phone's own row → WINS
]
const totalCases = [
  ['7d', [7, 0], { trips: 2, km: 30, moving_h: 0.8, top_mph: 80, avg_mph: 36, median_mph: 35 }],
  ['30d', [30, 0], { trips: 3, km: 35, moving_h: 1, top_mph: 80, avg_mph: 34.2, median_mph: 30 }],
  ['30d prior', [30, 1], { trips: 1, km: 100, moving_h: 1.7, top_mph: 90, avg_mph: 55, median_mph: 55 }],
  ['all', [null, 0], { trips: 4, km: 135, moving_h: 2.7, top_mph: 90, avg_mph: 47.2, median_mph: 35 }],
  ['empty', [1, 5], { trips: 0, km: null, moving_h: null, top_mph: null, avg_mph: null, median_mph: null }],
]
const tFails = []
for (const [name, [days, off], exp] of totalCases) {
  const got = computeTotals(totalsDrives, days, off, NOW)
  for (const k of Object.keys(exp)) {
    if (got[k] !== exp[k]) tFails.push(`${name}.${k}: expected ${exp[k]}, got ${got[k]}`)
  }
}
if (tFails.length) {
  console.error('❌ localmileage: computeTotals aggregation wrong')
  for (const f of tFails) console.error('   ' + f)
  process.exit(1)
}
console.log(`✅ localmileage: computeTotals aggregates correctly across ${totalCases.length} windows (dedup + hidden + weighted avg + median + empty→null)`)

// ---------------------------------------------------------------------------
// The export's three row classes. An EXCLUDED drive carries no tag_id either, so any code
// that reads "no tag" as "untagged" sweeps the drives you deliberately threw out into the
// file — under the label "Untagged", inside the IRS total. That is what this pins.
const exTags = [
  { id: 1, name: 'Business', rate: 0.67, deductible: 1, color: '#4ade80' },
]
const exRows = [
  { id: 'a', date: '2026-03-02', start_local: '2026-03-02T08:00', miles: 10, tag_id: 1, rate: 0.67, amount: 6.7, note: '', excluded: 0 },
  { id: 'b', date: '2026-03-03', start_local: '2026-03-03T08:00', miles: 5, tag_id: null, rate: 0, amount: 0, note: '', excluded: 0 }, // untagged
  { id: 'c', date: '2026-03-04', start_local: '2026-03-04T08:00', miles: 99, tag_id: null, rate: 0, amount: 0, note: '', excluded: 1 }, // thrown out
]
const cls = exRows.map(rowClass).join(',')
const exFails = []
if (cls !== 'tagged,untagged,excluded') exFails.push(`rowClass: expected tagged,untagged,excluded — got ${cls}`)

const csvFor = (opts) => buildMileageCsv(reportFromRows(exRows, exTags, opts), opts)

// default: the classified-only IRS log
const plain = csvFor({})
if (plain.includes('Untagged') || plain.includes('Excluded')) exFails.push('default export leaked an untagged/excluded row')

// include untagged: the 5-mile untagged drive joins — the 99-mile EXCLUDED one must NOT
const withUn = csvFor({ includeUntagged: true })
if (!withUn.includes('Untagged')) exFails.push('includeUntagged did not write the untagged row')
if (withUn.includes('Excluded') || withUn.includes('99.0'))
  exFails.push('includeUntagged swept the EXCLUDED drive into the file (the bug this pins)')

// include excluded: it appears, labelled Excluded, with its own total — and stays OUT of the grand
const withEx = csvFor({ includeUntagged: true, includeExcluded: true })
if (!withEx.includes('Excluded total')) exFails.push('includeExcluded did not write an Excluded total line')
if (!withEx.includes('99.0')) exFails.push('includeExcluded did not write the excluded row')
const gEx = reportFromRows(exRows, exTags, { includeUntagged: true, includeExcluded: true }).grand
if (gEx.miles !== 15) exFails.push(`excluded miles must stay out of the grand total: expected 15, got ${gEx.miles}`)
if (gEx.deductible_amount !== 6.7) exFails.push(`deductible amount wrong: expected 6.7, got ${gEx.deductible_amount}`)

// the preview is the same gate, so it can never disagree with the file
const pv = mileageCsvPreview(reportFromRows(exRows, exTags, { includeUntagged: true }), { includeUntagged: true }, 10)
if (pv.total !== 2) exFails.push(`preview total: expected 2 (tagged + untagged), got ${pv.total}`)
if (pv.rows.length !== exportRows({ rows: exRows }, { includeUntagged: true }).length)
  exFails.push('preview rows disagree with exportRows — the file and its picture can diverge')

if (exFails.length) {
  console.error('❌ localmileage: export row classes wrong')
  for (const f of exFails) console.error('   ' + f)
  process.exit(1)
}
console.log('✅ localmileage: export row classes — excluded drives never ride along as "Untagged", and stay out of the grand total')
