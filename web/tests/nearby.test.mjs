// Unit tests for lib/nearby.js's pure parser — turning an Overpass response into the
// candidate shape the label editor uses. Same self-contained harness as tagrules.test.mjs.
import { parseNearby, nearbyQuery } from '../src/lib/nearby.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`)

const LAT = 42.100, LON = -72.600

// A representative Overpass payload: a big supermarket mapped as a WAY (only a `center`), a
// small node POI, a named-but-untagged thing (a road — must be dropped), and a duplicate.
const data = {
  elements: [
    { type: 'way', id: 1, center: { lat: 42.1008, lon: -72.6002 }, tags: { name: 'Big Y World Class Market', shop: 'supermarket', 'addr:housenumber': '100', 'addr:street': 'Main St', 'addr:city': 'Holyoke', 'addr:state': 'MA' } },
    { type: 'node', id: 2, lat: 42.1001, lon: -72.6001, tags: { name: 'Dunkin', amenity: 'cafe' } },
    { type: 'way', id: 3, center: { lat: 42.1005, lon: -72.6000 }, tags: { name: 'Main Street', highway: 'residential' } }, // no POI key → dropped
    { type: 'node', id: 4, lat: 42.2000, lon: -72.6000, tags: { name: 'Dunkin', amenity: 'cafe' } }, // farther duplicate → dropped in favour of #2
    { type: 'node', id: 5, lat: 42.1002, lon: -72.6002, tags: { shop: 'convenience' } }, // no name → dropped
  ],
}

const cands = parseNearby(data, LAT, LON)

// the road and the nameless shop are gone; the supermarket + one Dunkin remain
eq(cands.map((c) => c.name), ['Dunkin', 'Big Y World Class Market'], 'only named POIs, nearest first, road dropped')
ok(cands.length === 2, 'the farther duplicate Dunkin is de-duped away')

const bigy = cands.find((c) => c.name.startsWith('Big Y'))
eq(bigy.category, 'supermarket', 'category comes from the shop tag')
eq(bigy.address, '100 Main St, Holyoke, MA', 'address is assembled from addr:* tags')
ok(bigy.dist_m > 0 && bigy.dist_m < 200, 'a way POI gets a distance from its center')

const dunkin = cands.find((c) => c.name === 'Dunkin')
ok(dunkin.dist_m < bigy.dist_m, 'the nearer node sorts above the farther way')
eq(dunkin.address, null, 'a POI with no addr tags has a null address')

// robustness
eq(parseNearby(null, LAT, LON), [], 'null response → []')
eq(parseNearby({ elements: [] }, LAT, LON), [], 'empty response → []')
eq(parseNearby({ elements: [{ type: 'node', id: 9, tags: { name: 'X', shop: 'y' } }] }, LAT, LON), [], 'a POI with no coordinates is skipped')
ok(parseNearby({ elements: Array.from({ length: 30 }, (_, i) => ({ type: 'node', id: i, lat: 42.1 + i * 1e-4, lon: -72.6, tags: { name: 'P' + i, shop: 'x' } })) }, LAT, LON).length === 8, 'capped at 8 candidates')

// the query targets each POI key around the point
{
  const q = nearbyQuery(LAT, LON)
  ok(q.includes(`nwr(around:250,${LAT},${LON})[name][shop]`), 'query asks Overpass for named shops around the point')
  ok(q.includes('out center tags'), 'query requests centers so ways/relations get a point')
}

if (fails.length) {
  console.error('❌ nearby:\n' + fails.map((f) => '  - ' + f).join('\n'))
  process.exit(1)
}
console.log('✅ nearby: Overpass POIs parsed, filtered, de-duped, distance-sorted, capped')
