// tripLocal(id): the drive-detail page's offline fallback. Rebuilds the /api/trips/{id}
// shape from the replica so a drive opens with no server. Runs against a real (fake)
// IndexedDB, mocking only api.js (unused here, but sync.js imports it statically).
import assert from 'node:assert'
import 'fake-indexeddb/auto'
import { register } from 'node:module'

register(
  `data:text/javascript,
    export async function resolve(s,c,d){
      const r = await d(s,c);
      if (r.url.endsWith('/lib/api.js')) return { ...r, url:'mock:api', format:'module', shortCircuit:true };
      return r;
    }
    export async function load(url,c,d){
      if (url === 'mock:api') return { format:'module', shortCircuit:true,
        source:'export const api = {}; export function setLocalMode(){} export function setApiBase(){} export function setAuthHeader(){} export function initServerFromNative(){} export const get=async()=>({}); export const post=async()=>({}); export const hasServer=()=>true; export const syncPullEnabled=()=>true;' };
      return d(url,c);
    }`,
  import.meta.url,
)

const idb = await import('../src/lib/idb.js')
const sync = await import('../src/lib/sync.js')

// Seed a replica: two server drives (one classified) + tags. Note detail_trips carries
// stringified path/stops and band_* columns, exactly like the down-synced server rows.
await idb.put('mileage_tags', { id: 5, name: 'Business', rate: 0.7, deductible: 1, color: '#46c463', sort: 0 })
await idb.put('mileage_tags', { id: 6, name: 'Personal', rate: 0, deductible: 0, color: '#888', sort: 1 })
await idb.put('detail_trips', {
  id: 42, start_ts: 1000, end_ts: 2000, distance_km: 16.09344, duration_min: 20,
  moving_min: 18, stopped_min: 2, avg_moving_mph: 33, max_mph: 61, corridor: 'US-20 > OH-4',
  band_stopped: 2, band_local: 3, band_surface: 5, band_arterial: 4, band_highway: 6,
  path: '[[40.1,-83.2],[40.2,-83.3],[40.3,-83.4]]',
  stops: '[{"lat":40.2,"lon":-83.3,"min":6}]', // a layover (gas stop)
})
await idb.put('trip_purpose', { start_ts: 1000, tag_id: 5, note: 'client visit', excluded: 0, updated_ts: 1 })
// Precomputed heavy detail replicated down (trip_extra), stored as JSON strings like the
// server rows land in the replica: series (chart/heatmap) + roads + engine + pids.
await idb.put('trip_extra', {
  start_ts: 1000,
  series: JSON.stringify([{ t: 0, mph: 0, lat: 40.1, lon: -83.2 }, { t: 1, mph: 55, lat: 40.3, lon: -83.4 }]),
  roads: JSON.stringify([{ name: 'US-20', min: 12, mi: 8 }]),
  engine: JSON.stringify({ avg_rpm: 1800, mpg: 31 }),
  pids: JSON.stringify({ '0C': 1800 }),
  updated_ts: 2,
})

// Look up by string id (the URL param is a string; server ids are ints in IDB).
const t = await sync.tripLocal('42')

assert.equal(t.id, 42, 'keeps the drive id')
assert.equal(t._local, true, 'flagged local so the view shows the offline note')
assert.deepEqual(t.path, [[40.1, -83.2], [40.2, -83.3], [40.3, -83.4]], 'path parsed to points')
assert.equal(t.layovers.length, 1, 'layover parsed from the stops column')
assert.equal(t.corridor, 'US-20 > OH-4', 'summary fields pass through')
assert.deepEqual(
  t.bands, { stopped: 2, local: 3, surface: 5, arterial: 4, highway: 6 },
  'speed bands rebuilt from band_* columns',
)
// Heavy detail comes from the replicated trip_extra so it renders offline:
assert.deepEqual(t.roads, [{ name: 'US-20', min: 12, mi: 8 }], 'roads from trip_extra')
assert.deepEqual(t.engine, { avg_rpm: 1800, mpg: 31 }, 'engine from trip_extra')
assert.deepEqual(t.pids, { '0C': 1800 }, 'pids from trip_extra')
// Still server-only (degrade honestly, never a crash):
assert.equal(t.od, null, 'no route link offline')
// Endpoint stops are built offline now (labels.js over the replicated places/geo_cache).
// This replica holds no places, so both ends resolve to an unnamed stop — which is exactly
// what places.py trip_stops() returns when nothing is near and geocoding is off.
assert.equal(t.stops.length, 2, 'both endpoints yield a stop')
assert.deepEqual(
  t.stops.map((s) => [s.role, s.label, s.place_id, s.proposed]),
  [
    ['start', null, null, false],
    ['end', null, null, false],
  ],
  'unnamed endpoints when the replica holds no places'
)

// The speed/engine series for the chart + map heatmap, from trip_extra.
const s = await sync.tripSeriesLocal('42')
assert.equal(s.length, 2, 'series parsed from trip_extra')
assert.equal(s[1].mph, 55, 'series carries per-point speed')

