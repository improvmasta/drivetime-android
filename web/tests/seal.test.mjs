// Sealing: `rebuildLocal` re-segments only a window of the fix buffer, and the drives behind
// it are final.
//
// The buffer grows ~174k fixes/month. Re-segmenting all of it on every sync tick cost ~7s of
// compute and ~1.5GB of heap at one year on an x86 dev box — several times worse in an ARM
// WebView, which would exhaust its heap first. Nothing about an old drive can change, so a
// window bounded by WINDOW_DAYS re-derives only what can still move.
//
// That is only safe because of three things, and this file pins all three:
//
//   1. A window opening exactly on a drive's `start_ts` re-derives that drive, and every drive
//      after it, BYTE-IDENTICALLY to a full segmentation. (`segmentFixes` is causal.) Cut
//      anywhere else and the window's first drive is truncated or dropped outright.
//   2. A sealed `_local` row IS the phone's ownership marker. It outlives the raw fixes it was
//      segmented from, so the server's rebuild tombstones still can't delete a phone-tracked
//      drive once those fixes are trimmed — the thing that blocked trimming (STANDALONE.md
//      thread 1). A user's delete must still get through.
//   3. The two overlays that RE-CUT a drive (merge, split) escape the window. A boundary that
//      changes below the floor drags the floor back over the drive containing it, once.
//
// Run: `node tests/seal.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import {
  rebuildLocal, computeLocalTrips, sealFloor, changedBoundaries, localId, getFloor, WINDOW_DAYS,
} from '../src/lib/localseg.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const DAY = 86400
const T0 = 1700000000 // fixed: Date.now() would make the seal window drift under the fixtures

/** One drive: `n` seconds of steady 35 mph, which segments cleanly (no leading/trailing trim,
 *  well past MIN_TRIP_KM + MIN_TRIP_MIN). Consecutive drives sit a day apart >> GAP_SPLIT_S. */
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

const DAYS = 120
const dayStart = (d) => T0 + d * DAY + 8 * 3600
const ALL = Array.from({ length: DAYS }, (_, d) => drive(dayStart(d))).flat()

const localRows = async () =>
  (await idb.getAll('detail_trips')).filter((r) => r._local).sort((a, b) => a.start_ts - b.start_ts)

console.log('seal: a bounded rebuild window that still derives the same drives')

// ---- 1. the load-bearing invariant -------------------------------------------------------

await t('sealFloor lands on a drive start, never inside a drive, and only moves forward', () => {
  const rows = [{ start_ts: 100 }, { start_ts: 200 }, { start_ts: 300 }]
  const day = (n) => n * DAY
  // nowTs far past all of them: everything is older than the window → keep the newest live.
  assert.equal(sealFloor(rows, { nowTs: day(999), windowDays: 1 }), 300)
  // the window covers the last two → floor is the oldest drive still inside it.
  assert.equal(sealFloor([{ start_ts: day(1) }, { start_ts: day(50) }, { start_ts: day(60) }],
    { nowTs: day(60), windowDays: 30 }), day(50))
  // never below the floor it is handed
  assert.equal(sealFloor(rows, { nowTs: 300, windowDays: 0, floor: 1000 }), 1000)
  // no drives → unchanged
  assert.equal(sealFloor([], { nowTs: 1, floor: 42 }), 42)
  return Promise.resolve()
})

await t(`${DAYS} days rebuilt incrementally == one full segmentation, byte for byte`, async () => {
  const reference = computeLocalTrips(ALL)
  assert.equal(reference.length, DAYS, 'fixture sanity: one drive per day')

  // Replay the phone: each day's fixes land, then a rebuild tick runs.
  let lastWindow = 0
  for (let d = 0; d < DAYS; d++) {
    await idb.putMany('fixes', drive(dayStart(d)))
    lastWindow = await rebuildLocal()
  }

  const got = await localRows()
  assert.equal(got.length, DAYS, 'every drive is present — sealed ones were not swept away')
  assert.deepEqual(
    got.map((r) => JSON.stringify(r)),
    reference.sort((a, b) => a.start_ts - b.start_ts).map((r) => JSON.stringify(r)),
    'a windowed rebuild must produce exactly the rows a full segmentation would',
  )

  // The point of all this: the last tick re-derived a window, not the whole history.
  assert.ok(lastWindow > 0 && lastWindow <= WINDOW_DAYS + 2,
    `last rebuild re-derived ${lastWindow} drives; expected ~${WINDOW_DAYS}, not ${DAYS}`)
  const floor = await getFloor()
  assert.ok(floor > T0, 'the floor advanced off zero')
  const inWindow = await idb.countFrom('fixes', floor)
  const bound = (WINDOW_DAYS + 2) * 400
  assert.ok(inWindow <= bound, `window holds ${inWindow} of ${ALL.length} fixes (bound ${bound})`)
})

await t('a settled buffer still skips the rebuild entirely', async () => {
  assert.equal(await rebuildLocal(), -1, 'unchanged input must skip')
})

await t('trimming below the floor is invisible to the rebuild gate', async () => {
  const floor = await getFloor()
  await idb.delRange('fixes', 0, floor - 1)
  assert.equal(await rebuildLocal(), -1,
    'the fingerprint counts the WINDOW; trimming sealed fixes must not look like a change')
  assert.equal((await localRows()).length, DAYS, 'and no drive was disturbed by the trim')
})

