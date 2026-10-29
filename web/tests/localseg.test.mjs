// Unit test for the pure core of localseg.js (phone-primary device segmentation → replica
// rows). IDB glue (appendFixes/rebuildLocal) is thin and browser-only; the logic that
// matters — local-id assignment, embedded series, and prefer-local dedup — is pure and
// checked here against the synthetic fixture.
//
// Run: `node tests/localseg.test.mjs` (part of `npm test`).
import fs from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { computeLocalTrips, dedupPreferLocal, localId } from '../src/lib/localseg.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const G = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'segment.synthetic.json'), 'utf8'))
const expectedTss = G.expected.map((t) => t.start_ts)

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

// 1. computeLocalTrips reproduces the drives, tagged local + string-id'd, with path/stops
//    AND the speed/engine series embedded (phone-primary: the phone owns its drives' detail).
const local = computeLocalTrips(G.fixes, { merges: G.merges, hidden: G.hidden, splits: G.splits })
ok(local.length === G.expected.length, `count: expected ${G.expected.length}, got ${local.length}`)
for (let i = 0; i < local.length; i++) {
  const r = local[i]
  ok(r.id === localId(r.start_ts), `row ${i}: id should be L<start_ts>, got ${r.id}`)
  ok(r._local === 1, `row ${i}: _local flag missing`)
  ok(typeof r.path === 'string' && Array.isArray(JSON.parse(r.path)), `row ${i}: path not JSON string`)
  ok(typeof r.stops === 'string', `row ${i}: stops not JSON string`)
  ok(typeof r.series === 'string' && Array.isArray(JSON.parse(r.series)), `row ${i}: series not embedded`)
  const s = JSON.parse(r.series)
  ok(s.length > 0 && 'mph' in s[0] && 'lat' in s[0], `row ${i}: series points malformed`)
  ok(expectedTss.includes(r.start_ts), `row ${i}: unexpected start_ts ${r.start_ts}`)
}

// 2. Phone-primary: the device segments ALL of its own drives (no server-authoritative skip).
//    There's no serverStartTs argument anymore — computeLocalTrips always owns what it captured.
ok(computeLocalTrips(G.fixes, { merges: G.merges, hidden: G.hidden, splits: G.splits }).length === G.expected.length,
   'phone-primary: the device produces every drive it captured')

// 3. dedupPreferLocal keeps the phone's own (_local) row over a server-synced one for one
//    start_ts — the phone owns the drives it captured; the server row is only for the rest.
const serverRow = { start_ts: 123, id: 7, source: 'server' }
const localRow = { start_ts: 123, id: 'L123', _local: 1, source: 'device' }
for (const order of [[localRow, serverRow], [serverRow, localRow]]) {
  const kept = dedupPreferLocal(order)
  ok(kept.length === 1 && kept[0].source === 'device', `dedup(${order.map((r) => r.source)}) should keep local`)
}
// distinct start_ts are both kept; a server-only drive (no local competitor) survives.
ok(dedupPreferLocal([{ start_ts: 1, id: 'L1', _local: 1 }, { start_ts: 2, id: 5 }]).length === 2,
   'dedup: distinct drives should both survive')
ok(dedupPreferLocal([{ start_ts: 9, id: 5, source: 'server' }])[0].source === 'server',
   'dedup: a server-only drive (no local row) is kept')

if (fails.length) {
  console.error(`❌ localseg FAILED (${fails.length}):\n  ` + fails.join('\n  '))
  process.exit(1)
}
console.log(`✅ localseg: ${local.length} phone-owned drives (series embedded), prefer-local dedup OK`)