// A drive with NO trip_extra but buffered fixes → series recomputed on-device.
await idb.put('detail_trips', {
  id: 44, start_ts: 5000, end_ts: 5060, distance_km: 1, path: '[[40,-83]]', stops: '[]',
  band_stopped: 0, band_local: 0, band_surface: 0, band_arterial: 0, band_highway: 0,
})
await idb.put('fixes', { ts: 5000, lat: 40.0, lon: -83.0, speed_mph: 0 })
await idb.put('fixes', { ts: 5030, lat: 40.01, lon: -83.01, speed_mph: 40 })
await idb.put('fixes', { ts: 5060, lat: 40.02, lon: -83.02, speed_mph: 25 })
const s44 = await sync.tripSeriesLocal(44)
assert.equal(s44.length, 3, 'series computed from the device fix buffer')
assert.equal(s44[1].mph, 40, 'device-computed series carries speed')
const t44 = await sync.tripLocal(44)
assert.deepEqual(t44.roads, [], 'no trip_extra → roads empty (honest)')
assert.equal(t44.engine, null, 'no trip_extra → engine null (honest)')

// Phone-primary: a drive the phone segmented itself carries its OWN embedded series, which
// wins over any server trip_extra (self-sufficient — no server round-trip for its own drive).
await idb.put('detail_trips', {
  id: 'L7000', start_ts: 7000, end_ts: 7100, _local: 1, distance_km: 2, path: '[[40,-83]]', stops: '[]',
  band_stopped: 0, band_local: 0, band_surface: 0, band_arterial: 0, band_highway: 0,
  series: JSON.stringify([{ t: 0, mph: 12, lat: 40, lon: -83 }, { t: 1, mph: 48, lat: 40.1, lon: -83.1 }]),
})
await idb.put('trip_extra', { start_ts: 7000, series: JSON.stringify([{ t: 0, mph: 999 }]), updated_ts: 1 })
const s7 = await sync.tripSeriesLocal('L7000')
assert.equal(s7.length, 2, 'phone-owned drive uses its own embedded series')
assert.equal(s7[1].mph, 48, 'embedded series wins over server trip_extra')

// Mileage: classification + value computed from trip_purpose × the tag rate × miles.
assert.equal(t.mileage.tag_id, 5)
assert.equal(t.mileage.note, 'client visit')
assert.equal(t.mileage.miles, 10, '16.09344 km → 10.0 mi')
assert.equal(t.mileage.rate, 0.7)
assert.equal(t.mileage.amount, 7, '10 mi × $0.70')
assert.equal(t.mileage.tags.length, 2, 'full tag list for the picker')

// An unclassified drive surfaces a route-default suggestion (same O-D as the tagged one).
await idb.put('detail_trips', {
  id: 43, start_ts: 3000, end_ts: 4000, distance_km: 16.09344, duration_min: 21,
  path: '[[40.1,-83.2],[40.2,-83.3],[40.3,-83.4]]', stops: '[]',
  band_stopped: 0, band_local: 0, band_surface: 0, band_arterial: 0, band_highway: 0,
})
const t2 = await sync.tripLocal(43)
assert.equal(t2.mileage.tag_id, null, 'unclassified')
assert.equal(t2.mileage.suggested_tag_id, 5, 'suggests the tag used on the same route')

// trip_extra is keyed by the SERVER's start_ts, and until the server adopts the phone's
// boundaries the two can differ by a few seconds — an exact get misses, and a phone-tracked
// drive silently loses its roads/engine panels. The nearest row within a few minutes is the
// same drive; anything further away is a different one and must not be borrowed.
await idb.put('detail_trips', {
  id: 'L8000', start_ts: 8000, end_ts: 8600, _local: 1, distance_km: 2, path: '[[40,-83]]', stops: '[]',
  band_stopped: 0, band_local: 0, band_surface: 0, band_arterial: 0, band_highway: 0,
})
await idb.put('trip_extra', {
  start_ts: 8120, roads: JSON.stringify([{ name: 'OH-4', min: 9, mi: 6 }]),
  series: JSON.stringify([{ t: 0, mph: 30 }]), updated_ts: 3,
})
const t8 = await sync.tripLocal('L8000')
assert.deepEqual(t8.roads, [{ name: 'OH-4', min: 9, mi: 6 }], 'trip_extra 120s adrift still joins')
const s8 = await sync.tripSeriesLocal('L8000')
assert.equal(s8[0].mph, 30, 'and its series joins too')

await idb.put('detail_trips', {
  id: 'L9000', start_ts: 9000, end_ts: 9600, _local: 1, distance_km: 2, path: '[[40,-83]]', stops: '[]',
  band_stopped: 0, band_local: 0, band_surface: 0, band_arterial: 0, band_highway: 0,
})
await idb.put('trip_extra', { start_ts: 9400, roads: JSON.stringify([{ name: 'WRONG' }]), updated_ts: 4 })
const t9 = await sync.tripLocal('L9000')
assert.deepEqual(t9.roads, [], 'a trip_extra >300s away belongs to another drive and is ignored')

// A drive not in the replica throws (the view then shows "could not load drive").
await assert.rejects(() => sync.tripLocal(999), /not in local replica/)

console.log('✅ triplocal: tripLocal rebuilds /api/trips/{id} from the replica (stats+path+bands+layovers+mileage+roads/engine/pids from trip_extra); tripSeriesLocal serves the chart series from trip_extra or the device fix buffer; route-tag suggestion; throws when absent')
