// Re-cutting a SEALED drive with no raw fixes: the split half of STANDALONE.md thread 1.
//
// A split is normally applied by re-segmenting the raw fixes (computeLocalTrips with the split
// ts). Once the fix buffer below the seal floor is trimmed — or on a phone that only ever
// imported data — the window reopens onto nothing and the split is acknowledged but silently
// never applied. A sealed row is complete on its own (its downsampled series IS the track), so
// each half is re-derived straight from it. This file pins:
//
//   1. synthesizeSplitRows ≈ the two rows computeLocalTrips derives from the same fixes WITH the
//      split — endpoints exact, additive totals conserved across the cut.
//   2. applySealedSplits cuts a sealed row in the replica after its fixes are gone, keeps the left
//      leg's id, mints the right as a new drive, and is idempotent.
//   3. applySealedRejoins re-merges the two halves at a REMOVED split ts (the undo/rejoin), is
//      idempotent, and never fires where no split boundary sits.
//   4. split → rejoin returns the original drive within a rounding step.
//
// Run: `node tests/sealsplit.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import {
  computeLocalTrips, synthesizeSplitRows, applySealedSplits, applySealedRejoins, localId,
} from '../src/lib/localseg.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

// A single steady ~35 mph drive of `n` seconds — ≤150 fixes so seriesFromFixes keeps every point
// and the reconstruction is tight (downsampling is the documented, separate approximation).
function drive(startTs, n = 120, lat0 = 40, lon0 = -75, mph = 35) {
  const out = []
  let lat = lat0, lon = lon0
  for (let i = 0; i < n; i++) {
    lat += 0.00014; lon += 0.00009
    out.push({ ts: startTs + i, lat, lon, speed_mph: mph })
  }
  return out
}

async function reset() {
  for (const s of ['detail_trips', 'trip_extra', 'trip_purpose', 'hidden_trips', 'fixes']) {
    for (const r of await idb.getAll(s)) await idb.del(s, r.id ?? r.start_ts ?? r.ts)
  }
}

console.log('sealsplit: cutting a sealed drive whose fixes are gone')

// ---- 1. synthesize matches a full re-segmentation --------------------------------------------

await t('synthesizeSplitRows ≈ the two rows a real split derives', async () => {
  const all = drive(1000, 120)
  const cut = 1060
  const [whole] = computeLocalTrips(all, {})            // the sealed drive
  const realHalves = computeLocalTrips(all, { splits: [cut] })
  assert.equal(realHalves.length, 2, 'a real split makes two drives')

  const parts = synthesizeSplitRows(whole, cut)
  assert.ok(parts, 'the sealed row cuts')
  const [left, right] = parts

  assert.equal(left.start_ts, whole.start_ts, 'left keeps the drive start')
  assert.equal(right.end_ts, whole.end_ts, 'right runs to the drive end')
  assert.ok(left.end_ts <= cut && right.start_ts > cut, 'the halves are disjoint across the cut')
  assert.ok(left._local === 1 && right._local === 1, 'both are phone rows')
  assert.ok(JSON.parse(left.series).length > 0 && JSON.parse(right.path).length > 0, 'each carries its own track')

  // Distance is conserved across the cut (minus the single step spanning it): the sealed split
  // keeps the whole track, so the halves sum back to the drive.
  const dSum = left.distance_km + right.distance_km
  assert.ok(Math.abs(dSum - whole.distance_km) < 0.05, `distance conserved: ${dSum} vs ${whole.distance_km}`)
  // Each half lands NEAR what a real re-segmentation produced — looser than conservation because a
  // real split additionally trims the accel/decel fixes on each half's inner edge (seg v2), which
  // the sealed synth deliberately keeps. That few-fix difference at the seam is the documented
  // precision cost of re-cutting from the track rather than the raw fixes.
  assert.ok(Math.abs(left.distance_km - realHalves[0].distance_km) < 0.1, 'left distance ≈ real')
  assert.ok(Math.abs(right.distance_km - realHalves[1].distance_km) < 0.1, 'right distance ≈ real')
})

await t('synthesizeSplitRows refuses a cut out of range or too small a half', async () => {
  const [whole] = computeLocalTrips(drive(1000, 120), {})
  assert.equal(synthesizeSplitRows(whole, 999), null, 'before the drive → null')
  assert.equal(synthesizeSplitRows(whole, whole.end_ts + 1), null, 'after the drive → null')
  assert.equal(synthesizeSplitRows(whole, whole.start_ts + 1), null, 'a 1-second sliver → null')
})

// ---- 2. applySealedSplits over a trimmed sealed row -------------------------------------------

await t('applySealedSplits cuts a sealed row after its fixes are trimmed, and is idempotent', async () => {
  await reset()
  const [whole] = computeLocalTrips(drive(2000, 120), {})
  await idb.put('detail_trips', whole)                  // sealed row, no fixes in the buffer
  const cut = 2060

  const done = await applySealedSplits([cut])
  const rows = (await idb.getAll('detail_trips')).filter((r) => r._local).sort((a, b) => a.start_ts - b.start_ts)
  assert.equal(rows.length, 2, 'one drive became two')
  assert.equal(rows[0].id, localId(whole.start_ts), 'the left leg keeps the original id')
  assert.equal(rows[1].id, localId(rows[1].start_ts), 'the right leg is a new drive at the cut')
  assert.deepEqual(done.sort((a, b) => a - b), rows.map((r) => r.start_ts).sort((a, b) => a - b),
    'reports both synthesized starts (to re-declare)')

  // Idempotent: the halves meet at the cut and neither strictly spans it.
  assert.deepEqual(await applySealedSplits([cut]), [], 'a second pass finds nothing to cut')
})

