// The phone declares the drives it sealed; the server adopts them.
//
// A drive is declared exactly when it SEALS. Before that its start_ts can still legitimately
// move as late fixes arrive, and a declared boundary the phone then changes is worse than no
// declaration at all. After it, the phone's answer is final and the server has no business
// re-deriving it — that re-derivation, over the strictly smaller fix stream the uploader's
// queue actually delivered, is what minted the duplicate drive in the first place.
//
// This drives the REAL sync.js + localseg.js against a real (fake) IndexedDB, mocking only
// api.js — so it pins the declaration BODY the server contract depends on: an authoritative
// `window`, drives read fresh from the replica (a merged-away drive must be ABSENT, and its
// absence is the instruction to delete it), and no unsealed drive ever included.
//
// Run: `node tests/declare.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import { register } from 'node:module'

const calls = []
let fixCounts = {}
globalThis.__api = {
  declareDrives: (window, drives) => {
    calls.push({ name: 'declareDrives', window, drives })
    return Promise.resolve({ ok: true, status: 200, data: { fix_counts: fixCounts } })
  },
  ingestFixes: (fixes) => {
    calls.push({ name: 'ingestFixes', fixes })
    return Promise.resolve({ ok: true, status: 200, data: {} })
  },
}
globalThis.__get = () => Promise.reject(new Error('offline'))
// sync.js reports connectivity off `navigator.onLine` when the pull fails; the mocked `get`
// above always rejects, so the pull half of every tick takes that path.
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
const { rebuildLocal, localId, DECLARE_QUEUE, WINDOW_DAYS } = await import('../src/lib/localseg.js')

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const DAY = 86400
const T0 = 1700000000

/** One drive: steady 35 mph, segments cleanly. Consecutive drives sit a day apart. */
function drive(startTs, n = 400) {
  const out = []
  let lat = 40
  let lon = -75
  for (let i = 0; i < n; i++) {
    lat += 0.00014
    lon += 0.00009
    out.push({ ts: startTs + i, lat, lon, speed_mph: 35, source: 'phone' })
  }
  return out
}

async function reset() {
  for (const s of ['detail_trips', 'fixes', 'meta']) {
    for (const r of await idb.getAll(s)) await idb.del(s, r.id ?? r.ts ?? r.k)
  }
  calls.length = 0
  fixCounts = {}
}

/** Five daily drives; the last is inside the 3-day window, so the earlier ones seal. */
const dayStart = (d) => T0 + d * DAY + 8 * 3600
const DAYS = 5
async function seedAndSeal() {
  await idb.putMany('fixes', Array.from({ length: DAYS }, (_, d) => drive(dayStart(d))).flat())
  await rebuildLocal({ force: true })
}

console.log('declare: the phone states where its drives begin and end')

await t('sealing a drive enqueues it for declaration; unsealed drives are never queued', async () => {
  await reset()
  await seedAndSeal()

  const floor = await idb.getMeta('fixes_floor', 0)
  const queue = await idb.getMeta(DECLARE_QUEUE, [])
  assert.ok(queue.length, 'the sealed drives queued')
  assert.ok(queue.every((s) => s < floor), 'and only drives below the seal floor did')

  const local = (await idb.getAll('detail_trips')).filter((r) => r._local)
  const unsealed = local.filter((r) => r.start_ts >= floor).map((r) => r.start_ts)
  assert.ok(unsealed.length, 'the fixture must leave a drive inside the window')
  for (const s of unsealed) assert.ok(!queue.includes(s), `unsealed drive ${s} must not be declared`)
})

await t('the declaration carries an authoritative window and the sealed drives in it', async () => {
  await reset()
  await seedAndSeal()
  await sync.syncNow()

  const [decl] = calls.filter((c) => c.name === 'declareDrives')
  assert.ok(decl, 'a declaration was sent')
  const floor = await idb.getMeta('fixes_floor', 0)
  assert.ok(decl.drives.length, 'it names the sealed drives')
  for (const d of decl.drives) {
    assert.ok(d.start_ts < floor, 'every declared drive is sealed')
    assert.ok(d.start_ts >= decl.window.from_ts && d.end_ts <= decl.window.to_ts,
      'and lies inside the declared window')
  }
  const last = decl.drives[decl.drives.length - 1]
  assert.equal(decl.window.from_ts, decl.drives[0].start_ts)
  assert.ok(decl.window.to_ts >= last.end_ts)
})

