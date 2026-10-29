// The replica's IndexedDB schema must upgrade in place on an existing phone.
// v6 added a `start_ts` index on detail_trips (applyDelta's supersede() needs it); v7 added
// the `markers` store; v8 REKEYS that store from a float `ts` to a uuid `id` and syncs it.
// A broken upgrade would throw on the first open — i.e. brick the app for every install that
// already has data. This drives the REAL idb.js against a hand-built v7 database, so it
// exercises every upgrade step an old phone actually takes.
//
// Run: `node tests/upgrade.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'

const STORES = ['detail_trips','trip_extra','trip_purpose','place_meta','trip_merges',
  'hidden_trips','route_excluded','suggest_dismissed','mileage_tags','meta','fixes','markers']
const KEY = { detail_trips:'id', trip_extra:'start_ts', trip_purpose:'start_ts', place_meta:'place_id',
  trip_merges:'pk', hidden_trips:'start_ts', route_excluded:'start_ts', suggest_dismissed:'pk',
  mileage_tags:'id', meta:'k', fixes:'ts', markers:'ts' }

// Build a v7 database the old way (markers keyed by float ts, with a drive_ts), with real rows.
await new Promise((res, rej) => {
  const r = indexedDB.open('drivetime', 7)
  r.onupgradeneeded = () => {
    const db = r.result
    for (const s of STORES) db.createObjectStore(s, { keyPath: KEY[s] })
    r.transaction.objectStore('detail_trips').createIndex('start_ts', 'start_ts')
    db.createObjectStore('outbox', { keyPath:'id', autoIncrement:true })
    db.createObjectStore('outbox_dead', { keyPath:'did', autoIncrement:true })
  }
  r.onsuccess = () => { const tx = r.result.transaction(['detail_trips','markers','meta'],'readwrite')
    tx.objectStore('detail_trips').put({ id: 42, start_ts: 1000, end_ts: 2000 })
    // Two marks inside the same second — exactly what the unrounded float ts existed to allow.
    tx.objectStore('markers').put({ ts: 1500.11, drive_ts: 1400, lat: 42, lon: -72 })
    tx.objectStore('markers').put({ ts: 1500.42, drive_ts: 1400, lat: 42.1, lon: -72.1 })
    // A cursor already advanced past the insert-only tables' backfill seq.
    tx.objectStore('meta').put({ k: 'cursor', v: 5690 })
    tx.oncomplete = () => { r.result.close(); res() }; tx.onerror = () => rej(tx.error) }
  r.onerror = () => rej(r.error)
})
console.log('  v7 database created with 1 drive + 2 same-second markers')

// Now open through the REAL idb.js (current VERSION) — what an existing phone does.
const idb = await import('../src/lib/idb.js')
const rows = await idb.getAll('detail_trips')
assert.equal(rows.length, 1, 'existing rows survive the upgrade')
assert.equal(rows[0].id, 42)

// The new index must exist and be usable, else supersede() throws on every sync.
await idb.putMany('fixes', [{ ts: 1500, lat: 42, lon: -72 }])
await idb.applyDelta({ detail_trips: [{ id: 43, start_ts: 1000, end_ts: 2000 }] })
const after = await idb.getAll('detail_trips')
assert.equal(after.length, 1, 'supersede works post-upgrade (old id 42 replaced)')
assert.equal(after[0].id, 43)

// And the phone-owned drive is protected right after upgrading.
await idb.applyDelta({ detail_trips: [{ _deleted: true, _pk: { id: 43 } }] })
assert.equal((await idb.getAll('detail_trips')).length, 1, 'tombstone ignored post-upgrade')

// v8: the markers store is rekeyed from float `ts` to uuid `id`. Both same-second marks must
// survive (the old key would have collided them), come out rounded, and lose `drive_ts` —
// which never joined back to a drive and is what §1 replaces with ts-range resolution.
const marks = (await idb.getAll('markers')).sort((a, b) => a.lat - b.lat)
assert.equal(marks.length, 2, 'both same-second markers survive the rekey')
for (const m of marks) {
  assert.equal(typeof m.id, 'string', 'rekeyed onto a uuid')
  assert.ok(m.id.length > 8)
  assert.equal(m.ts, 1500, 'ts rounded to whole seconds')
  assert.equal('drive_ts' in m, false, 'drive_ts is gone')
  assert.equal(m.origin, 'live', 'a migrated marker was stamped while driving')
}
assert.notEqual(marks[0].id, marks[1].id, 'distinct uuids, not one row overwriting the other')

// The `ts` index is what resolves a marker to the drive spanning it — without it every
// marker read throws.
assert.equal((await idb.getAllByTs('markers', 1000, 2000)).length, 2, 'addressable by ts range')
assert.equal((await idb.getAllByTs('markers', 1600, 2000)).length, 0, 'and bounded by it')

// A marker is a synced row now: applyDelta must upsert and tombstone it like any overlay.
// (Overlay tombstones are LWW-guarded, so the delete carries its journal `_ts` — every real
// delta does — and it must be newer than the row's own edit stamp.)
await idb.applyDelta({ markers: [{ id: 'srv-1', ts: 1800, lat: 1, lon: 2 }] })
assert.equal((await idb.getAll('markers')).length, 3, 'server markers replicate down')
await idb.applyDelta({ markers: [{ _deleted: true, _pk: { id: 'srv-1' }, _ts: Date.now() }] })
assert.equal((await idb.getAll('markers')).length, 2, 'and their tombstones apply')

await idb.delRangeByTs('markers', 1000, 2000)
assert.equal((await idb.getAll('markers')).length, 0, 'a deleted drive purges the markers it spans')
console.log('  ok - v7 -> v8 upgrade keeps rows, rekeys markers onto uuids + a ts index, guards active')

