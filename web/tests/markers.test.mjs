// markers.js: name inheritance and the CRUD that feeds the outbox (MARKERS.md §2, §4).
//
// Inheritance is the reason marker labels are worth typing at all: stamp the same job site
// next week and it arrives already named. Its scope is ALL markers across ALL drives, at
// 50-yard resolution, and it is LOCAL — it must work with the radio off.
//
// api.js is a static ESM import inside markers.js/sync.js, so it's swapped with a loader
// hook, the same trick outbox.test.mjs uses.
//
// Run: `node tests/markers.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import { register } from 'node:module'

const calls = []
globalThis.__api = new Proxy({}, {
  get: (_, name) => (...args) => {
    calls.push({ name, args })
    return Promise.resolve({ ok: true })
  },
})
globalThis.__get = () => Promise.reject(new Error('offline'))

// Marker naming is ON-DEVICE now (geonames.js): Nominatim for the address, Overpass for the
// intersection. Mock the network layer they share; null → a failed lookup (nothing named).
let nominatimResponse = null // the jsonv2 reverse body, or null
let overpassResponse = null // the Overpass elements body, or null
globalThis.fetch = async (url) => {
  const u = String(url)
  if (u.includes('nominatim')) {
    return nominatimResponse
      ? { ok: true, json: async () => nominatimResponse }
      : { ok: false, status: 503 }
  }
  if (u.includes('overpass')) {
    return overpassResponse
      ? { ok: true, json: async () => overpassResponse }
      : { ok: false, status: 503 }
  }
  throw new Error('unexpected fetch ' + u)
}
// An Overpass body whose only junction sits AT (lat,lon): two named ways sharing node 1.
const junctionAt = (lat, lon, a, b) => ({
  elements: [
    { type: 'node', id: 1, lat, lon },
    { type: 'way', id: 11, tags: { name: a }, nodes: [1] },
    { type: 'way', id: 12, tags: { name: b }, nodes: [1] },
  ],
})
let SERVER = false
globalThis.__hasServer = () => SERVER
register(
  'data:text/javascript,' +
    encodeURIComponent(`
  export async function resolve(spec, ctx, next){
    const r = await next(spec, ctx);
    if (r.url.endsWith('/lib/api.js')) return { ...r, url:'mock:api', format:'module', shortCircuit:true };
    return r;
  }
  export async function load(url, ctx, next){
    if (url === 'mock:api') return { format:'module', shortCircuit:true,
      source:'export const api = globalThis.__api; export const get = globalThis.__get; export const hasServer = () => globalThis.__hasServer(); export const syncPullEnabled = () => hasServer();' };
    return next(url, ctx);
  }`),
  import.meta.url,
)

const idb = await import('../src/lib/idb.js')
const { createMarker, updateMarker, deleteMarker, markersFor, markersSince, inheritLabel, previewMarker } =
  await import('../src/lib/markers.js')

const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }
const settle = () => new Promise((r) => setTimeout(r, 5))

const T0 = 1_700_000_000
// 50 yards ≈ 45.72 m. At this latitude 0.0001° lat ≈ 11.1 m.
const LAT = 40.0
const near = (m) => LAT + m / 111_320 // metres north

// ---- 1. a fresh marker is unnamed, and offline it still lands + queues ----
{
  const m = await createMarker({ ts: T0 + 10, lat: LAT, lon: -83, origin: 'live' })
  ok(m.label === null && m.label_src === null, 'a marker in virgin territory has no name')
  ok(m.origin === 'live' && Number.isInteger(m.ts), 'origin + whole-second ts')
  ok((await idb.getAll('markers')).length === 1, 'stored locally first — the phone owns it')
  ok((await idb.getAll('outbox')).some((o) => o.kind === 'markerCreate'), 'and queued for the server')
  await settle()
  ok((await idb.get('markers', m.id)).label === null, 'failed lookups leave it unnamed — no gate')
}

// ---- 2. name it, and the next marker at that spot inherits the name ----
{
  const [first] = await idb.getAll('markers')
  await updateMarker(first.id, { label: 'Kowalski job site', label_src: 'user' })

  // 30 m away — inside the 50-yard rule, so a new mark there IS that place
  const second = await createMarker({ ts: T0 + 20, lat: near(30), lon: -83, origin: 'live' })
  ok(second.label === 'Kowalski job site', 'a marker 30 m away inherits the name')
  ok(second.label_src === 'inherited', 'and is flagged as inherited, not user-typed')

  ok((await inheritLabel({ lat: near(80), lon: -83 })) === null,
    'a marker 80 m away inherits nothing — that is a different place')
}

// ---- 3. inheritance reaches ACROSS DRIVES, which is the entire point ----
{
  // a marker a week later, at the same site — a completely different drive
  const later = await createMarker({ ts: T0 + 7 * 86400, lat: near(20), lon: -83, origin: 'live' })
  ok(later.label === 'Kowalski job site', 'next week, same site, already named')
  ok(later.label_src === 'inherited', 'inherited, not geocoded')
  await settle()
  ok((await idb.get('markers', later.id)).label_src === 'inherited',
    'an inherited marker never re-geocodes over itself')
}

