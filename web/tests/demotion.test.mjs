// Server-demotion invariants (LOCAL_FIRST.md), client side:
//   1. applyDelta is merge-with-proof, not a blind clobber (LOCAL_FIRST): an incoming overlay
//      row or tombstone lands only when provably newer than the replica's copy, so a row the
//      phone wrote and hasn't pushed can never be clobbered by any pull;
//   2. machine caches are insert-only — a cell the phone geocoded itself is never overwritten;
//   3. parseJunction matches geocode.py parse_junction rule-for-rule (nearest distinct-named
//      corner wins, same-name nodes and out-of-radius corners are mid-block → null);
//   4. attachElevation grafts DEM feet onto a series from OpenTopoData, cache-first, and
//      degrades to the unchanged series on failure.
//
// Run: `node tests/demotion.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const idb = await import('../src/lib/idb.js')
const { parseJunction } = await import('../src/lib/geonames.js')
const { attachElevation } = await import('../src/lib/elevation.js')

const t = (name, fn) => Promise.resolve()
  .then(fn)
  .then(() => console.log('  ok -', name), (e) => {
    console.error('  FAIL -', name, '\n', e); process.exitCode = 1
  })

console.log('demotion: the pull can only add; overwriting requires proof of a newer edit')

// ---- 1. overlay LWW ------------------------------------------------------------------
await t('an incoming overlay row older than the replica’s is dropped', async () => {
  await idb.put('trip_purpose', { start_ts: 100, tag_id: 5, excluded: 0, updated_ts: 2000 })
  await idb.applyDelta({ trip_purpose: [{ start_ts: 100, tag_id: 9, excluded: 0, updated_ts: 1000, _ts: 5_000_000 }] })
  assert.equal((await idb.get('trip_purpose', 100)).tag_id, 5, 'the phone’s newer edit stands')
})

await t('an incoming overlay row with the SAME stamp (its own echo) is dropped, harmlessly', async () => {
  await idb.applyDelta({ trip_purpose: [{ start_ts: 100, tag_id: 5, excluded: 0, updated_ts: 2000 }] })
  assert.equal((await idb.get('trip_purpose', 100)).tag_id, 5)
})

await t('a provably newer incoming row applies', async () => {
  await idb.applyDelta({ trip_purpose: [{ start_ts: 100, tag_id: 7, excluded: 0, updated_ts: 3000 }] })
  assert.equal((await idb.get('trip_purpose', 100)).tag_id, 7)
})

await t('a tombstone older than the local edit is refused; a newer one applies', async () => {
  // local edit at t=3000s; a delete journaled earlier (_ts ms) must lose
  await idb.applyDelta({ trip_purpose: [{ _deleted: true, _pk: { start_ts: 100 }, _ts: 2500_000 }] })
  assert.ok(await idb.get('trip_purpose', 100), 'stale delete refused')
  await idb.applyDelta({ trip_purpose: [{ _deleted: true, _pk: { start_ts: 100 }, _ts: 3500_000 }] })
  assert.equal(await idb.get('trip_purpose', 100), undefined, 'newer delete applies')
})

await t('an unpushed phone edit survives a pull carrying the server’s older copy', async () => {
  // the optimistic-write shape sync.applyOptimistic produces (updated_ts = edit time, seconds)
  const editS = Math.floor(Date.now() / 1000)
  await idb.put('hidden_trips', { start_ts: 200, created_ts: editS, state: 0, updated_ts: editS })
  // the server still holds (and re-offers) the older hidden=1 row
  await idb.applyDelta({ hidden_trips: [{ start_ts: 200, created_ts: editS - 500, state: 1 }] })
  assert.equal((await idb.get('hidden_trips', 200)).state, 0, 'the unhide the phone just made stands')
})

await t('a marker rename queued offline is not clobbered by the pull', async () => {
  const now = Math.floor(Date.now() / 1000)
  await idb.put('markers', { id: 'm1', ts: 50, lat: 1, lon: 2, label: 'Depot', label_src: 'user', updated_ts: now })
  await idb.applyDelta({ markers: [{ id: 'm1', ts: 50, lat: 1, lon: 2, label: 'Old name', label_src: 'geocode', updated_ts: now - 60 }] })
  assert.equal((await idb.get('markers', 'm1')).label, 'Depot')
})

