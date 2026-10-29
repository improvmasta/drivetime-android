// The v9 phone that CANNOT be fixed by creating the store — because the store already exists.
//
// v9 added places/geo_cache/junction_cache to STORES. But the sync journal only carries
// *changes*, and those three tables are insert-only: the server backfilled them into the
// journal once, at a fixed seq. A phone still running the v8 SPA when it pulled past that seq
// dropped the unknown tables in applyDelta() and committed the cursor anyway. Its v9 upgrade
// then created the three stores — empty — and nothing will ever refill them, so makeLabeler()
// has no places to snap to and every drive renders as its road corridor while offline.
//
// Creating a store therefore isn't the trigger; crossing REBOOTSTRAP_BELOW is. This builds a
// v9 database with the stores present but empty and a cursor past the backfill, then opens the
// REAL idb.js — exactly what an affected phone does.
//
// Run: `node tests/rebootstrap.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

// The v9 schema, verbatim — stores the affected phone already has.
const KEY = {
  detail_trips: 'id', trip_extra: 'start_ts', trip_purpose: 'start_ts', place_meta: 'place_id',
  trip_merges: 'pk', hidden_trips: 'start_ts', route_excluded: 'start_ts',
  suggest_dismissed: 'pk', mileage_tags: 'id', markers: 'id', trip_splits: 'at_ts',
  places: 'id', geo_cache: 'pk', junction_cache: 'pk', meta: 'k', fixes: 'ts',
}

const CURSOR = 5690 // already past the places/geo_cache backfill (seq 4885..4977)

await new Promise((res, rej) => {
  const r = indexedDB.open('drivetime', 9)
  r.onupgradeneeded = () => {
    const db = r.result
    for (const [s, keyPath] of Object.entries(KEY)) db.createObjectStore(s, { keyPath })
    r.transaction.objectStore('detail_trips').createIndex('start_ts', 'start_ts')
    r.transaction.objectStore('markers').createIndex('ts', 'ts')
    db.createObjectStore('outbox', { keyPath: 'id', autoIncrement: true })
    db.createObjectStore('outbox_dead', { keyPath: 'did', autoIncrement: true })
  }
  r.onsuccess = () => {
    const tx = r.result.transaction(['detail_trips', 'place_meta', 'meta'], 'readwrite')
    tx.objectStore('detail_trips').put({ id: 42, start_ts: 1000, end_ts: 2000 })
    // place_meta synced fine (it predates v9) — and was useless without `places`.
    tx.objectStore('place_meta').put({ place_id: 3, user_label: 'Home' })
    tx.objectStore('meta').put({ k: 'cursor', v: CURSOR })
    tx.oncomplete = () => { r.result.close(); res() }
    tx.onerror = () => rej(tx.error)
  }
  r.onerror = () => rej(r.error)
})
console.log('  v9 database created: stores present, places EMPTY, cursor past the backfill')

const idb = await import('../src/lib/idb.js')

// No store is created by this upgrade, so only the version floor can catch it.
assert.equal(await idb.getMeta('cursor'), 0, 'a v9 replica re-bootstraps (cursor -> 0)')

// A bootstrap is a re-pull, not a wipe: the replica keeps serving reads meanwhile.
assert.equal((await idb.getAll('detail_trips')).length, 1, 'existing drives survive the reset')
assert.equal((await idb.getAll('place_meta')).length, 1, 'and so do the overlays')

// And the re-pull lands: since=0 refills the tables the old client dropped, so the labeler
// can name an endpoint again instead of falling back to the corridor.
await idb.applyDelta({ places: [{ id: 3, lat: 42.1, lon: -72.7, label: 'place_3' }] })
const { makeLabeler } = await import('../src/lib/labels.js')
const L = makeLabeler({
  places: await idb.getAll('places'),
  placeMeta: await idb.getAll('place_meta'),
  geoCache: await idb.getAll('geo_cache'),
})
assert.equal(L.endpointLabel(42.1, -72.7), 'Home', 'the bootstrap restores on-device naming')
console.log('  ok - a v9 phone with empty places re-bootstraps and names its endpoints again')
console.log('✅ rebootstrap: a cursor past an insert-only backfill is reset by the version floor')
