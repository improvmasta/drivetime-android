// The phone owns the drives it tracked — a server sync delta can never delete one.
//
// `detail_trips` is a DERIVED server table, rebuilt by DELETE + re-INSERT under a fresh
// autoincrement id, so /api/sync streams tombstones for it as routine churn. On 2026-07-08
// a server segmentation bug (an incremental rebuild window that cut mid-drive) destroyed a
// real 23 km drive; its tombstone replicated down and erased it from the phone too, even
// though the phone still held every raw fix. These tests lock in the invariant that makes
// that unreachable: only the phone tracks, so only the phone may delete what it tracked.
//
// Run: `node tests/replica.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { dedupPreferLocal, localId } from '../src/lib/localseg.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

// A drive the phone tracked: a server row plus the raw fixes the phone recorded for it.
const DRIVE = { id: 6952, start_ts: 1000, end_ts: 2000, distance_km: 23.0 }
const fixesFor = (a, b, step = 100) => {
  const out = []
  for (let ts = a; ts <= b; ts += step) out.push({ ts, lat: 42, lon: -72, speed_mph: 50 })
  return out
}
const tomb = (id) => ({ _deleted: true, _pk: { id } })
const drives = () => idb.getAll('detail_trips')

async function reset() {
  for (const s of ['detail_trips', 'fixes']) {
    const rows = await idb.getAll(s)
    for (const r of rows) await idb.del(s, r.id ?? r.ts)
  }
}

console.log('replica: the server cannot delete a phone-tracked drive')

await t('a tombstone for a drive the phone has fixes for is IGNORED', async () => {
  await reset()
  await idb.applyDelta({ detail_trips: [DRIVE] })
  await idb.putMany('fixes', fixesFor(DRIVE.start_ts, DRIVE.end_ts))

  await idb.applyDelta({ detail_trips: [tomb(DRIVE.id)] })   // the 2026-07-08 event

  const rows = await drives()
  assert.equal(rows.length, 1, 'the drive survives a server delete')
  assert.equal(rows[0].start_ts, DRIVE.start_ts)
})

await t('a tombstone for a drive the phone has NO fixes for is applied', async () => {
  await reset()
  await idb.applyDelta({ detail_trips: [DRIVE] })            // server-only history
  await idb.applyDelta({ detail_trips: [tomb(DRIVE.id)] })
  assert.deepEqual(await drives(), [], 'server-owned rows stay deletable')
})

await t('fixes must actually COVER the drive, not merely exist', async () => {
  await reset()
  await idb.applyDelta({ detail_trips: [DRIVE] })
  await idb.putMany('fixes', fixesFor(50_000, 51_000))       // some other day
  await idb.applyDelta({ detail_trips: [tomb(DRIVE.id)] })
  assert.deepEqual(await drives(), [], 'unrelated fixes do not protect the drive')
})

await t('rebuild churn supersedes rather than accumulating stale rows', async () => {
  await reset()
  await idb.applyDelta({ detail_trips: [DRIVE] })
  await idb.putMany('fixes', fixesFor(DRIVE.start_ts, DRIVE.end_ts))

  // 200 rebuild passes: each deletes the drive and re-inserts it under a fresh id. Every
  // tombstone is ignored (phone-owned), so only `supersede` keeps the store from growing.
  let id = DRIVE.id
  for (let i = 0; i < 200; i++) {
    const next = { ...DRIVE, id: ++id }
    await idb.applyDelta({ detail_trips: [tomb(id - 1), next] })
  }

  const rows = await drives()
  assert.equal(rows.length, 1, `churn left ${rows.length} rows; expected exactly 1`)
  assert.equal(rows[0].id, id, 'the newest server row wins')
  assert.equal(dedupPreferLocal(rows).length, 1, 'one drive in the list')
})

await t('supersede never clobbers the phone-segmented local row', async () => {
  await reset()
  const local = { id: localId(DRIVE.start_ts), start_ts: DRIVE.start_ts, end_ts: DRIVE.end_ts, _local: true }
  await idb.replaceLocalDetailTrips([local])
  await idb.applyDelta({ detail_trips: [DRIVE] })            // server row, same start_ts

  const rows = await drives()
  assert.equal(rows.length, 2, 'local + server rows coexist in the store')
  assert.ok(rows.some((r) => r._local), 'the local row survived supersede')
  const [only] = dedupPreferLocal(rows)
  assert.ok(only._local, 'read-time dedup still prefers the phone’s own row')
})