// ---- 2. machine caches are insert-only ------------------------------------------------
await t('geo_cache: the pull fills an absent cell and never overwrites a held one', async () => {
  await idb.put('geo_cache', { pk: '42.1|-72.7', lat_r: 42.1, lon_r: -72.7, name: 'Phone Cafe', source: 'osm', ts: 1 })
  await idb.applyDelta({ geo_cache: [
    { lat_r: 42.1, lon_r: -72.7, name: 'Server Cafe', source: 'tomtom', ts: 999 },
    { lat_r: 40.0, lon_r: -80.0, name: 'New Cell', source: 'tomtom', ts: 999 },
  ] })
  assert.equal((await idb.get('geo_cache', '42.1|-72.7')).name, 'Phone Cafe', 'held cell untouched')
  assert.equal((await idb.get('geo_cache', '40|-80')).name, 'New Cell', 'absent cell filled')
})

// ---- 3. parseJunction ≙ geocode.py parse_junction -------------------------------------
// The same grid backend/tests/test_junction.py pins: Main St through nodes 1-2-3, Elm St
// crossing at node 2 (~22 m away), Oak Ave meeting Elm at node 4 (~100 m), and node 3 a
// same-name surface change.
{
  const LAT = 40.0, LON = -83.0
  const node = (id, lat, lon) => ({ type: 'node', id, lat, lon })
  const way = (id, name, nodes) => ({ type: 'way', id, tags: { name, highway: 'residential' }, nodes })
  const FIXTURE = { elements: [
    node(1, LAT, LON - 0.0020),
    node(2, LAT + 0.0002, LON),
    node(3, LAT, LON + 0.0020),
    node(4, LAT + 0.0009, LON),
    way(10, 'Main St', [1, 2, 3]),
    way(11, 'Elm St', [2, 4]),
    way(12, 'Oak Ave', [4]),
    way(13, 'Main St', [3]),
  ] }

  await t('the nearest distinct-named junction wins', async () => {
    const r = parseJunction(FIXTURE, LAT, LON)
    assert.equal(r.intersection, 'Main St & Elm St')
    assert.ok(r.dist_m < 30, 'node 2, not the farther node 4')
  })
  await t('a same-name shared node is not a junction', async () => {
    const only = { elements: FIXTURE.elements.filter((e) => e.type === 'node' || e.tags.name === 'Main St') }
    assert.equal(parseJunction(only, LAT, LON), null)
  })
  await t('everything beyond the radius is mid-block → null', async () => {
    assert.equal(parseJunction(FIXTURE, LAT + 0.01, LON), null)
  })
  await t('an empty/absent response is null, not a throw', async () => {
    assert.equal(parseJunction(null, LAT, LON), null)
    assert.equal(parseJunction({ elements: [] }, LAT, LON), null)
  })
}

// ---- 4. on-device elevation -----------------------------------------------------------
await t('attachElevation grafts feet from OpenTopoData and caches the cells', async () => {
  globalThis.navigator = { onLine: true }
  let called = 0
  const fetchFn = async (url) => {
    called += 1
    const n = decodeURIComponent(String(url).split('locations=')[1]).split('|').length
    return { ok: true, json: async () => ({ results: Array.from({ length: n }, () => ({ elevation: 100 })) }) }
  }
  const series = [{ t: 0, mph: 30, lat: 42.1234, lon: -72.5678 }, { t: 1, mph: 31, lat: 42.2234, lon: -72.6678 }]
  const out = await attachElevation(series, { fetchFn })
  assert.equal(out[0].alt, 328, '100 m → 328 ft')
  assert.equal(out[1].alt, 328)
  assert.equal(called, 1, 'one batch for two cells')
  // second pass: cache-first, no fetch
  const out2 = await attachElevation(series, { fetchFn })
  assert.equal(called, 1, 'cells served from elev_cache')
  assert.equal(out2[0].alt, 328)
})

await t('a failed fetch degrades to the unchanged series', async () => {
  const series = [{ t: 0, mph: 30, lat: 10.5, lon: 10.5 }]
  const out = await attachElevation(series, { fetchFn: async () => ({ ok: false, status: 429 }) })
  assert.equal(out[0].alt, undefined)
})

if (!process.exitCode) console.log('✅ demotion: LWW-guarded pull, insert-only caches, junction parse ≙ Python, on-device elevation')
