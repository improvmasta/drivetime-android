// Unit tests for lib/placesDerive.js — the on-device Places list. Pure, no IndexedDB, same
// self-contained harness as tagrules.test.mjs. (Phone-only feature, so a unit test, not a
// Python-parity golden.)
import { derivePlaces } from '../src/lib/placesDerive.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`)

// A drive with a two-point path start→end.
const drive = (start_ts, a, b) => ({ start_ts, path: JSON.stringify([a, b]) })
const OFFICE = [42.100, -72.600]
const HOME = [42.500, -72.600] // ~44 km north of the office
const SHOP = [43.000, -71.000] // somewhere else entirely

// A named place at the office; nothing named at home or the shop.
const places = [{ id: 1, lat: OFFICE[0], lon: OFFICE[1], label: 'place_1' }]
const placeMeta = [{ place_id: 1, user_label: 'Office', address: '1 Main St, Holyoke, MA', geo_source: 'user', candidates: '[]' }]

// ---- visits are counted from real drive endpoints, snapped to the named place ----
{
  const drives = [
    drive(100, HOME, OFFICE),   // → office (end)
    drive(200, OFFICE, HOME),   // → office (start)
    drive(300, HOME, OFFICE),   // → office (end)
    drive(400, SHOP, SHOP),     // shop cluster ×2 endpoints
  ]
  const out = derivePlaces({ drives, places, placeMeta, geoCache: [], rules: [] })
  const office = out.find((p) => p.place_id === 1)
  ok(office, 'office place present')
  eq(office.label, 'Office', 'office shows its user label')
  eq(office.unnamed, false, 'office is named')
  eq(office.visits, 3, 'office counted 3 endpoint visits (2 ends + 1 start)')
  eq(office.lastVisit, 300, 'office lastVisit is the newest touching drive')

  // HOME is also an unnamed place you drive to (3 endpoints) — pick the SHOP cluster by location.
  const shop = out.find((p) => p.place_id === null && Math.abs(p.lat - SHOP[0]) < 0.01)
  ok(shop, 'unnamed shop cluster derived from drive endpoints')
  eq(shop.visits, 2, 'shop counted both of drive 400s endpoints')
  eq(shop.unnamed, true, 'shop has no name yet')
  eq(shop.label, null, 'unnamed derived place has a null label')
  ok(String(shop.id).startsWith('d:'), 'derived place gets a stable d: id')
  const home = out.find((p) => p.place_id === null && Math.abs(p.lat - HOME[0]) < 0.01)
  eq(home.visits, 3, 'HOME is its own unnamed derived place (2 starts + 1 end)')
}

// ---- a named place with no recent drives still appears (0 visits), not vanished ----
{
  const out = derivePlaces({ drives: [], places, placeMeta, geoCache: [], rules: [] })
  eq(out.length, 1, 'the named place survives with no drives')
  eq(out[0].visits, 0, 'and reads 0 visits, honestly')
}

// ---- a derived cluster is named from the reverse-geocode cell when one exists ----
{
  const geoCache = [{ lat_r: 43.000, lon_r: -71.000, name: 'Aldi', category: 'supermarket', address: '5 Elm St, Chicopee, MA', candidates: '[]', source: 'tomtom' }]
  const drives = [drive(100, SHOP, SHOP)]
  const out = derivePlaces({ drives, places: [], placeMeta: [], geoCache, rules: [] })
  const shop = out[0]
  eq(shop.label, 'Aldi', 'derived cluster inherits the geocoded business name')
  eq(shop.unnamed, false, 'a geocoded derived place is named')
  eq(shop.category, 'supermarket', 'and carries its category')
}

// ---- a place-condition rule attaches its tag to the matching place row ----
{
  const rules = [
    { id: 'r1', enabled: 1, sort: 0, tag_id: 7, conditions: JSON.stringify({ place: { lat: OFFICE[0], lon: OFFICE[1], role: 'either' } }) },
    { id: 'r2', enabled: 0, sort: 1, tag_id: 9, conditions: JSON.stringify({ place: { lat: OFFICE[0], lon: OFFICE[1] } }) }, // disabled → ignored
  ]
  const out = derivePlaces({ drives: [drive(100, HOME, OFFICE)], places, placeMeta, geoCache: [], rules })
  const office = out.find((p) => p.place_id === 1)
  eq(office.rule, { id: 'r1', tag_id: 7, role: 'either' }, 'the enabled place rule tags the office; the disabled one is ignored')
  const home = out.find((p) => p.place_id === null)
  eq(home.rule, null, 'a place with no covering rule has rule=null')
}

if (fails.length) {
  console.error('❌ placesDerive:\n' + fails.map((f) => '  - ' + f).join('\n'))
  process.exit(1)
}
console.log('✅ placesDerive: on-device places, visits, clustering, geocode + rule attach')
