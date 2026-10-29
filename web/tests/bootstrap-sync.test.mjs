// The bootstrap gate in the sync tick (_syncTick), under the server-demotion rule (LOCAL_FIRST.md):
// nothing deletes local data except the user, or an explicit Restore. A bootstrap pull
// carries no tombstones, so reconciling deletes means purging replica rows the payload
// doesn't mention — and that purge now runs ONLY when the user explicitly asked to
// "Restore from server" (sync.requestServerRestore). This drives the REAL sync.js against
// a real (fake) IndexedDB, mocking only api.js's `get` to return a canned /api/sync delta,
// and pins:
//   - a bootstrap response WITHOUT a requested restore → upserts apply, but the purge is
//     skipped (a lost cursor / server restore may only ADD) and the cursor still commits;
//   - an explicit Restore with an empty outbox → purge runs, cursor commits, latch clears;
//   - an explicit Restore with one op still queued (its replay failing) → purge SKIPPED,
//     cursor NOT advanced, latch retained — the restore lands once the outbox drains.
//
// Run: `node tests/bootstrap-sync.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { register } from 'node:module'

// `get('/api/sync?...')` returns whatever `deltaResponse` holds; setPurpose rejects so a queued
// replay stays queued (keeps the outbox non-empty through a tick). Everything else no-ops OK.
let deltaResponse = null
const reject = () => Promise.reject(new Error('offline'))
globalThis.__api = new Proxy({ setPurpose: reject }, {
  get: (target, prop) => target[prop] || (() => Promise.resolve({ ok: true, status: 200, data: {} })),
})
globalThis.__get = (url) => (String(url).startsWith('/api/sync')
  ? Promise.resolve(deltaResponse) : reject())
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
async function reset() {
  for (const s of ['trip_purpose', 'outbox', 'outbox_dead', 'detail_trips', 'fixes'])
    for (const r of await g(s)) await idb.del(s, r.start_ts ?? r.id ?? r.ts)
  await idb.setMeta('cursor', 0)
  await idb.setMeta('server_restore', 0)
}
const zombie = () => idb.put('trip_purpose', { start_ts: 1000, tag_id: 3, excluded: 0, updated_ts: 1 })

console.log('bootstrap-sync: only an explicit Restore may purge, and never over a pending outbox')

await t('bootstrap response, NO restore requested → purge skipped, cursor commits', async () => {
  await reset()
  await zombie()
  await idb.setMeta('cursor', 50)   // non-zero: only the server's bootstrap flag is in play
  deltaResponse = { cursor: 60, bootstrap: true, tables: { trip_purpose: [] } }

  await sync.syncNow()

  assert.ok((await g('trip_purpose')).some((p) => p.start_ts === 1000),
    'no purge without an explicit Restore — a lost cursor / server reset may only ADD')
  assert.equal(await idb.getMeta('cursor', 0), 60, 'cursor advanced')
})

await t('explicit Restore + empty outbox → purge runs, cursor commits, latch clears', async () => {
  await reset()
  await zombie()
  deltaResponse = { cursor: 60, bootstrap: true, tables: { trip_purpose: [] } }

  await sync.requestServerRestore()

  assert.deepEqual(await g('trip_purpose'), [], 'the zombie tag was purged')
  assert.equal(await idb.getMeta('cursor', 0), 60, 'cursor advanced')
  assert.equal(await idb.getMeta('server_restore', 0), 0, 'restore latch cleared')
})

await t('explicit Restore + one op queued → purge SKIPPED, cursor NOT advanced, latch retained', async () => {
  await reset()
  await zombie()
  // A queued purpose edit whose replay fails (setPurpose rejects) — it stays in the outbox
  // through flushOutbox, so at pull time the tick sees a pending op and must not purge.
  await sync.enqueueWrite('purpose', { ids: [], startTss: [2000], tagId: 7, note: '' })
  deltaResponse = { cursor: 60, bootstrap: true, tables: { trip_purpose: [] } }

  await sync.requestServerRestore()

  assert.equal((await g('outbox')).length, 1, 'the failed replay is still queued')
  assert.ok((await g('trip_purpose')).some((p) => p.start_ts === 1000),
    'the purge was skipped — the zombie survives this tick (it lands once the outbox drains)')
  assert.equal(await idb.getMeta('cursor', 0), 0, 'cursor NOT advanced, so the next tick re-bootstraps')
  assert.equal(await idb.getMeta('server_restore', 0), 1, 'restore stays requested')
})
