// Bootstrap reconcile (applyDelta Phase B) — THE 2026-07-10 fix. A `since=0` pull carries no
// tombstones (backend/sync.py), so a row deleted server-side before the bootstrap used to
// survive forever in the replica ("zombie"): 5 drives untagged on the phone still rendered
// tagged on the website. applyDelta({...}, { bootstrap: true }) now treats the payload as
// authoritative and purges replica rows it doesn't mention — while preserving every existing
// guard (phone-owned drives, insert-only caches, offline temp tags).
//
// Run: `node tests/bootstrap-purge.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { localId } from '../src/lib/localseg.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

// keyPath per store, so the reset helper can delete by primary key.
const KEYPATH = {
  trip_purpose: 'start_ts', hidden_trips: 'start_ts', route_excluded: 'start_ts',
  trip_extra: 'start_ts', trip_splits: 'at_ts', place_meta: 'place_id', mileage_tags: 'id',
  markers: 'id', detail_trips: 'id', trip_merges: 'pk', suggest_dismissed: 'pk',
  places: 'id', geo_cache: 'pk', junction_cache: 'pk', fixes: 'ts',
}
async function reset() {
  for (const [store, kp] of Object.entries(KEYPATH)) {
    for (const r of await idb.getAll(store)) await idb.del(store, r[kp])
  }
}
const boot = (tables) => idb.applyDelta(tables, { bootstrap: true })
const fixesFor = (a, b, step = 100) => {
  const out = []
  for (let ts = a; ts <= b; ts += step) out.push({ ts, lat: 42, lon: -72, speed_mph: 50 })
  return out
}

console.log('bootstrap-purge: a since=0 pull reconciles deletes it can’t send as tombstones')

await t('THE bug — a bootstrap with an empty payload purges the zombie rows', async () => {
  await reset()
  for (let i = 0; i < 5; i++) await idb.put('trip_purpose', { start_ts: 1000 + i, tag_id: 3, updated_ts: 1 })
  assert.equal((await idb.getAll('trip_purpose')).length, 5)

  await boot({ trip_purpose: [] })   // server has no tags — the untag reached it, no tombstones sent

  assert.deepEqual(await idb.getAll('trip_purpose'), [], 'the resurrected tags are swept')
})

await t('an ordinary (non-bootstrap) delta with an empty table leaves rows untouched', async () => {
  await reset()
  await idb.put('trip_purpose', { start_ts: 1000, tag_id: 3, updated_ts: 1 })
  await idb.applyDelta({ trip_purpose: [] })   // no bootstrap flag: today's semantics
  assert.equal((await idb.getAll('trip_purpose')).length, 1, 'only a bootstrap may purge')
})

await t('a partial payload purges absent keys and upserts present ones', async () => {
  await reset()
  await idb.put('trip_purpose', { start_ts: 1000, tag_id: 3, updated_ts: 1 })  // will be purged
  await idb.put('trip_purpose', { start_ts: 2000, tag_id: 3, updated_ts: 1 })  // will be updated

  await boot({ trip_purpose: [{ start_ts: 2000, tag_id: 7, updated_ts: 9 }, { start_ts: 3000, tag_id: 1, updated_ts: 9 }] })

  const rows = (await idb.getAll('trip_purpose')).sort((a, b) => a.start_ts - b.start_ts)
  assert.deepEqual(rows.map((r) => r.start_ts), [2000, 3000], '1000 purged, 3000 inserted')
  assert.equal(rows.find((r) => r.start_ts === 2000).tag_id, 7, 'present row was upserted')
})

await t('a table the payload never mentions is left entirely alone', async () => {
  await reset()
  await idb.put('hidden_trips', { start_ts: 1000, created_ts: 1 })
  await boot({ trip_purpose: [] })   // hidden_trips absent from the payload
  assert.equal((await idb.getAll('hidden_trips')).length, 1, 'absent key ≠ empty array — skipped')
})

await t('detail_trips: phone-owned + fix-covered survive; an unrelated server row is purged', async () => {
  await reset()
  await idb.replaceLocalDetailTrips([{ id: localId(1000), start_ts: 1000, end_ts: 2000, _local: true }])
  await idb.put('detail_trips', { id: 42, start_ts: 1000, end_ts: 2000 })   // exact-start cache row
  await idb.put('detail_trips', { id: 55, start_ts: 5000, end_ts: 6000 })   // fix-covered drive
  await idb.putMany('fixes', fixesFor(5000, 6000))
  await idb.put('detail_trips', { id: 77, start_ts: 9000, end_ts: 9500 })   // unrelated server-only row

  await boot({ detail_trips: [] })

  const ids = (await idb.getAll('detail_trips')).map((r) => r.id).sort()
  assert.deepEqual(ids, [42, 55, localId(1000)].sort(), 'L-row + exact-start + fix-covered survive; 77 purged')
})

await t('a composite-PK store purges by its joined pk', async () => {
  await reset()
  await idb.put('trip_merges', { pk: '100|200', left_ts: 100, right_ts: 200 })
  await idb.put('trip_merges', { pk: '300|400', left_ts: 300, right_ts: 400 })

  await boot({ trip_merges: [{ left_ts: 100, right_ts: 200 }] })   // only the first is still live

  const pks = (await idb.getAll('trip_merges')).map((r) => r.pk)
  assert.deepEqual(pks, ['100|200'], 'the absent composite key is purged, the joined pk matched')
})

await t('insert-only caches are never purged, even present-and-empty in the payload', async () => {
  await reset()
  await idb.put('places', { id: 1, name: 'Home' })
  await idb.put('geo_cache', { pk: '42.0|-72.0', lat_r: 42.0, lon_r: -72.0 })
  await idb.put('junction_cache', { pk: '42.0|-72.0', lat_r: 42.0, lon_r: -72.0 })

  await boot({ places: [], geo_cache: [], junction_cache: [] })

  assert.equal((await idb.getAll('places')).length, 1, 'places survive — the phone still uses them offline')
  assert.equal((await idb.getAll('geo_cache')).length, 1, 'geo_cache survives')
  assert.equal((await idb.getAll('junction_cache')).length, 1, 'junction_cache survives')
})

await t('an offline temp tag (negative id) survives a bootstrap; a real absent tag is purged', async () => {
  await reset()
  await idb.put('mileage_tags', { id: 5, name: 'Business', _temp: undefined })   // real, will be purged
  await idb.put('mileage_tags', { id: -1, name: 'New offline tag', _temp: 1 })   // temp, must survive

  await boot({ mileage_tags: [] })   // server doesn't know either yet

  const ids = (await idb.getAll('mileage_tags')).map((r) => r.id)
  assert.deepEqual(ids, [-1], 'the temp tag is GC’d by its own replay, not by the bootstrap; the real one is swept')
})
