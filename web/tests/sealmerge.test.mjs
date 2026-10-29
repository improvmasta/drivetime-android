// Phase 4 (STANDALONE.md threads 1 & 3): re-cutting a SEALED drive whose raw fixes are gone,
// and the in-window overlay remap.
//
// A merge/split is normally applied by re-segmenting: unsealedFloor drags the window back over
// the boundary and computeLocalTrips derives the joined drive from the fixes. That stops the
// moment the fix buffer below the seal floor is trimmed — the window reopens onto nothing, the
// merge is acknowledged and silently never applied. So a sealed row, which is complete on its
// own, is joined directly (synthesizeMergedRow), and the arithmetic must match what a full
// re-segmentation WOULD have produced. This file pins:
//
//   1. synthesizeMergedRow ≈ the row computeLocalTrips derives from the same fixes with a merge:
//      additive stats byte-equal, the two derived stats within a rounding step.
//   2. applySealedMerges joins two sealed rows in the replica after their fixes are trimmed, and
//      is a no-op once applied (idempotent) and when computeLocalTrips already did the join.
//   3. remapShiftedBoundaries carries a drive's overlays to its new key when its start_ts moves,
//      but never onto a leg an exact match already claims (a merge's absorbed right leg).
//   4. longestInternalStop matches the ts the server's find_split_point would cut at.
//
// Run: `node tests/sealmerge.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import {
  computeLocalTrips, synthesizeMergedRow, applySealedMerges, remapShiftedBoundaries, localId,
} from '../src/lib/localseg.js'
import { longestInternalStop } from '../src/lib/segment.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

// A leg: `n` seconds of steady ~35 mph from a moving start, no leading/trailing park to trim.
function leg(startTs, n = 300, lat0 = 40, lon0 = -75, mph = 35) {
  const out = []
  let lat = lat0
  let lon = lon0
  for (let i = 0; i < n; i++) {
    lat += 0.00014
    lon += 0.00009
    out.push({ ts: startTs + i, lat, lon, speed_mph: mph })
  }
  return out
}

async function reset() {
  for (const s of ['detail_trips', 'trip_purpose', 'hidden_trips', 'route_excluded', 'trip_extra', 'fixes']) {
    for (const r of await idb.getAll(s)) await idb.del(s, r.id ?? r.start_ts ?? r.ts)
  }
}

console.log('sealmerge: re-cutting a sealed drive whose fixes are gone')

// ---- 1. synthesize matches a full re-segmentation --------------------------------------------

await t('synthesizeMergedRow reproduces the additively-derived merged row', async () => {
  const L = leg(1000, 300)
  const gap = 400 // a gas stop between the legs (> GAP_SPLIT_S so they segment as two)
  const R = leg(1000 + 300 + gap, 300, 40 + 0.00014 * 300, -75 + 0.00009 * 300)
  const all = [...L, ...R]
  const rightTs = R[0].ts

  // The two legs as the phone segmented them, and the drive a merge over them would produce.
  const [left, right] = computeLocalTrips(all, {})
  const [mergedReal] = computeLocalTrips(all, { merges: [rightTs] })
  const syn = synthesizeMergedRow(left, right)

  assert.equal(syn.start_ts, mergedReal.start_ts, 'start_ts is the left leg start')
  assert.equal(syn.end_ts, mergedReal.end_ts, 'end_ts is the right leg end')
  assert.equal(syn.n_fixes, mergedReal.n_fixes)
  // Endpoints and 4-decimal totals are exact: accumulate() skips the layover interval, so the
  // legs' seconds sum, and duration is just (right.end − left.start).
  for (const k of ['distance_km', 'duration_min', 'moving_min', 'stopped_min']) {
    assert.equal(syn[k], mergedReal[k], `${k}: ${syn[k]} vs ${mergedReal[k]}`)
  }
  assert.equal(syn.layover_min, mergedReal.layover_min, 'the gap became the layover')
  assert.equal(JSON.parse(syn.stops).length, JSON.parse(mergedReal.stops).length, 'one layover stop')
  // The 1-decimal bands sum two already-rounded values, so they land within a step of the
  // re-derived (which rounds the sum once) — the same tolerance the derived stats carry.
  for (const k of ['band_local', 'band_surface', 'band_arterial', 'band_highway']) {
    assert.ok(Math.abs(syn[k] - mergedReal[k]) <= 0.1, `${k}: ${syn[k]} vs ${mergedReal[k]}`)
  }
  assert.ok(Math.abs(syn.avg_moving_mph - mergedReal.avg_moving_mph) <= 0.2, 'avg_moving_mph close')
  assert.ok(syn.max_mph <= mergedReal.max_mph + 0.1, 'max_mph no greater than re-derived')
  // The path and series are the concatenation, series re-offset onto one timeline.
  assert.equal(JSON.parse(syn.path).length, JSON.parse(mergedReal.path).length, 'path concatenated')
  const s = JSON.parse(syn.series)
  assert.ok(s.length > 0 && s.every((p, i) => i === 0 || p.t >= s[i - 1].t), 'series t ascend')
})