// ---- 2. the sealed row is the ownership marker --------------------------------------------

// A sealed drive, well below the floor, plus the server's row for it.
const SEALED_TS = dayStart(3)
const SERVER_ID = 6952
const tomb = (id) => ({ _deleted: true, _pk: { id } })

await t('the phone still owns a sealed drive after its raw fixes are trimmed', async () => {
  const floor = await getFloor()
  assert.ok(SEALED_TS < floor, 'fixture sanity: the drive is behind the seal floor')

  await idb.applyDelta({ detail_trips: [{ id: SERVER_ID, start_ts: SEALED_TS, end_ts: SEALED_TS + 399 }] })
  // Trim exactly what sealing licenses us to trim: every fix below the floor.
  await idb.delRange('fixes', 0, floor - 1)
  assert.equal(await idb.countRange('fixes', SEALED_TS, SEALED_TS + 399), 0, 'its fixes are gone')

  // The old proof of ownership (raw-fix coverage) is now unavailable. The row must carry it.
  await idb.applyDelta({ detail_trips: [tomb(SERVER_ID)] })

  const rows = await idb.getAll('detail_trips')
  assert.ok(rows.some((r) => r.id === localId(SEALED_TS)), 'the phone’s own row survives')
  assert.ok(rows.some((r) => r.id === SERVER_ID),
    'the tombstone was ignored — a trimmed drive is still phone-owned')
})

await t('a user delete still removes a sealed drive, tombstone and all', async () => {
  const { purgeDrivesLocal } = await import('../src/lib/sync.js')
  await purgeDrivesLocal([SERVER_ID], [SEALED_TS])

  const after = await idb.getAll('detail_trips')
  assert.ok(!after.some((r) => r.id === localId(SEALED_TS)),
    'purge drops the phone’s own row — leave it and the drive is undeletable on both sides')

  // With the ownership marker gone, the server's tombstone finally applies.
  await idb.applyDelta({ detail_trips: [{ id: SERVER_ID, start_ts: SEALED_TS, end_ts: SEALED_TS + 399 }] })
  await idb.applyDelta({ detail_trips: [tomb(SERVER_ID)] })
  assert.ok(!(await idb.getAll('detail_trips')).some((r) => r.id === SERVER_ID),
    'the server row is deletable once the phone no longer claims the drive')

  assert.equal((await localRows()).length, DAYS - 1, 'exactly one drive gone')
})

// ---- 3. overlays that re-cut a sealed drive ----------------------------------------------

await t('changedBoundaries reports both additions and removals', () => {
  assert.deepEqual(changedBoundaries([1, 2], [2, 3]).sort(), [1, 3])
  assert.deepEqual(changedBoundaries([1, 2], [1, 2]), [])
  return Promise.resolve()
})

await t('a merge below the seal floor still applies (the window widens, once)', async () => {
  const floor = await getFloor()
  const left = dayStart(10)          // two adjacent sealed drives
  const right = dayStart(11)
  assert.ok(right < floor, 'fixture sanity: both legs are sealed')

  const before = await localRows()
  const leftRow = before.find((r) => r.start_ts === left)
  const rightRow = before.find((r) => r.start_ts === right)
  assert.ok(leftRow && rightRow, 'both legs exist as sealed rows')
  const summed = leftRow.distance_km + rightRow.distance_km

  // Sealing trimmed the fixes below the floor — a merge of sealed legs cannot re-segment.
  // Restore them, as an untrimmed phone would still have them, then merge.
  await idb.putMany('fixes', [...drive(left), ...drive(right)])
  await idb.put('trip_merges', { left_ts: leftRow.end_ts, right_ts: right, created_ts: 1, pk: `${leftRow.end_ts}|${right}` })

  const n = await rebuildLocal()
  assert.notEqual(n, -1, 'a new merge boundary forces a rebuild')

  const after = await localRows()
  assert.ok(!after.some((r) => r.start_ts === right), 'the right leg is gone — it was absorbed')
  const merged = after.find((r) => r.start_ts === left)
  assert.ok(merged, 'the merged drive starts at the left leg')
  assert.ok(Math.abs(merged.distance_km - summed) < 0.01,
    `merged distance ${merged.distance_km} should be the sum ${summed}`)
  assert.equal(after.length, DAYS - 2, 'one drive deleted earlier, two legs now one')

  // ...and the widening was a one-shot, not the new permanent window.
  assert.equal(await getFloor(), floor, 're-sealed to the retention window')
  assert.equal(await rebuildLocal(), -1, 'settles back to skipping')
})

await t('an unchanged old merge does NOT re-widen the window every tick', async () => {
  // The merge from the previous case is still in trip_merges, still below the floor.
  assert.equal(await rebuildLocal(), -1, 'a baked-in merge is not a boundary *change*')
  await idb.putMany('fixes', drive(dayStart(DAYS))) // a fresh drive → a real rebuild
  const n = await rebuildLocal()
  assert.ok(n > 0 && n <= WINDOW_DAYS + 2,
    `rebuild re-derived ${n} drives; an old merge must not drag the window back`)
})