// ---- v8 -> v9: the four tables that let the phone name its own drives ------------------
// A phone in the wild is on v8 with a full replica. Opening v9 must add the new stores
// without disturbing what's already there — and the coordinate caches key on a synthetic
// composite 'pk', so applyDelta has to build it (a wrong keyPath throws on first sync).
for (const s of ['places', 'geo_cache', 'junction_cache', 'trip_splits']) {
  assert.deepEqual(await idb.getAll(s), [], `v9 store ${s} exists and is empty`)
}
assert.equal((await idb.getAll('detail_trips')).length, 1, 'the v8 drive survived v9 too')

await idb.applyDelta({
  places: [{ id: 3, lat: 42.1, lon: -72.7, label: 'Home' }],
  place_meta: [{ place_id: 3, user_label: 'Home', name: null, address: '1 Main St' }],
  geo_cache: [{ lat_r: 42.1, lon_r: -72.7, name: 'Somewhere', address: '1 Main St' }],
  junction_cache: [{ lat_r: 42.1234, lon_r: -72.7687, intersection: 'Main St & Elm St' }],
  trip_splits: [{ at_ts: 1500, created_ts: 1600 }],
})
assert.equal((await idb.getAll('places'))[0].label, 'Home', 'places replicate down')
assert.equal((await idb.getAll('trip_splits'))[0].at_ts, 1500, 'trip_splits replicate down')
const gc = await idb.getAll('geo_cache')
assert.equal(gc.length, 1, 'geo_cache replicates down')
assert.equal(gc[0].pk, '42.1|-72.7', 'composite pk synthesized from the coordinate columns')

// A tombstone must address the same synthetic key — sync.py sends _pk as numbers so the
// join matches JSON's number formatting (100.0 -> "100", not "100.0").
await idb.applyDelta({ geo_cache: [{ _deleted: true, _pk: { lat_r: 42.1, lon_r: -72.7 } }] })
assert.equal((await idb.getAll('geo_cache')).length, 0, 'and their tombstones apply')

// The labeler must read what applyDelta wrote: place snap wins over the geocode cache.
const { makeLabeler } = await import('../src/lib/labels.js')
const L = makeLabeler({
  places: await idb.getAll('places'),
  placeMeta: await idb.getAll('place_meta'),
  geoCache: [{ lat_r: 40.0, lon_r: -80.0, name: 'Cached Cafe', address: null }],
})
assert.equal(L.endpointLabel(42.1, -72.7), 'Home', 'a nearby place names the endpoint')
assert.equal(L.endpointLabel(40.0, -80.0), 'Cached Cafe', 'else the geocode cache does')
assert.equal(L.endpointLabel(10, 10), null, 'else null, and the row falls back to its corridor')
console.log('  ok - v8 -> v9 adds places/geo_cache/junction_cache/trip_splits, composite pk + tombstones, labeler reads them')

// ---- the upgrade must also re-bootstrap: a new store is born EMPTY --------------------
// places/geo_cache/junction_cache are insert-only, so the journal offers their backfill rows
// exactly once. A phone whose cursor (5690 above) already ran past that seq — because the
// pre-v9 applyDelta dropped the tables it didn't know while still committing the cursor —
// would never be sent them again, and every drive would render as its corridor forever.
// Resetting the cursor turns the next pull into a since=0 bootstrap.
assert.equal(await idb.getMeta('cursor'), 0, 'adding a synced store resets the sync cursor')
console.log('  ok - an upgrade that adds a synced store re-bootstraps the replica (cursor -> 0)')

// ---- v15: notice_state, the notification centre's durable dismissals -------------------
// The centre's items are DERIVED from the replica and auto-resolve; the only thing that has
// to survive a reload — and reach the user's other clients — is what they DECIDED. So this
// store is two-way synced like any other overlay, and must upsert, tombstone and purge.
assert.deepEqual(await idb.getAll('notice_state'), [], 'v15 store notice_state exists and is empty')

await idb.applyDelta({
  notice_state: [
    { key: 'tag|1720000000', kind: 'tag_prompt', state: 'dismissed', created_ts: 1, updated_ts: 1 },
    { key: 'gap|1720000900', kind: 'coverage_gap', state: 'dismissed', created_ts: 1, updated_ts: 1 },
  ],
})
const notices = (await idb.getAll('notice_state')).sort((a, b) => a.key.localeCompare(b.key))
assert.equal(notices.length, 2, 'dismissals replicate down')
assert.equal(notices[0].key, 'gap|1720000900', 'keyed by the plain "kind|stableId" string')
assert.equal(notices[1].kind, 'tag_prompt')

// A single-column PK: no synthetic composite 'pk' here (that is what suggest_dismissed needs).
assert.equal('pk' in notices[0], false, 'notice_state rows carry no synthetic pk')

// Un-dismissing on another client must reach this one (the delete is provably newer).
await idb.applyDelta({ notice_state: [{ _deleted: true, _pk: { key: 'tag|1720000000' }, _ts: Date.now() }] })
assert.equal((await idb.getAll('notice_state')).length, 1, 'and their tombstones apply')

// notice_state is in PURGE_ON_BOOTSTRAP: a bootstrap carries no tombstones, so a dismissal
// deleted server-side while this phone was offline would otherwise live forever as a zombie —
// silently suppressing an item the user had un-dismissed elsewhere.
await idb.applyDelta({ notice_state: [] }, { bootstrap: true })
assert.deepEqual(await idb.getAll('notice_state'), [],
  'a bootstrap purges dismissals the server no longer mentions')
console.log('  ok - v15 adds notice_state: upserts, tombstones, and purges on bootstrap')