// ---- drifted duplicates: the same drive under two different start_ts --------------------
//
// The phone and the server segment different fix streams, so one dropped fix near a drive's
// start moves the leading trim and the two producers disagree about `start_ts` by a sample.
// `supersede` and `hasLocalDrive` both key on exact equality, so neither fires — and the raw-fix
// fallback below actively PROTECTS the duplicate, because the phone of course holds fixes across
// that interval: they are the same drive's fixes. A drive rendered twice, forever. The rules
// below turn on interval overlap instead, and must fire ONLY on drift: a server row at a phone
// row's exact start_ts is the enrichment cache and has to stay (see the test above).

const localRow = (start_ts, end_ts) => ({ id: localId(start_ts), start_ts, end_ts, _local: true })

await t('localRowSpanning finds the phone row a drifted server row duplicates', async () => {
  await reset()
  await idb.replaceLocalDetailTrips([localRow(1000, 2000)])

  assert.equal(await idb.localRowSpanning(1000, 2000), true, 'exact interval')
  assert.equal(await idb.localRowSpanning(1004, 2000), true, 'a 4s drift is the same drive')
  assert.equal(await idb.localRowSpanning(1900, 3000), false, 'a grazing neighbour is its own drive')
  assert.equal(await idb.localRowSpanning(50_000, 51_000), false, 'an unrelated interval')
})

await t('a drifted server insert is dropped rather than doubling the drive', async () => {
  await reset()
  await idb.replaceLocalDetailTrips([localRow(1000, 2000)])
  await idb.applyDelta({ detail_trips: [{ id: 42, start_ts: 1004, end_ts: 2000 }] })

  const rows = await drives()
  assert.equal(rows.length, 1, 'the drifted server row never landed')
  assert.ok(rows[0]._local, 'only the phone’s own row remains')
})

await t('an EXACT-start server insert still coexists (it is the enrichment cache)', async () => {
  await reset()
  await idb.replaceLocalDetailTrips([localRow(1000, 2000)])
  await idb.applyDelta({ detail_trips: [{ id: 42, start_ts: 1000, end_ts: 2000 }] })

  assert.equal((await drives()).length, 2, 'the guard must not swallow agreeing server rows')
})

await t('a tombstone for a drifted duplicate is APPLIED, fixes notwithstanding', async () => {
  await reset()
  // The pair as it exists on a real phone: the local row, the server's drifted copy, and the
  // raw fixes — which span BOTH, since it is one drive. Pre-fix, those fixes protected the
  // duplicate from its own tombstone and nothing server-side could ever reconcile it.
  await idb.replaceLocalDetailTrips([localRow(1000, 2000)])
  await idb.putMany('fixes', fixesFor(1000, 2000))
  // Seeded directly: applyDelta's guard would now refuse this row, but a replica that synced
  // before the guard shipped already has it.
  await idb.put('detail_trips', { id: 42, start_ts: 1004, end_ts: 2000 })

  await idb.applyDelta({ detail_trips: [tomb(42)] })

  const rows = await drives()
  assert.equal(rows.length, 1, 'the duplicate is gone')
  assert.ok(rows[0]._local, 'the phone’s own row is what survived')
})

await t('a tombstone for the phone’s own drive is STILL ignored', async () => {
  await reset()
  await idb.replaceLocalDetailTrips([localRow(1000, 2000)])
  await idb.putMany('fixes', fixesFor(1000, 2000))
  await idb.applyDelta({ detail_trips: [DRIVE] })     // exact start_ts: the cache row
  await idb.applyDelta({ detail_trips: [tomb(DRIVE.id)] })

  const rows = await drives()
  assert.equal(rows.length, 2, 'the cache row is phone-owned by exact start_ts and survives')
})

await t('a user delete still removes the drive (fixes are purged first)', async () => {
  await reset()
  await idb.applyDelta({ detail_trips: [DRIVE] })
  await idb.putMany('fixes', fixesFor(DRIVE.start_ts, DRIVE.end_ts))

  // sync.js's `delete` op purges the drive's fixes, then the row/tombstone lands.
  await idb.delRange('fixes', DRIVE.start_ts, DRIVE.end_ts)
  await idb.applyDelta({ detail_trips: [tomb(DRIVE.id)] })

  assert.deepEqual(await drives(), [], 'the user can still delete a drive')
})