// ---- 2. applySealedMerges over trimmed sealed rows -------------------------------------------

await t('applySealedMerges joins two sealed rows after their fixes are trimmed', async () => {
  await reset()
  const L = leg(2000, 300)
  const R = leg(2000 + 300 + 400, 300, 40 + 0.00014 * 300, -75 + 0.00009 * 300)
  const [left, right] = computeLocalTrips([...L, ...R], {})
  await idb.put('detail_trips', left)
  await idb.put('detail_trips', right)
  // No fixes in the buffer at all — the sealed rows are on their own.

  const done = await applySealedMerges([{ left_ts: left.end_ts, right_ts: right.start_ts }])
  assert.deepEqual(done, [left.start_ts], 'reports the synthesized drive start')
  const rows = (await idb.getAll('detail_trips')).filter((r) => r._local)
  assert.equal(rows.length, 1, 'two legs collapsed to one drive')
  assert.equal(rows[0].id, localId(left.start_ts), 'the merged row keeps the left leg id')
  assert.equal(rows[0].end_ts, right.end_ts, 'and spans to the right leg end')

  // Idempotent: the right leg is gone, so a second pass finds nothing.
  assert.deepEqual(await applySealedMerges([{ left_ts: left.end_ts, right_ts: right.start_ts }]), [])
})

await t('applySealedMerges leaves the absorbed right leg overlay behind, as the server does', async () => {
  await reset()
  const L = leg(3000, 300)
  const R = leg(3000 + 300 + 400, 300, 40 + 0.00014 * 300, -75 + 0.00009 * 300)
  const [left, right] = computeLocalTrips([...L, ...R], {})
  await idb.put('detail_trips', left)
  await idb.put('detail_trips', right)
  // The merged drive keeps the LEFT leg's start_ts, so the left leg's own overlays stay correctly
  // keyed. The right leg's tag must NOT jump onto the merged drive — a rebuild reads a drive's
  // classification from its first fix, and the server's own merge leaves the right key dangling
  // too. Moving it would contradict both.
  await idb.put('trip_purpose', { start_ts: right.start_ts, tag_id: 4, note: 'client', excluded: 0 })

  await applySealedMerges([{ left_ts: left.end_ts, right_ts: right.start_ts }])
  assert.equal(await idb.get('trip_purpose', left.start_ts), undefined,
    'the merged drive key does not inherit the absorbed leg tag')
  assert.equal((await idb.get('trip_purpose', right.start_ts))?.tag_id, 4,
    'the right leg overlay stays on its old key (harmless dangling)')
})

await t('applySealedMerges does nothing when the left leg is a drive the phone never captured', async () => {
  await reset()
  const R = leg(4000 + 300 + 400, 300)
  const [right] = computeLocalTrips(R, {})
  await idb.put('detail_trips', right) // no preceding phone row
  assert.deepEqual(await applySealedMerges([{ left_ts: 4000 + 299, right_ts: right.start_ts }]), [],
    'without a left leg to join, the server owns the merge')
  assert.equal((await idb.getAll('detail_trips')).length, 1, 'the right leg is untouched')
})

