// Full-data backup round-trip (BACKUP.md): collectSnapshot captures every store, and
// importSnapshot is a true full-replace — rows the backup doesn't hold do not survive it,
// and the sync cursor is zeroed so the next pull re-bootstraps against a server instead
// of trusting a cursor from another lifetime.
//
// Run: `node tests/backup.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { collectSnapshot, importSnapshot, chunkEnd, DATA_KIND } from '../src/lib/backup.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

await t('snapshot captures every store and survives a JSON round-trip', async () => {
  await idb.put('detail_trips', { id: 42, start_ts: 1000, end_ts: 2000, distance_km: 5 })
  await idb.put('detail_trips', { id: 'L3000', start_ts: 3000, end_ts: 4000, _local: true })
  await idb.putMany('fixes', [{ ts: 1000, lat: 42, lon: -72 }, { ts: 1003, lat: 42.1, lon: -72 }])
  await idb.put('markers', { id: 'u-1', ts: 1500, lat: 42, lon: -72 })
  await idb.put('trip_purpose', { start_ts: 1000, tag_id: 2, excluded: 0 })
  await idb.put('trip_merges', { left_ts: 1000, right_ts: 3000, pk: '1000|3000' })
  await idb.add('outbox', { kind: 'purpose', payload: { start_ts: 1000 } })
  await idb.setMeta('cursor', 777)
  await idb.setMeta('nativeFixTs', 1003)

  const snap = JSON.parse(JSON.stringify(await collectSnapshot()))
  assert.equal(snap.kind, DATA_KIND)
  const names = await idb.storeNames()
  for (const n of names) assert.ok(Array.isArray(snap.stores[n]), `store ${n} missing`)
  assert.equal(snap.stores.detail_trips.length, 2)
  assert.equal(snap.stores.fixes.length, 2)
  assert.equal(snap.stores.outbox.length, 1)
  // composite-pk rows keep their synthetic pk so putMany can round-trip them
  assert.equal(snap.stores.trip_merges[0].pk, '1000|3000')

  // mutate: a row the backup doesn't know, plus deletions it must undo
  await idb.put('detail_trips', { id: 999, start_ts: 9000, end_ts: 9500 })
  await idb.del('markers', 'u-1')
  await idb.clear('fixes')
  await idb.setMeta('cursor', 888)

  const rows = await importSnapshot(snap)
  assert.ok(rows >= 8, `expected >=8 rows written, got ${rows}`)
  const trips = await idb.getAll('detail_trips')
  assert.deepEqual(trips.map((r) => r.id).sort(), [42, 'L3000'], 'zombie row survived restore')
  assert.equal((await idb.getAll('markers')).length, 1)
  assert.equal((await idb.getAll('fixes')).length, 2)
  // node has no native bridge → hasServer() is true → cursor must re-bootstrap
  assert.equal(await idb.getMeta('cursor'), 0)
  assert.equal(await idb.getMeta('nativeFixTs'), 1003)
})

await t('importSnapshot rejects a non-backup document', async () => {
  await assert.rejects(() => importSnapshot({ hello: 'world' }), /not a drivetime data backup/)
  await assert.rejects(() => importSnapshot({ kind: 'settings', stores: {} }), /not a drivetime/)
})

await t('chunkEnd never splits a surrogate pair', async () => {
  const s = 'ab' + '\u{1F697}' + 'cd' // char codes: a b d83d de97 c d
  assert.equal(chunkEnd(s, 2), 2)   // boundary after 'b' is safe
  assert.equal(chunkEnd(s, 3), 4)   // boundary inside the pair is pushed past it
  assert.equal(chunkEnd(s, 4), 4)
  assert.equal(chunkEnd(s, 99), s.length)
  const parts = []
  for (let i = 0; i < s.length; ) {
    const end = chunkEnd(s, Math.min(i + 3, s.length))
    parts.push(s.slice(i, end)); i = end
  }
  assert.equal(parts.join(''), s)
  for (const p of parts) assert.ok(!/[\uD800-\uDBFF]$/.test(p), 'chunk ends on a lone high surrogate')
})
