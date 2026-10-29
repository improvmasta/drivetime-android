// rebuildLocal() runs on a 60s timer, on every launch, on every `online` event and on every
// foreground. It used to re-segment the ENTIRE fix buffer and re-serialize every drive's path
// and speed series each time — O(drives × fixes) — even when not one fix had arrived.
//
// This pins the two fixes: (1) a fingerprint gate that skips the whole rebuild when nothing a
// rebuild reads has changed, and (2) a binary-search slice of each drive's fixes that must be
// byte-identical to the old per-drive `fixes.filter(...)` full scan. Also covers trip_splits,
// which now replicate and so must reach segmentation.
//
// Run: `node tests/rebuild.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import fs from 'fs'
import assert from 'node:assert/strict'
const idb = await import('../src/lib/idb.js')
const { rebuildLocal, computeLocalTrips } = await import('../src/lib/localseg.js')

const G = JSON.parse(fs.readFileSync(new URL('./fixtures/segment.synthetic.json', import.meta.url),'utf8'))

await idb.putMany('fixes', G.fixes)
// the fixture's expected trips include a user split — seed the overlay it lives in
await idb.putMany('trip_splits', G.splits.map((at_ts) => ({ at_ts, created_ts: 1 })))
let n = await rebuildLocal()
console.log('first rebuild ->', n, 'drives (expected', G.expected.length + ')')
assert.equal(n, G.expected.length)

n = await rebuildLocal()
console.log('second rebuild, nothing changed ->', n, '(-1 = skipped)')
assert.equal(n, -1, 'unchanged input must skip entirely')

// a new fix un-skips
const last = G.fixes[G.fixes.length-1]
await idb.putMany('fixes', [{...last, ts: last.ts + 10_000}])
assert.notEqual(await rebuildLocal(), -1, 'new fixes force a rebuild')
assert.equal(await rebuildLocal(), -1, 'and it settles back to skipping')

// overlay edit with the SAME count must still rebuild
await idb.putMany('trip_merges', [{pk:'a|b', left_ts:1, right_ts: G.fixes[5].ts}])
assert.notEqual(await rebuildLocal(), -1, 'a merge forces a rebuild')
assert.equal(await rebuildLocal(), -1, 'settles')
await idb.del('trip_merges', 'a|b')
await idb.putMany('trip_merges', [{pk:'c|d', left_ts:1, right_ts: 999999}])
assert.notEqual(await rebuildLocal(), -1, 'swap one merge for another (same count) still rebuilds')

// splits now reach segmentation
await idb.putMany('trip_splits', [{at_ts: G.fixes[10].ts, created_ts: 1}])
assert.notEqual(await rebuildLocal(), -1, 'a split forces a rebuild')

assert.notEqual(await rebuildLocal({force:true}), -1, 'force ignores the fingerprint')

// binary-search slice == the ORIGINAL filter, compared through seriesFromFixes itself
const { segmentFixes, seriesFromFixes } = await import('../src/lib/segment.js')
const oldComputeLocalTrips = (fixes, opts) =>
  segmentFixes(fixes, opts).map((t) => ({
    start_ts: t.start_ts,
    series: JSON.stringify(seriesFromFixes(fixes.filter((f) => f.ts >= t.start_ts && f.ts <= t.end_ts))),
  }))

const opts = {merges:G.merges, hidden:G.hidden, splits:G.splits}
const now = computeLocalTrips(G.fixes, opts)
const was = oldComputeLocalTrips(G.fixes, opts)
assert.deepEqual(now.map(t=>t.series), was.map(t=>t.series), 'binary-search slice == original filter, series-for-series')
assert.deepEqual(now.map(t=>t.start_ts), was.map(t=>t.start_ts), 'same drives')

const rev = computeLocalTrips([...G.fixes].reverse(), opts)
assert.deepEqual(rev.map(t=>t.series), was.map(t=>t.series), 'unsorted input yields identical series')
for (const t of now) assert.ok(JSON.parse(t.series).length > 0, 'each drive got its own fixes')
console.log(`computeLocalTrips: slice == filter across ${now.length} drives, order-independent`)
console.log('\n\u2705 rebuild gate + slice verified')
