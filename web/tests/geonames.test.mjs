// Unit test for lib/geonames.js parseOsm() — the client's Nominatim response shaping must
// match backend/geocode.py `_osm()` rule-for-rule (short address composition, the town
// fallback chain, bare-numeric names dropped, display_name as the last resort, null when
// nothing is labelable), because the row it produces feeds the same labels.js read path a
// server-written geo_cache cell does.
//
// Run: `node tests/geonames.test.mjs` (part of `npm test`).
import { parseOsm, cellKey } from '../src/lib/geonames.js'
import { pyRound } from '../src/lib/labels.js'

const fails = []
const eq = (a, b, what) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) fails.push(`${what}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`)
}

// A POI answer: name + category adopted, short address = "house_number road, town".
{
  const g = parseOsm({
    name: 'Aldi', type: 'supermarket', display_name: 'Aldi, 123, Main Street, Holyoke, USA',
    address: { house_number: '123', road: 'Main Street', city: 'Holyoke' },
  })
  eq(g.name, 'Aldi', 'poi name')
  eq(g.category, 'supermarket', 'poi category')
  eq(g.address, '123 Main Street, Holyoke', 'poi short address')
  eq(g.source, 'osm', 'source')
  eq(g.candidates, [{ name: 'Aldi', category: 'supermarket', dist_m: null, address: '123 Main Street, Holyoke' }], 'single candidate')
}

// A bare house number is not a name (geocode.py:110) — unnamed, address survives.
{
  const g = parseOsm({ name: '204', type: 'house', address: { house_number: '204', road: 'Elm St', town: 'Granby' } })
  eq(g.name, null, 'numeric name dropped')
  eq(g.address, '204 Elm St, Granby', 'address kept')
}

// Town fallback chain: city → town → village → suburb → county.
{
  const g = parseOsm({ address: { road: 'River Rd', village: 'Leeds' } })
  eq(g.address, 'River Rd, Leeds', 'village as town')
  const h = parseOsm({ address: { road: 'River Rd', county: 'Hampshire County' } })
  eq(h.address, 'River Rd, Hampshire County', 'county as last town fallback')
}

// No structured address at all → display_name is the fallback; `category` key when no `type`.
{
  const g = parseOsm({ category: 'highway', display_name: 'I-91, Massachusetts, USA' })
  eq(g.address, 'I-91, Massachusetts, USA', 'display_name fallback')
  eq(g.category, 'highway', 'category key fallback')
}

// Nothing labelable → null (and so nothing is cached — no negative cells, like the server).
{
  eq(parseOsm({}), null, 'empty answer → null')
  eq(parseOsm(null), null, 'null answer → null')
  eq(parseOsm('nope'), null, 'non-object → null')
}

// The cell key matches how labels.js geoAt() reads (pyRound to 3 decimals, "|" join).
{
  eq(cellKey(42.1234567, -72.6543), `${pyRound(42.1234567, 3)}|${pyRound(-72.6543, 3)}`, 'cell key shape')
  eq(cellKey(42.1234567, -72.6543), '42.123|-72.654', 'cell key value')
}

if (fails.length) {
  console.error(`geonames: ${fails.length} failure(s)`)
  for (const f of fails) console.error('  ' + f)
  process.exit(1)
}
console.log('geonames: parseOsm + cellKey match geocode.py/_osm semantics')
