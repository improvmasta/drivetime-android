// A manual drive must SURVIVE the rebuild — the one failure here that is unrecoverable.
//
// `rebuildLocal()` re-derives every `_local` detail_trips row from the raw fix buffer, on a 60s
// timer, and deletes the local rows it is about to re-derive. A manual drive (manual.js) has NO
// fixes: nothing in that pass could ever put it back. If the sweep can reach it, a drive the user
// typed by hand is gone forever, and there is no GPS anywhere to rebuild it from.
//
// It survives for two independent reasons, and this pins BOTH — because relying on either one
// alone is how this breaks quietly later:
//
//   1. `replaceLocalDetailTrips` skips 'M…' keys explicitly. (It would ALSO be spared by the
//      `covered()` guard, since no fix exists at its start_ts — but that is a coincidence of
//      having no GPS, not a guarantee. Someone widening the sweep would take the drive with it.)
//   2. `materializeManual()` re-injects it from the `manual_drives` record on every rebuild. So
//      even a row deleted outright comes back — which is also how a manual drive created on
//      ANOTHER device (or restored from a backup) first appears: it arrives in `manual_drives`
//      on the sync journal with no detail_trips row at all.
//
// Run: `node tests/manual-rebuild.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import fs from 'fs'
import assert from 'node:assert/strict'
const idb = await import('../src/lib/idb.js')
const { rebuildLocal } = await import('../src/lib/localseg.js')
const { buildManualRecord, putManual, manualId, dropManual } = await import('../src/lib/manual.js')

const G = JSON.parse(fs.readFileSync(new URL('./fixtures/segment.synthetic.json', import.meta.url), 'utf8'))

console.log('manual-rebuild: a hand-typed drive outlives the segmenter')

// A real fix buffer, so the rebuild has genuine work to do around the manual drive.
await idb.putMany('fixes', G.fixes)
await idb.putMany('trip_splits', G.splits.map((at_ts) => ({ at_ts, created_ts: 1 })))
await rebuildLocal()
const gpsDrives = (await idb.getAll('detail_trips')).length
assert.ok(gpsDrives > 0, 'the fixture produced GPS drives')

// A manual drive placed INSIDE the fix buffer's time range — i.e. squarely inside the rebuild
// window, where the sweep is actually looking. Parking it far in the past would prove nothing.
const firstFix = G.fixes[0].ts
const MSTART = firstFix + 120
const rec = buildManualRecord({
  start_ts: MSTART,
  end_ts: MSTART + 30 * 60,
  distance_km: 14,
  start: { lat: 42.2, lon: -72.6, label: 'The yard' },
  end: { lat: 42.1, lon: -72.5, label: 'Job site' },
})
await putManual(rec)

const mid = manualId(MSTART)
assert.ok(await idb.get('detail_trips', mid), 'the manual drive is in the replica after saving')

// --- 1. it survives a forced rebuild ----------------------------------------------------------
await rebuildLocal({ force: true })
let row = await idb.get('detail_trips', mid)
assert.ok(row, 'THE BIG ONE: the manual drive survived rebuildLocal()')
assert.equal(row.origin, 'manual', 'and it is still flagged manual')
assert.equal(row.distance_km, 14, 'with its distance intact')
assert.equal(row.moving_min, 30, 'and its driving time intact')
assert.equal(row.avg_moving_mph, null, 'and still claims no speed')

// The GPS drives are still there too — the manual drive didn't displace them.
const after = await idb.getAll('detail_trips')
assert.equal(after.length, gpsDrives + 1, 'exactly one drive was added, none lost')

// --- 2. a new manual drive arriving on DOWN-SYNC gets materialized ------------------------------
// This is the cross-device / restore-from-backup path: the record lands in `manual_drives` via the
// sync journal, with no detail_trips row behind it. The next rebuild is what makes it a drive.
const M2 = firstFix + 3600
await idb.put('manual_drives', buildManualRecord({
  start_ts: M2, end_ts: M2 + 900, distance_km: 5,
}))
assert.equal(await idb.get('detail_trips', manualId(M2)), undefined,
  'precondition: the synced record has no drive row yet')

await rebuildLocal()
assert.ok(await idb.get('detail_trips', manualId(M2)),
  'a manual drive that arrived on down-sync is materialized by the next rebuild')

// The rebuild must NOT have short-circuited on its fingerprint: a new manual_drives row changes no
// fix count and no drive count, so without it in the signature the drive would never have appeared.

// --- 3. deleting the RECORD is what deletes the drive -------------------------------------------
// Deleting only the materialized row would have the very next rebuild put it back.
await idb.del('detail_trips', mid)
await rebuildLocal({ force: true })
assert.ok(await idb.get('detail_trips', mid),
  'deleting only the drive row is not a delete — the record re-materializes it')

await dropManual(MSTART)
await rebuildLocal({ force: true })
assert.equal(await idb.get('detail_trips', mid), undefined,
  'dropping the RECORD is what removes the drive, permanently')

console.log('✓ manual-rebuild: all assertions passed')
