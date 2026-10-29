// Integration test for the C8 offline outbox (STANDALONE.md): drives the REAL lib/sync.js
// engine against a real IndexedDB (fake-indexeddb), mocking only the network api.js. It
// verifies "every edit works offline and reconciles on reconnect":
//   1. while offline, each edit type applies the right optimistic mutation to the replica
//      — INCLUDING the overlay stores (hidden_trips/trip_merges/fixes purge) that
//      rebuildLocal() re-derives local rows from, so edits survive the next tick;
//   2. on reconnect, each queued edit replays to the correct endpoint carrying the
//      drive's stable start_ts (never just the volatile/local id);
//   3. a 401/5xx keeps the op queued (retryable); a definitive 4xx dead-letters it
//      instead of blocking the queue or being silently dropped.
//
// api.js is a static ESM import inside sync.js, so we swap it out with a module loader hook
// (module.register, stable since Node 20.6) rather than a runtime monkey-patch.
//
// Run: `node tests/outbox.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import { register } from 'node:module'

// Recording mock: every api method logs its call. `response` controls the outcome:
// null → reject (a fetch that never reached the server), else resolve with it verbatim.
const calls = []
let response = null
const rec = (name) => (...args) => {
  calls.push({ name, args })
  return response ? Promise.resolve(response) : Promise.reject(new Error('offline'))
}
globalThis.__api = Object.fromEntries(
  ['setPurpose', 'setMileageExcluded', 'hideTrips', 'deleteTrips', 'mergeTrips', 'excludeDrive',
   'labelPlace', 'createTag', 'updateTag', 'deleteTag',
   'unmergeTrip', 'splitTrip', 'unsplitTrip', 'dismissSuggestions'].map((n) => [n, rec(n)]),
)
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
      source:'export const api = globalThis.__api; export const get = globalThis.__get; export const hasServer = () => true; export const syncPullEnabled = () => hasServer();' };
    return next(url, ctx);
  }`),
  import.meta.url,
)

const idb = await import('../src/lib/idb.js')
const sync = await import('../src/lib/sync.js')
const { rebuildLocal, localId } = await import('../src/lib/localseg.js')

const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }
const g = (store) => idb.getAll(store)

// seed the replica: two synced drives (one already tagged) + a tag
await idb.put('detail_trips', { id: 1, start_ts: 100, end_ts: 150, distance_km: 10, hidden: 0, path: '[[40.1,-83.2],[40.3,-83.4]]' })
await idb.put('detail_trips', { id: 2, start_ts: 200, end_ts: 260, distance_km: 20, hidden: 0, path: '[[40.1,-83.2],[40.3,-83.4]]' })
await idb.put('mileage_tags', { id: 5, name: 'Business', rate: 0.7, deductible: 1, color: '#46c463', sort: 0 })
await idb.put('trip_purpose', { start_ts: 200, tag_id: 5, note: 'x', excluded: 0, updated_ts: 1 })

// ...and a PHONE-OWNED drive: a synthetic 8-minute, ~8 km fix run the device segments
// itself (the class of drive whose edits used to evaporate: local id, unknown on the server).
const T0 = 1700000000
const fixes = []
for (let i = 0; i <= 480; i += 2) {
  fixes.push({ ts: T0 + i, lat: 40.0 + i * 0.00015, lon: -83.0, speed_mph: i < 6 || i > 474 ? 0 : 38 })
}
await idb.putMany('fixes', fixes)
await rebuildLocal()
const localRows = (await g('detail_trips')).filter((d) => d._local)
ok(localRows.length === 1, `local drive segmented from the fix buffer (got ${localRows.length})`)
const L = localRows[0] // its id is 'L<start_ts>' — meaningless to the server

// ---- OFFLINE: enqueue one of each edit type ----
response = null
const A = globalThis.__api
await sync.writeOrQueue(() => A.setPurpose([1], 5, ''), 'purpose', { ids: [1], tagId: 5, note: '' })
await sync.writeOrQueue(() => A.hideTrips([1], true), 'hide', { ids: [1], hidden: true })
await sync.writeOrQueue(() => A.excludeDrive([1], true), 'routeExclude', { ids: [1], excluded: true })
await sync.writeOrQueue(() => A.updateTag(5, { rate: 0.9 }), 'tagUpdate', { id: 5, patch: { rate: 0.9 } })
const tmp = sync.tempId()
await sync.writeOrQueue(() => A.createTag({ name: 'Medical' }), 'tagCreate', { body: { name: 'Medical', rate: 0.2 }, tempId: tmp })
await sync.writeOrQueue(() => A.deleteTrips([2]), 'delete', { ids: [2], startTss: [200] })
// the phone-owned drive: hide it, then verify the edit survives a rebuild
await sync.writeOrQueue(() => A.hideTrips([L.id], true), 'hide', { ids: [L.id], hidden: true })

// optimistic replica state (what the UI reads offline)
const dt = await g('detail_trips')
ok(dt.find((d) => d.id === 1)?.hidden === 1, 'hide: drive 1 hidden in replica')
ok(!dt.find((d) => d.id === 2), 'delete: drive 2 removed from replica')
const tp = await g('trip_purpose')
ok(tp.find((p) => p.start_ts === 100)?.tag_id === 5, 'purpose: drive 1 tagged 5 (start_ts resolved from id)')
ok(String(tp.find((p) => p.start_ts === 100)?.updated_ts).length <= 10, 'purpose: updated_ts stamped in SECONDS (server clock), not ms')
ok(!tp.find((p) => p.start_ts === 200), 'delete: drive 2 purpose removed')
ok((await g('route_excluded')).find((r) => r.start_ts === 100), 'routeExclude: start_ts 100 excluded')
const tags = await g('mileage_tags')
ok(tags.find((t) => t.id === 5)?.rate === 0.9, 'tagUpdate: rate patched to 0.9')
ok(tags.find((t) => t.id === tmp)?.name === 'Medical', 'tagCreate: temp tag added')
// overlay stores — the invariant that makes edits stick across rebuildLocal
ok((await g('hidden_trips')).some((h) => h.start_ts === 100), 'hide wrote the hidden_trips OVERLAY (not just the row flag)')
ok((await g('hidden_trips')).some((h) => h.start_ts === L.start_ts), 'hide of the phone-owned drive wrote its overlay too')
ok((await g('outbox')).length === 7, 'outbox holds 7 queued edits')

// the next sync tick re-segments the whole buffer — the hide must survive it
await rebuildLocal()
const afterRebuild = (await g('detail_trips')).find((d) => d.id === localId(L.start_ts))
ok(afterRebuild?.hidden === 1, 'phone-owned hide SURVIVES rebuildLocal (used to revert within 60s)')

// offline delete of the phone-owned drive: purges its fixes so rebuild can't resurrect it
await sync.writeOrQueue(() => A.deleteTrips([L.id]), 'delete', { ids: [L.id] })
await rebuildLocal()
ok(!(await g('detail_trips')).some((d) => d.id === localId(L.start_ts)),
  'phone-owned delete purges the fix range — the drive does NOT resurrect on rebuild')

// ---- RECONNECT: flush replays to the right endpoints, right args ----
response = { ok: true, status: 200 }
calls.length = 0
await sync.flushOutbox()
const n = (name) => calls.filter((c) => c.name === name).length
for (const [name, want] of [['setPurpose', 1], ['hideTrips', 2], ['excludeDrive', 1],
                            ['updateTag', 1], ['createTag', 1], ['deleteTrips', 2]])
  ok(n(name) === want, `replay: expected ${name} ×${want}, got ${n(name)}`)
const hp = calls.find((c) => c.name === 'hideTrips')
ok(hp && hp.args[0][0] === 1 && hp.args[1] === true, 'hideTrips replayed with ([1], true)')
ok(hp && Array.isArray(hp.args[2]) && hp.args[2][0] === 100, 'hideTrips replay carries startTss [100]')
const lhp = calls.filter((c) => c.name === 'hideTrips')[1]
ok(lhp && lhp.args[2]?.[0] === L.start_ts,
  `local-drive hide replays with startTss [${L.start_ts}] — the id 'L…' alone is useless server-side`)
const ldl = calls.filter((c) => c.name === 'deleteTrips')[1]
ok(ldl && ldl.args[1]?.[0] === L.start_ts, 'local-drive delete replays with its startTss')
ok((await g('outbox')).length === 0, 'outbox drained after flush')
ok(!(await g('mileage_tags')).find((t) => t.id === tmp), 'tagCreate temp tag GC\'d after replay')

// ---- retryable vs definitive failures ----
response = null
await sync.writeOrQueue(() => A.hideTrips([1], false), 'hide', { ids: [1], hidden: false })
response = { ok: false, status: 401 }
await sync.flushOutbox()
ok((await g('outbox')).length === 1, '401 keeps the op queued (expired/rotated credential is retryable)')
response = { ok: false, status: 503 }
await sync.flushOutbox()
ok((await g('outbox')).length === 1, '5xx keeps the op queued')
response = { ok: false, status: 400 }
await sync.flushOutbox()
ok((await g('outbox')).length === 0, 'definitive 400 clears the op from the outbox')
ok((await g('outbox_dead')).length === 1, '…into outbox_dead for inspection (not silently dropped)')

// ---- an ONLINE delete must still purge the replica ----
// writeOrQueue only runs applyOptimistic on its OFFLINE branch, so for years the local
// purge below ran only when there was no server. On a phone WITH a server the raw fixes
// survived the delete and the next rebuildLocal re-segmented the drive back into existence.
// deleteDrives() therefore purges up front, on both paths.
const { deleteDrives } = await import('../src/lib/driveActions.js')
response = { ok: true }
const D0 = 1700100000
await idb.putMany('fixes', Array.from({ length: 200 }, (_, i) => (
  { ts: D0 + i * 2, lat: 41.0 + i * 0.00015, lon: -84.0, speed_mph: i < 3 || i > 196 ? 0 : 40 })))
await rebuildLocal()
const online = (await g('detail_trips')).find((d) => d._local && d.start_ts >= D0)
ok(online != null, 'a second phone-owned drive segmented, for the online-delete case')
// one marker inside its window, one safely outside it
await idb.put('markers', { id: 'in', ts: online.start_ts + 30, lat: 41, lon: -84, origin: 'live' })
await idb.put('markers', { id: 'out', ts: D0 - 5000, lat: 30, lon: -90, origin: 'live' })

const before = (await g('outbox')).length
await deleteDrives([online.id], { startTss: [online.start_ts] })

ok((await g('outbox')).length === before, 'an online delete queues nothing (it reached the server)')
ok(calls.some((c) => c.name === 'deleteTrips' && c.args[0][0] === online.id), 'deleteTrips hit the server')
ok((await idb.countRange('fixes', online.start_ts, online.end_ts)) === 0,
  'the drive\'s raw fixes are purged ONLINE too — else rebuildLocal resurrects the drive')
const left = (await g('markers')).map((m) => m.id)
ok(!left.includes('in'), 'the markers the drive spanned go with it (no silent re-attach to a later drive)')
ok(left.includes('out'), 'a marker outside the drive\'s window is untouched')
await rebuildLocal()
ok(!(await g('detail_trips')).some((d) => d.start_ts >= D0), 'and the drive stays deleted across a rebuild')

// ---- the re-cut edits (unmerge / split / unsplit / dismiss) survive offline ----
// They don't set a flag — they move a boundary, and the phone's own segmenter re-derives drives
// from it. So each applies its overlay row to the replica offline, and replays by the BOUNDARY
// timestamps (never a drive id): a merge's right leg start, a split ts, a leg's span.
response = null
for (const s of ['trip_merges', 'trip_splits', 'suggest_dismissed'])
  for (const r of await g(s)) await idb.del(s, r.pk ?? r.at_ts)

await sync.enqueueWrite('unmerge', { rightTss: [200] })
ok(!(await g('trip_merges')).length, 'unmerge with no such merge is a harmless no-op optimistically')
await idb.put('trip_merges', { left_ts: 150, right_ts: 200, created_ts: 1, pk: '150|200' })
await sync.enqueueWrite('unmerge', { rightTss: [200] })
ok(!(await g('trip_merges')).some((m) => m.right_ts === 200), 'unmerge dropped the trip_merges overlay')

await sync.enqueueWrite('split', { atTs: 12345 })
ok((await g('trip_splits')).some((s) => s.at_ts === 12345), 'split wrote the trip_splits overlay')

await sync.enqueueWrite('unsplit', { startTs: 12000, endTs: 12300 })
ok(!(await g('trip_splits')).some((s) => s.at_ts === 12345),
  'unsplit cleared the split ts sitting just past the leg end')

await sync.enqueueWrite('dismissSuggest', { pairs: [{ left_ts: 500, right_ts: 600 }] })
ok((await g('suggest_dismissed')).some((d) => d.left_ts === 500 && d.right_ts === 600),
  'dismissSuggest wrote the suggest_dismissed overlay')

response = { ok: true, status: 200 }
calls.length = 0
await sync.flushOutbox()
const um = calls.find((c) => c.name === 'unmergeTrip')
ok(um && um.args[0][0] === 200, 'unmerge replays by right_ts, not a drive id')
const sp = calls.find((c) => c.name === 'splitTrip')
ok(sp && sp.args[0] === 12345, 'split replays by at_ts')
const us = calls.find((c) => c.name === 'unsplitTrip')
ok(us && us.args[0] === 12000 && us.args[1] === 12300, 'unsplit replays by the leg span')
ok(calls.some((c) => c.name === 'dismissSuggestions'), 'dismiss replays to its endpoint')
ok((await g('outbox')).length === 0, 'the re-cut outbox drains')

if (fails.length) {
  console.error('❌ outbox integration failures:')
  for (const f of fails) console.error('   ' + f)
  process.exit(1)
}
console.log('✅ outbox: optimistic edits hit the overlay stores (survive rebuildLocal), replay by start_ts, 401/5xx retained + 4xx dead-lettered, online delete purges fixes+markers')
