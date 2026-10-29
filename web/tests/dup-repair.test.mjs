// The one-time repair that evicts duplicate drives already sitting in the replica.
//
// Read-time dedup hides a drifted server duplicate and applyDelta refuses to re-insert one, but
// a phone that synced before those landed still has the row on disk — and any tag, note, hide,
// or exclusion the user set on THAT copy is keyed to a start_ts nothing will ever render again.
// So repairDuplicateDrives rescues the overlays onto the phone's key, then drops the row.
//
// sync.js statically imports api.js, so we swap it with a module loader hook (as outbox.test.mjs
// does) rather than a runtime monkey-patch.
//
// Run: `node tests/dup-repair.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { register } from 'node:module'

globalThis.__api = {}
globalThis.__get = () => Promise.reject(new Error('offline'))
register(
  'data:text/javascript,' +
    encodeURIComponent(`
  export async function resolve(spec, ctx, next){
    const r = await next(spec, ctx);
    if (r.url.endsWith('/lib/api.js')) return { ...r, url:'mock:api', format:'module', shortCircuit:true };
    return r;
  }
  export async function load(url, ctx, next){
    if (url === 'mock:api') return { format:'module', shortCircuit:true,
      source:'export const api = globalThis.__api; export const get = globalThis.__get; export const hasServer = () => false; export const syncPullEnabled = () => hasServer();' };
    return next(url, ctx);
  }`),
  import.meta.url,
)

const idb = await import('../src/lib/idb.js')
const sync = await import('../src/lib/sync.js')
const { localId } = await import('../src/lib/localseg.js')

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const STORES = ['detail_trips', 'trip_purpose', 'hidden_trips', 'route_excluded', 'trip_extra']
async function reset() {
  for (const s of STORES) {
    for (const r of await idb.getAll(s)) await idb.del(s, r.id ?? r.start_ts)
  }
  await idb.setMeta('dup_repair_v1', 0)
}

// The Lake Bray pair: the phone's sealed row at 1000, the server's copy 4s late.
const LOCAL = { id: localId(1000), start_ts: 1000, end_ts: 2000, _local: 1 }
const DUP = { id: 42, start_ts: 1004, end_ts: 2000 }

console.log('dup-repair: evict the duplicate, keep what the user said about it')

await t('the drifted server row is removed and the phone row kept', async () => {
  await reset()
  await idb.put('detail_trips', LOCAL)
  await idb.put('detail_trips', DUP)

  assert.equal(await sync.repairDuplicateDrives(), 1, 'one duplicate removed')
  const rows = await idb.getAll('detail_trips')
  assert.equal(rows.length, 1)
  assert.ok(rows[0]._local, 'the phone’s own row is what survived')
})

await t('overlays set on the duplicate migrate onto the phone’s key', async () => {
  await reset()
  await idb.put('detail_trips', LOCAL)
  await idb.put('detail_trips', DUP)
  // The user tagged, hid, route-excluded and the server enriched — all at the WRONG start_ts.
  await idb.put('trip_purpose', { start_ts: 1004, tag_id: 7, note: 'client site', excluded: 0 })
  await idb.put('hidden_trips', { start_ts: 1004, created_ts: 5 })
  await idb.put('route_excluded', { start_ts: 1004 })
  await idb.put('trip_extra', { start_ts: 1004, roads: '[]' })

  await sync.repairDuplicateDrives()

  const tp = await idb.get('trip_purpose', 1000)
  assert.equal(tp?.tag_id, 7, 'the tag followed the drive')
  assert.equal(tp.note, 'client site', 'and so did the note')
  assert.ok(await idb.get('hidden_trips', 1000), 'the hide followed')
  assert.ok(await idb.get('route_excluded', 1000), 'the route exclusion followed')
  assert.ok(await idb.get('trip_extra', 1000), 'the server enrichment followed')
  for (const s of ['trip_purpose', 'hidden_trips', 'route_excluded', 'trip_extra']) {
    assert.equal(await idb.get(s, 1004), undefined, `${s}: the dangling key is cleared`)
  }
})

await t('an overlay already on the phone’s key wins — the copy never clobbers it', async () => {
  await reset()
  await idb.put('detail_trips', LOCAL)
  await idb.put('detail_trips', DUP)
  await idb.put('trip_purpose', { start_ts: 1000, tag_id: 1, note: 'mine' })
  await idb.put('trip_purpose', { start_ts: 1004, tag_id: 9, note: 'the copy' })

  await sync.repairDuplicateDrives()

  const tp = await idb.get('trip_purpose', 1000)
  assert.equal(tp.tag_id, 1, 'the phone’s own classification stands')
  assert.equal(await idb.get('trip_purpose', 1004), undefined, 'the copy is cleared regardless')
})

await t('an exact-start server row is left alone (it is the enrichment cache)', async () => {
  await reset()
  await idb.put('detail_trips', LOCAL)
  await idb.put('detail_trips', { id: 42, start_ts: 1000, end_ts: 2000 })

  assert.equal(await sync.repairDuplicateDrives(), 0, 'nothing to repair')
  assert.equal((await idb.getAll('detail_trips')).length, 2)
})

await t('a server-only drive the phone never captured is left alone', async () => {
  await reset()
  await idb.put('detail_trips', LOCAL)
  await idb.put('detail_trips', { id: 42, start_ts: 50_000, end_ts: 51_000 })

  assert.equal(await sync.repairDuplicateDrives(), 0, 'server-owned history is untouched')
  assert.equal((await idb.getAll('detail_trips')).length, 2)
})

await t('a neighbouring server drive that grazes a tail survives', async () => {
  await reset()
  await idb.put('detail_trips', LOCAL)                                   // 1000..2000
  await idb.put('detail_trips', { id: 42, start_ts: 1900, end_ts: 3000 }) // 100s of overlap

  assert.equal(await sync.repairDuplicateDrives(), 0, 'a graze is not a duplicate')
  assert.equal((await idb.getAll('detail_trips')).length, 2)
})

await t('it runs once, and is a no-op if forced again', async () => {
  await reset()
  await idb.put('detail_trips', LOCAL)
  await idb.put('detail_trips', DUP)

  assert.equal(await sync.repairDuplicateDrives(), 1)
  assert.equal(await idb.getMeta('dup_repair_v1', 0), 1, 'the gate is set')
  // Gated: a second launch does not rescan the store.
  await idb.put('detail_trips', DUP)
  assert.equal(await sync.repairDuplicateDrives(), 0, 'gated off')
  assert.equal((await idb.getAll('detail_trips')).length, 2, 'and it did not touch the store')

  // Ungated, it is still idempotent: rerunning on a clean replica finds nothing.
  await idb.setMeta('dup_repair_v1', 0)
  assert.equal(await sync.repairDuplicateDrives(), 1, 're-running evicts the reseeded duplicate')
  await idb.setMeta('dup_repair_v1', 0)
  assert.equal(await sync.repairDuplicateDrives(), 0, 'and then finds nothing left to do')
})