await t('the payload drops the local id, the _local flag, and the heavy series', async () => {
  await reset()
  await seedAndSeal()
  await sync.syncNow()

  const [decl] = calls.filter((c) => c.name === 'declareDrives')
  for (const d of decl.drives) {
    assert.equal(d.id, undefined, 'the phone-local id means nothing to the server')
    assert.equal(d._local, undefined)
    assert.equal(d.series, undefined, 'the server recomputes the series; do not ship it')
    assert.ok(d.start_ts && d.end_ts && d.distance_km != null, 'but the drive itself is intact')
    assert.ok(typeof d.path === 'string', 'path stays the stringified column the server stores')
  }
})

await t('the queue drains once declared, and does not re-declare', async () => {
  await reset()
  await seedAndSeal()
  await sync.syncNow()
  assert.deepEqual(await idb.getMeta(DECLARE_QUEUE, []), [], 'the queue emptied')

  calls.length = 0
  await sync.syncNow()
  assert.equal(calls.filter((c) => c.name === 'declareDrives').length, 0, 'nothing left to declare')
})

await t('a drive deleted from the replica is ABSENT from its window, which deletes it', async () => {
  await reset()
  await seedAndSeal()
  // Queue the sealed drives, then drop one from the replica (as a merge or a purge would).
  const queue = await idb.getMeta(DECLARE_QUEUE, [])
  const gone = queue[1]
  await idb.del('detail_trips', localId(gone))

  await sync.syncNow()
  const [decl] = calls.filter((c) => c.name === 'declareDrives')
  assert.ok(decl.window.from_ts <= gone && gone <= decl.window.to_ts,
    'the removed drive still lies inside the declared window')
  assert.ok(!decl.drives.some((d) => d.start_ts === gone),
    'and is absent from the drives list — the server deletes it')
})

await t('the backfill declares drives sealed long before any of this existed', async () => {
  await reset()
  await seedAndSeal()
  // Simulate a phone that sealed its drives before the declare mechanism shipped: rows exist,
  // nothing was ever queued.
  await idb.setMeta(DECLARE_QUEUE, [])
  assert.equal(await idb.getMeta('declare_backfill_v1', 0), 0)

  await sync.syncNow()
  const [decl] = calls.filter((c) => c.name === 'declareDrives')
  assert.ok(decl?.drives.length, 'the pre-existing sealed drives were declared')
  assert.equal(await idb.getMeta('declare_backfill_v1', 0), 1, 'and the backfill gate is set')
})

// ---- fix-gap self-healing ----------------------------------------------------------------

await t('a drive the server is missing fixes for is re-uploaded from the phone', async () => {
  await reset()
  await seedAndSeal()
  // The server reports far fewer fixes than the phone holds: the uploader's queue dropped them
  // under its size cap. That is the divergence that made the two segmenters disagree at all.
  const queue = await idb.getMeta(DECLARE_QUEUE, [])
  fixCounts = Object.fromEntries(queue.map((s) => [String(s), 10]))

  // One tick: declare, notice the gaps, and drain the first interval.
  await sync.syncNow()
  const uploads = () => calls.filter((c) => c.name === 'ingestFixes')
  const intervals = () => new Set(uploads().map((c) => c.fixes[0].ts)).size

  assert.ok(uploads().length, 'the missing fixes were re-sent')
  assert.ok(uploads().every((c) => c.fixes.length <= 500), 'in chunks of at most 500')
  assert.equal(intervals(), 1, 'one drive per tick — the re-upload must not stampede')
  assert.equal((await idb.getMeta('fix_gap_queue', [])).length, queue.length - 1,
    'the rest stay queued')

  await sync.syncNow()
  assert.equal(intervals(), 2, 'the next tick heals the next drive')
})

await t('a drive the server already has in full is not re-uploaded', async () => {
  await reset()
  await seedAndSeal()
  const queue = await idb.getMeta(DECLARE_QUEUE, [])
  // The server holds every fix the phone does.
  fixCounts = Object.fromEntries(queue.map((s) => [String(s), 400]))

  await sync.syncNow()
  await sync.syncNow()
  assert.equal(calls.filter((c) => c.name === 'ingestFixes').length, 0,
    'no gap, no upload — /api/ingest is idempotent but not free')
})

await t('WINDOW_DAYS is what decides sealed, and the fixture spans past it', async () => {
  assert.equal(WINDOW_DAYS, 3, 'the fixture assumes a 3-day window')
})