// ---- 4. markersFor resolves a drive by ts RANGE, never a stored drive key ----
{
  const marks = await markersFor({ start_ts: T0, end_ts: T0 + 3600 })
  ok(marks.length === 2, `the first drive spans its own 2 markers, got ${marks.length}`)
  ok(marks[0].ts <= marks[1].ts, 'oldest first')
  ok((await markersFor({ start_ts: T0 + 7 * 86400 - 60, end_ts: T0 + 7 * 86400 + 60 })).length === 1,
    "next week's drive spans only its own")
  ok((await markersFor({ start_ts: 1, end_ts: 2 })).length === 0, 'a drive spanning nothing owns nothing')
  ok((await markersSince(T0 + 7 * 86400)).length === 1, 'markersSince: a drive in progress has no end')
  ok((await markersFor(null)).length === 0, 'no trip → no markers, no throw')
}

// ---- 5. an UNINHERITED marker is enriched on-device — and never blocks on it ----
{
  SERVER = true
  nominatimResponse = { name: null, type: 'house', address: { house_number: '412', road: 'Main St' } }
  overpassResponse = junctionAt(41.5, -84, 'Main St', 'Elm St')
  const far = await createMarker({ ts: T0 + 500, lat: 41.5, lon: -84, origin: 'detail' })
  ok(far.label === null, 'createMarker returns immediately, unnamed — enrichment never gates a mark')
  await settle()
  const stored = await idb.get('markers', far.id)
  ok(stored.label === 'Main St & Elm St', 'the geocoded name lands afterwards')
  ok(stored.label_src === 'geocode', 'flagged geocode')
  ok(stored.intersection === 'Main St & Elm St' && stored.address === '412 Main St', 'both fields kept')
}

// ---- 6. a user's own name is never overwritten by geocoding ----
{
  const far = (await idb.getAll('markers')).find((m) => m.origin === 'detail')
  await updateMarker(far.id, { label: 'Depot', label_src: 'user' })
  calls.length = 0
  nominatimResponse = { name: null, type: 'house', address: { house_number: '1', road: 'Somewhere Else' } }
  // a second marker at the same spot inherits 'Depot' rather than re-geocoding
  const twin = await createMarker({ ts: T0 + 600, lat: 41.5, lon: -84, origin: 'detail' })
  await settle()
  ok(twin.label === 'Depot', 'the name the driver typed wins over the map')
  ok((await idb.get('markers', twin.id)).label === 'Depot', 'and geocoding never overwrote it')
}

// ---- 6b. previewMarker: the create dialog's defaults, before a marker exists ----
{
  // near the 'Depot' cluster (41.5,-84): inheritance wins and stores nothing new
  const beforeN = (await idb.getAll('markers')).length
  const near = await previewMarker({ lat: 41.5, lon: -84 })
  ok(near.label === 'Depot' && near.label_src === 'inherited', 'preview inherits a nearby name')
  ok((await idb.getAll('markers')).length === beforeN, 'preview stores NOTHING — it only guesses')

  // virgin coordinate: no inheritance, so the geocoder supplies the address as the default name
  nominatimResponse = { name: null, type: 'house', address: { house_number: '9', road: 'Oak Ave' } }
  overpassResponse = junctionAt(44.0, -85, 'Oak Ave', '2nd St')
  const fresh = await previewMarker({ lat: 44.0, lon: -85 })
  ok(fresh.label === '9 Oak Ave' && fresh.address === '9 Oak Ave', 'preview defaults the name to the geocoded address')
  ok(fresh.intersection === 'Oak Ave & 2nd St', 'and carries the intersection as the name fallback')
}

// ---- 6c. create with explicit fields (the dialog's Save): user fields win, no geocode ----
{
  calls.length = 0
  nominatimResponse = { name: 'Ignored', type: 'shop', address: { road: 'Ignored' } }
  const m = await createMarker({
    ts: T0 + 700, lat: 44.0, lon: -85, origin: 'detail',
    fields: { label: 'Site B', address: '9 Oak Ave', intersection: 'Oak Ave & 2nd St', label_src: 'user' },
  })
  await settle()
  const stored = await idb.get('markers', m.id)
  ok(stored.label === 'Site B' && stored.address === '9 Oak Ave', 'the saved fields are what land')
  ok(stored.label_src === 'user', 'a saved marker is a user label')
  ok(!calls.some((c) => c.name === 'markerLabel'), 'a user-named create never geocodes over itself')
}

// ---- 7. delete removes it locally and queues the server delete ----
{
  const before = (await idb.getAll('markers')).length
  const [victim] = await idb.getAll('markers')
  await deleteMarker(victim.id)
  ok((await idb.getAll('markers')).length === before - 1, 'gone locally, immediately')
  ok(calls.some((c) => c.name === 'deleteMarker' && c.args[0] === victim.id) ||
     (await idb.getAll('outbox')).some((o) => o.kind === 'markerDelete'),
    'and the server is told (now, or on reconnect)')
}

if (fails.length) {
  console.error('❌ markers failures:')
  for (const f of fails) console.error('   ' + f)
  process.exit(1)
}
console.log('✅ markers: 50-yd name inheritance across drives (local, offline), ts-range drive resolution, geocode enriches but never blocks or overwrites a user label')
process.exit(0)
