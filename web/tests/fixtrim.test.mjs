// Phase 5 / B12 (STANDALONE.md): trim the raw-fix buffer below the retain window so it stops
// growing ~174k fixes/month forever. Safe only because a sealed drive's `_local` row is complete
// on its own (path + stops + embedded series), the server keeps a full fix backup, and a merge
// of two trimmed drives re-cuts from the sealed rows (applySealedMerges). This file pins:
//
//   1. trimFixBuffer deletes fixes older than FIX_KEEP_DAYS, snapped DOWN to a drive boundary so
//      a drive is never left half-trimmed; recent fixes are untouched.
//   2. it never trims inside the seal window, and never past a pending fix-gap re-upload (guardTs).
//   3. a sealed drive still renders after its fixes are gone (the row keeps path + series).
//   4. it is incremental + idempotent (a meta floor; a second run with no new drives is a no-op).
//   5. a merge of two now-fixless sealed drives still applies.
//
// Run: `node tests/fixtrim.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import {
  rebuildLocal, trimFixBuffer, applySealedMerges, FIX_KEEP_DAYS, localId,
} from '../src/lib/localseg.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const DAY = 86400
const T0 = 1700000000
const dayStart = (d) => T0 + d * DAY + 8 * 3600

// One clean drive: steady 35 mph, no leading/trailing park to trim, so start_ts === dayStart(d).
function drive(startTs, n = 400) {
  const out = []
  let lat = 40
  let lon = -75
  for (let i = 0; i < n; i++) {
    lat += 0.00014
    lon += 0.00009
    out.push({ ts: startTs + i, lat, lon, speed_mph: 35 })
  }
  return out
}

async function reset() {
  for (const s of ['detail_trips', 'fixes', 'meta', 'trip_merges', 'trip_purpose']) {
    for (const r of await idb.getAll(s)) await idb.del(s, r.id ?? r.ts ?? r.k ?? r.pk ?? r.start_ts)
  }
}

// 20 days of daily drives, then segment them all into sealed _local rows.
const DAYS = 20
async function seedAndSeal() {
  await reset()
  await idb.putMany('fixes', Array.from({ length: DAYS }, (_, d) => drive(dayStart(d))).flat())
  await rebuildLocal({ force: true })
}

console.log('fixtrim: bound the raw-fix buffer below the retain window')

await t('trims fixes older than FIX_KEEP_DAYS, snapped to a drive boundary', async () => {
  await seedAndSeal()
  const newest = await idb.maxKey('fixes')
  // The oldest drive still inside the retain window; everything before it should be trimmed.
  const cutoff = newest - FIX_KEEP_DAYS * DAY
  const boundary = await idb.startTsAtOrBefore(cutoff)
  assert.ok(boundary != null && boundary <= cutoff, 'a drive boundary at/before the cutoff exists')

  const removed = await trimFixBuffer()
  assert.ok(removed > 0, 'something was trimmed')
  assert.equal(await idb.countRange('fixes', 0, boundary - 1), 0, 'no fix survives below the boundary')
  // The boundary drive keeps ALL its fixes — never half-trimmed.
  assert.equal(await idb.countRange('fixes', boundary, boundary + 399), 400, 'the boundary drive is whole')
  // A drive well inside the window is untouched.
  const recent = dayStart(DAYS - 1)
  assert.equal(await idb.countRange('fixes', recent, recent + 399), 400, 'recent fixes untouched')
})

await t('never trims inside the seal window', async () => {
  await seedAndSeal()
  const floor = await idb.getMeta('fixes_floor', 0)
  await trimFixBuffer()
  const trimFloor = await idb.getMeta('fixes_trim_floor', 0)
  assert.ok(trimFloor <= floor, `trim floor ${trimFloor} stays at/below the seal floor ${floor}`)
  // The live window's fixes are all present.
  assert.ok((await idb.countRange('fixes', floor, floor + 399)) > 0, 'the window still has its fixes')
})

await t('a pending fix-gap re-upload is not trimmed out from under itself', async () => {
  await seedAndSeal()
  // Pretend an OLD drive (day 2, well below the normal trim floor) still owes the server its
  // fixes. guardTs must pull the trim floor below it so its fixes survive for the re-upload.
  const gapStart = dayStart(2)
  const removed = await trimFixBuffer({ guardTs: gapStart })
  assert.equal(await idb.countRange('fixes', gapStart, gapStart + 399), 400,
    'the guarded drive keeps its fixes')
  assert.ok((await idb.getMeta('fixes_trim_floor', 0)) <= gapStart, 'the trim floor stopped below the gap')
})

await t('a sealed drive still renders after its fixes are trimmed', async () => {
  await seedAndSeal()
  await trimFixBuffer()
  const old = await idb.get('detail_trips', localId(dayStart(0)))
  assert.ok(old, 'the oldest drive still has its row')
  assert.equal(await idb.countRange('fixes', dayStart(0), dayStart(0) + 399), 0, 'its fixes are gone')
  assert.ok(JSON.parse(old.path).length > 0, 'the row still carries its path')
  assert.ok(JSON.parse(old.series).length > 0, 'and its embedded series — it renders offline')
})

await t('is incremental and idempotent (meta-gated, no new drives → no-op)', async () => {
  await seedAndSeal()
  const first = await trimFixBuffer()
  assert.ok(first > 0)
  const floorAfter = await idb.getMeta('fixes_trim_floor', 0)
  const second = await trimFixBuffer()
  assert.equal(second, 0, 'a second run trims nothing new')
  assert.equal(await idb.getMeta('fixes_trim_floor', 0), floorAfter, 'the trim floor is unchanged')
})

await t('a merge of two now-fixless sealed drives still applies', async () => {
  await seedAndSeal()
  await trimFixBuffer()
  // Two adjacent old drives whose fixes are gone; a merge overlay joins them.
  const left = await idb.get('detail_trips', localId(dayStart(0)))
  const right = await idb.get('detail_trips', localId(dayStart(1)))
  assert.ok(left && right, 'both sealed rows survive the trim')
  assert.equal(await idb.countRange('fixes', left.start_ts, right.end_ts), 0, 'and their fixes are gone')

  const done = await applySealedMerges([{ left_ts: left.end_ts, right_ts: right.start_ts }])
  assert.deepEqual(done, [left.start_ts], 'the merge is synthesized from the sealed rows alone')
  assert.equal(await idb.get('detail_trips', localId(dayStart(1))), undefined, 'the right leg is gone')
  const merged = await idb.get('detail_trips', localId(dayStart(0)))
  assert.equal(merged.end_ts, right.end_ts, 'the merged drive spans both legs')
})

console.log('✅ fixtrim: buffer bounded below the retain window, sealed rows carry trimmed drives, merges still apply')