// ---- 3. applySealedRejoins — the undo/rejoin -------------------------------------------------

await t('applySealedRejoins re-merges the two halves at a removed split, idempotently', async () => {
  await reset()
  const [whole] = computeLocalTrips(drive(3000, 120), {})
  await idb.put('detail_trips', whole)
  const cut = 3060
  await applySealedSplits([cut])
  assert.equal((await idb.getAll('detail_trips')).filter((r) => r._local).length, 2, 'split first')

  const done = await applySealedRejoins([cut])           // the split ts is now REMOVED
  assert.deepEqual(done, [whole.start_ts], 'reports the rejoined drive start')
  const rows = (await idb.getAll('detail_trips')).filter((r) => r._local)
  assert.equal(rows.length, 1, 'the two halves are one drive again')
  assert.equal(rows[0].id, localId(whole.start_ts), 'it keeps the original id')
  assert.equal(rows[0].end_ts, whole.end_ts, 'and spans the whole drive')
  // Within a rounding step of the original: distance conserved, duration exact.
  assert.ok(Math.abs(rows[0].distance_km - whole.distance_km) < 0.05, 'distance ≈ original')
  assert.equal(rows[0].duration_min, whole.duration_min, 'duration is exact')
  // The whole point: a rejoin is ONE drive, so it invents no seam layover — no "merged from N".
  assert.ok(!rows[0].layover_min, 'no spurious layover (would read as "merged from N drives")')
  assert.equal(JSON.parse(rows[0].stops).length, JSON.parse(whole.stops).length, 'same stop count as the original')

  // Idempotent: no two adjacent halves meet at the ts any more.
  assert.deepEqual(await applySealedRejoins([cut]), [], 'a second pass finds nothing to rejoin')
})

await t('a drive splits into MULTIPLE pieces and rejoins cleanly back to one', async () => {
  await reset()
  const [whole] = computeLocalTrips(drive(7000, 150), {})
  await idb.put('detail_trips', whole)
  const cuts = [7040, 7080, 7115] // three cuts → four pieces

  await applySealedSplits(cuts)
  let locals = (await idb.getAll('detail_trips')).filter((r) => r._local).sort((a, b) => a.start_ts - b.start_ts)
  assert.equal(locals.length, 4, 'three cuts make four drives')
  // The pieces tile the drive end-to-end with no overlap and no gap in coverage.
  assert.equal(locals[0].start_ts, whole.start_ts, 'first piece starts at the drive start')
  assert.equal(locals[3].end_ts, whole.end_ts, 'last piece ends at the drive end')
  for (let i = 1; i < locals.length; i++) {
    assert.ok(locals[i].start_ts > locals[i - 1].end_ts, `piece ${i} starts after piece ${i - 1} ends (disjoint)`)
  }

  // Rejoin all three seams (undo) → back to a single continuous drive, no "merged from N".
  await applySealedRejoins(cuts)
  locals = (await idb.getAll('detail_trips')).filter((r) => r._local)
  assert.equal(locals.length, 1, 'all four pieces rejoin to one drive')
  assert.equal(locals[0].start_ts, whole.start_ts, 'spanning the original start')
  assert.equal(locals[0].end_ts, whole.end_ts, 'and the original end')
  assert.ok(!locals[0].layover_min, 'the rejoined drive shows no fabricated layover')
})

await t('applySealedRejoins never fires where no split boundary sits', async () => {
  await reset()
  const [whole] = computeLocalTrips(drive(4000, 120), {})
  await idb.put('detail_trips', whole)
  assert.deepEqual(await applySealedRejoins([4050]), [], 'a ts mid-drive is not a seam between two rows')
  assert.equal((await idb.getAll('detail_trips')).length, 1, 'the drive is untouched')
})

// ---- 4. adopting a server-imported drive (server since turned off) ---------------------------

await t('applySealedSplits adopts a server row from its replicated trip_extra series', async () => {
  await reset()
  const [whole] = computeLocalTrips(drive(6000, 120), {})
  const cut = 6060
  // Recast as a server-format replica row: numeric id, no `_local`, and the track lives in
  // trip_extra (as it does for a drive the phone imported from a server, then turned the server off).
  const { series, _local, id, ...bare } = whole
  await idb.put('detail_trips', { ...bare, id: 90001 })
  await idb.put('trip_extra', { start_ts: whole.start_ts, series })

  const done = await applySealedSplits([cut])
  const rows = await idb.getAll('detail_trips')
  const locals = rows.filter((r) => r._local)
  assert.equal(locals.length, 2, 'the server drive became two phone-owned halves')
  assert.ok(!rows.some((r) => r.id === 90001), 'the superseded server row is dropped')
  assert.deepEqual(done.slice().sort((a, b) => a - b), locals.map((r) => r.start_ts).sort((a, b) => a - b),
    'reports both adopted starts (to re-declare)')

  // Idempotent even if the original server row re-syncs back beside the halves.
  await idb.put('detail_trips', { ...bare, id: 90001 })
  assert.deepEqual(await applySealedSplits([cut]), [], 'a re-synced original is not re-adopted')
})

console.log('✅ sealsplit: synthesize ≈ re-segment, sealed + server-adopt splits apply idempotently, rejoin is the reversible undo')