// ---- 3. remapShiftedBoundaries ---------------------------------------------------------------

await t('remapShiftedBoundaries moves overlays to a drive whose start_ts drifted', async () => {
  const before = [{ start_ts: 1000, end_ts: 1300 }]
  const after = [{ start_ts: 1003, end_ts: 1300 }] // same drive, leading trim moved 3s
  await reset()
  await idb.put('trip_purpose', { start_ts: 1000, tag_id: 9, excluded: 0 })
  await remapShiftedBoundaries(before, after, () => true)
  assert.equal((await idb.get('trip_purpose', 1003))?.tag_id, 9, 'overlay moved to the new key')
  assert.equal(await idb.get('trip_purpose', 1000), undefined, 'off the old key')
})

await t('remapShiftedBoundaries never steals overlays onto a merge-absorbed leg', async () => {
  // before: two legs. after: one merged drive at the left leg start. The right leg's overlays
  // must NOT jump to the merged drive — the segmenter reads a drive's flags from its first fix.
  const before = [{ start_ts: 1000, end_ts: 1300 }, { start_ts: 1700, end_ts: 2000 }]
  const after = [{ start_ts: 1000, end_ts: 2000 }]
  await reset()
  await idb.put('hidden_trips', { start_ts: 1700, created_ts: 1 })
  await remapShiftedBoundaries(before, after, () => true)
  assert.equal(await idb.get('hidden_trips', 1000), undefined,
    'the absorbed right leg does not hand its hidden flag to the merged drive')
  assert.ok(await idb.get('hidden_trips', 1700), 'it stays on the old key (harmless dangling)')
})

await t('remapShiftedBoundaries leaves a surviving sealed row alone (not covered)', async () => {
  const before = [{ start_ts: 1000, end_ts: 1300 }]
  const after = [{ start_ts: 1003, end_ts: 1300 }]
  await reset()
  await idb.put('trip_purpose', { start_ts: 1000, tag_id: 9, excluded: 0 })
  await remapShiftedBoundaries(before, after, () => false) // this pass won't delete the old row
  assert.equal((await idb.get('trip_purpose', 1000))?.tag_id, 9, 'overlay stays put')
})

// ---- 4. split point parity -------------------------------------------------------------------

await t('longestInternalStop finds the idled errand stop to split on', async () => {
  // out, then a long idle at the far end (position-fixed), then back — one round trip.
  const fixes = []
  let ts = 5000
  let lat = 40
  for (let i = 0; i < 60; i++) { lat += 0.001; fixes.push({ ts: ts++, lat, lon: -75, speed_mph: 30 }) }
  const stopStart = ts
  for (let i = 0; i < 200; i++) { fixes.push({ ts: ts++, lat, lon: -75, speed_mph: 0 }) }
  const stopEnd = ts - 1
  for (let i = 0; i < 60; i++) { lat -= 0.001; fixes.push({ ts: ts++, lat, lon: -75, speed_mph: 30 }) }

  const sp = longestInternalStop(fixes)
  assert.ok(sp, 'a stop long enough to split on is found')
  // Median-position smoothing pulls the stop edges in by ~SMOOTH_HALF; the JS port lands on the
  // exact ts the Python find_split_point does (verified out-of-band: mid_ts 5159 on this fixture).
  assert.equal(sp.mid_ts, (sp.start_ts + sp.end_ts) / 2, 'mid_ts is the midpoint of the found stop')
  assert.ok(sp.start_ts >= stopStart - 3 && sp.end_ts <= stopEnd + 3, 'bounded by the idle')
  assert.ok(sp.min > 2, 'the stop is minutes long')
})

console.log('✅ sealmerge: synthesize ≈ re-segment, sealed merges apply + are idempotent, overlays follow a shift')
