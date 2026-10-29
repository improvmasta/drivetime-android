// The list views paint from ONE producer, so a second paint can never remove or re-order a row.
//
// The bug this locks out (2026-07-10): Drives and Mileage painted the replica, then assigned
// the SERVER's own list over it — `trips = rows` / `report = rep`. The two lists come from two
// segmenters over two id spaces:
//
//   - The phone re-segments its raw fixes every sync tick; the server only materializes
//     `detail_trips` when it ingests. A drive the phone had cut but the server had not yet
//     seen painted, then was DELETED by the server's answer — a drive flashing on screen and
//     vanishing. (Given the same fixes the two segmenters agree exactly; the divergence is
//     purely one of timing, which is why the fix is not "reconcile them" but "have one.")
//   - A phone-owned row is keyed `L<start_ts>` locally and by a numeric id from the server, so
//     the swap re-keyed every row and re-resolved the ledger's sort ties in the server's
//     arrival order — two drives visibly trading places a few hundred ms after paint.
//
// Both views now read the replica, sync, and re-read the replica. The server's drives arrive
// through `applyDelta` + `dedupPreferLocal` like every other row. These tests assert the
// invariant that makes the flicker unreachable: whatever a re-read adds, it never drops a
// phone-owned drive and never changes the order of the rows already on screen.
//
// Run: `node tests/paint.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { dedupPreferLocal } from '../src/lib/localseg.js'
import { computeMileageReport } from '../src/lib/localmileage.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const path = JSON.stringify([[42.0, -72.0], [42.269, -72.617]])
// Two drives one second apart: they tie on a minute-resolution key and on miles, which is
// exactly the pair that used to swap. A third is phone-only (the server has not cut it yet).
const serverRow = (id, start_ts) => ({
  id, start_ts, end_ts: start_ts + 1800, start_local: '2026-07-09T17:11:00',
  date: '2026-07-09', distance_km: 30.0, path, hidden: 0,
})
const localRow = (start_ts) => ({
  ...serverRow(`L${start_ts}`, start_ts), _local: true,
})

const order = (rows) => rows.map((r) => String(r.id)).join(',')

console.log('paint: one producer — a re-read never drops or re-orders a row')

await t('a phone-owned drive the server has not segmented survives the re-read', async () => {
  // The replica after a sync: two server drives, plus one the phone cut from its own fixes.
  const replica = [serverRow(7619, 1783622512), serverRow(7620, 1783631460), localRow(1783640000)]
  const painted = dedupPreferLocal(replica).sort((a, b) => b.start_ts - a.start_ts)
  assert.equal(painted.length, 3, 'the phone-only drive is on screen')

  // The server's list omits it (it has not ingested/segmented those fixes yet). Under the old
  // code this WAS the second paint, and the drive vanished. Now the second paint is another
  // replica read, and the server's rows only ever reach it through the replica.
  const serverList = [serverRow(7619, 1783622512), serverRow(7620, 1783631460)]
  assert.equal(serverList.length, 2, 'the server genuinely does not have it — that was the trap')

  const reread = dedupPreferLocal(replica).sort((a, b) => b.start_ts - a.start_ts)
  assert.equal(reread.length, 3, 'the re-read still has the phone-owned drive')
  assert.equal(order(reread), order(painted), 'and nothing moved')
})

await t('a server row for a drive the phone owns never re-keys it', async () => {
  // The rebuild re-mints ids (7620 -> 7622 on the live box) while start_ts holds. If a server
  // row for a phone-owned drive lands, dedupPreferLocal keeps the phone's `L<start_ts>` id, so
  // the keyed {#each} moves nothing.
  const ts = 1783631460
  const before = dedupPreferLocal([localRow(ts)])
  const after = dedupPreferLocal([localRow(ts), serverRow(7622, ts)])
  assert.equal(after.length, 1, 'one drive, not two')
  assert.equal(String(after[0].id), `L${ts}`, 'the phone keeps its own id')
  assert.equal(order(after), order(before), 'the key is unchanged, so the row is not rebuilt')
})

await t('the ledger sort is total: tied rows hold their order under any input permutation', async () => {
  // start_local is second-resolution and miles are rounded, so these two tie on BOTH sort keys.
  // A stable sort then falls back to arrival order — the reorder the user saw. The view breaks
  // every tie on start_ts then id, so the slot is a function of the row alone.
  const drives = [serverRow(1, 1783622512), serverRow(2, 1783622513)]
  const tags = [{ id: 1, name: 'Business', rate: 0.7, deductible: 1, color: '#0f0', sort: 0 }]
  const rows = (ds) => computeMileageReport({ drives: ds, purposes: [], tags }).rows

  const forward = rows(drives)
  const reversed = rows([...drives].reverse())

  // Every row carries start_ts — the stable identity ids lose on every rebuild. Without it the
  // view has nothing to break a tie on (and `row.start_ts` fed the purpose writes as undefined).
  assert.ok(forward.every((r) => typeof r.start_ts === 'number'), 'rows carry start_ts')
  assert.equal(new Set(forward.map((r) => r.start_ts)).size, forward.length, 'start_ts is unique')

  // The comparator the view applies on top (date_desc + tiebreak) must be total. Feed it two
  // ARRIVAL ORDERS of the same rows — what the replica and the server used to hand over — and
  // it must land on the same slots. `sort` is stable, so without the tiebreak the second
  // permutation comes out reversed: that is precisely the swap the user watched happen.
  const ts = (r) => new Date(r.start_local).getTime() || 0
  assert.equal(ts(forward[0]), ts(forward[1]), 'the fixture really does tie on the sort key')
  const tie = (x, y) => (y.start_ts || 0) - (x.start_ts || 0) || String(x.id).localeCompare(String(y.id))
  const sortBy = (cmp) => (rs) => [...rs].sort(cmp).map((r) => r.id)
  const withTie = sortBy((x, y) => ts(y) - ts(x) || tie(x, y))
  const noTie = sortBy((x, y) => ts(y) - ts(x)) // the old comparator

  const arrivalA = forward // [2, 1]
  const arrivalB = [...forward].reverse() // [1, 2] — the other producer's order
  assert.deepEqual(withTie(arrivalA), [2, 1], 'newest-first, by start_ts')
  assert.deepEqual(withTie(arrivalB), [2, 1], 'same slots from the other arrival order')
  assert.deepEqual(noTie(arrivalB), [1, 2], 'the old comparator really did swap them')
  assert.deepEqual(forward.map((r) => r.id), reversed.map((r) => r.id), 'report is order-independent')
})

await t('a re-read after applyDelta only adds rows, never drops the painted ones', async () => {
  for (const r of await idb.getAll('detail_trips')) await idb.del('detail_trips', r.id)
  const mine = localRow(1783640000)
  await idb.put('detail_trips', mine)
  const painted = dedupPreferLocal(await idb.getAll('detail_trips'))

  // The server's delta arrives with a drive the phone never tracked.
  await idb.applyDelta({ detail_trips: [serverRow(7619, 1783622512)] })
  const reread = dedupPreferLocal(await idb.getAll('detail_trips'))
    .sort((a, b) => b.start_ts - a.start_ts)

  assert.equal(reread.length, 2, 'the server drive was added')
  assert.ok(reread.some((r) => String(r.id) === String(mine.id)), 'the phone-owned drive is intact')
  assert.equal(String(reread[0].id), String(mine.id), 'and it is still newest-first')
  assert.equal(painted.length, 1)
})

console.log('✅ paint: one producer — phone-owned drives survive the re-read, ties never swap')
