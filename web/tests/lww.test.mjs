// Edit-time last-write-wins plumbing (frontend half). A tag/exclude edit carries its own edit
// time so the SERVER can apply later-edit-wins (an offline edit queued at 10:00 must not clobber
// a newer 11:00 edit on reconnect). This drives the REAL sync.js and pins the three carriers:
//   - enqueueWrite stamps `editedTs` (ms) on a purpose/mileageExclude payload;
//   - the optimistic replica row's `updated_ts` is that time in SECONDS (matches what the server
//     stores + echoes back on down-sync);
//   - the replay forwards `editedTs` to api.setPurpose / api.setMileageExcluded.
//
// Run: `node tests/lww.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { register } from 'node:module'

const calls = []
let response = null
const rec = (name) => (...args) => {
  calls.push({ name, args })
  return response ? Promise.resolve(response) : Promise.reject(new Error('offline'))
}
globalThis.__api = Object.fromEntries(['setPurpose', 'setMileageExcluded'].map((n) => [n, rec(n)]))
globalThis.__get = () => Promise.reject(new Error('offline'))
globalThis.navigator = { onLine: true }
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
      source:'export const api = globalThis.__api; export const get = globalThis.__get; export const hasServer = () => true; export const syncPullEnabled = () => hasServer();' };
    return next(url, ctx);
  }`),
  import.meta.url,
)

const idb = await import('../src/lib/idb.js')
const sync = await import('../src/lib/sync.js')

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})
const g = (store) => idb.getAll(store)

console.log('lww: the edit time rides the outbox, the replica, and the replay')

await t('a queued purpose edit stamps editedTs and the optimistic row matches it in seconds', async () => {
  for (const r of await g('outbox')) await idb.del('outbox', r.id)
  for (const r of await g('trip_purpose')) await idb.del('trip_purpose', r.start_ts)
  const before = Date.now()
  await sync.enqueueWrite('purpose', { ids: [], startTss: [100], tagId: 5, note: '' })
  const after = Date.now()

  const [item] = await g('outbox')
  assert.ok(item.payload.editedTs >= before && item.payload.editedTs <= after,
    'enqueueWrite stamped a plausible editedTs (ms)')
  const row = (await g('trip_purpose')).find((p) => p.start_ts === 100)
  assert.equal(row.updated_ts, Math.floor(item.payload.editedTs / 1000),
    'the optimistic row carries the edit time in SECONDS — matches the server echo')
})

await t('the replay forwards editedTs to setPurpose', async () => {
  response = { ok: true, status: 200 }
  calls.length = 0
  await sync.flushOutbox()
  const c = calls.find((c) => c.name === 'setPurpose')
  assert.ok(c, 'setPurpose was replayed')
  // signature: setPurpose(ids, tagId, note, startTss, editedTs)
  assert.equal(typeof c.args[4], 'number', 'editedTs (arg 5) is forwarded to the server')
})

await t('a mileageExclude edit stamps + forwards editedTs the same way', async () => {
  for (const r of await g('outbox')) await idb.del('outbox', r.id)
  for (const r of await g('trip_purpose')) await idb.del('trip_purpose', r.start_ts)
  response = null
  await sync.enqueueWrite('mileageExclude', { ids: [], startTss: [200], excluded: true })
  const [item] = await g('outbox')
  assert.equal(typeof item.payload.editedTs, 'number', 'editedTs stamped on the exclude payload')
  const row = (await g('trip_purpose')).find((p) => p.start_ts === 200)
  assert.equal(row.updated_ts, Math.floor(item.payload.editedTs / 1000), 'optimistic exclude row in seconds')

  response = { ok: true, status: 200 }
  calls.length = 0
  await sync.flushOutbox()
  const c = calls.find((c) => c.name === 'setMileageExcluded')
  // signature: setMileageExcluded(ids, excluded, startTss, editedTs)
  assert.equal(typeof c.args[3], 'number', 'editedTs (arg 4) forwarded to setMileageExcluded')
})
