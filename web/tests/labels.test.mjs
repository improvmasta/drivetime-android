// Golden test for lib/labels.js: the client's endpoint naming must reproduce
// backend/places.py exactly — endpoint_label(), nearest() (id + snap distance),
// trip_stops(), and short_address() — from the same replicated rows.
//
// This is what lets a drive render "Home → bankESB" with no server. Before `places`,
// `place_meta` and `geo_cache` were replicated, recentTripsLocal hardcoded
// start_label/dest_label to null and every drive showed its raw corridor until the
// server answered.
//
// Fixture: tests/fixtures/labels.golden.json — regenerate with
//   .venv/bin/python frontend/tests/gen-labels-fixture.py
//
// Run: `node tests/labels.test.mjs` (part of `npm test`).
import fs from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { makeLabeler, shortAddress, SNAP_KM, pyRound } from '../src/lib/labels.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const G = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'labels.golden.json'), 'utf8'))

const fails = []
const eq = (a, b, what) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) fails.push(`${what}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`)
}

if (SNAP_KM !== G.snap_km) fails.push(`SNAP_KM ${SNAP_KM} != ${G.snap_km}`)

const L = makeLabeler({
  places: G.tables.places,
  placeMeta: G.tables.place_meta,
  geoCache: G.tables.geo_cache,
})

// --- endpoint_label over every real drive endpoint + snap-radius edges
let named = 0
for (const c of G.endpoint_label) {
  const got = L.endpointLabel(c.lat, c.lon)
  eq(got, c.label, `endpointLabel(${c.lat},${c.lon})`)
  if (c.label) named++
}

// --- nearest(): same place id and the same rounded distance
for (const c of G.nearest) {
  const n = L.nearest(c.lat, c.lon)
  eq(n ? n.id : null, c.id, `nearest.id(${c.lat},${c.lon})`)
  eq(n ? n.label : null, c.label, `nearest.label(${c.lat},${c.lon})`)
  eq(n ? n.dist_km : null, c.dist_km, `nearest.dist_km(${c.lat},${c.lon})`)
}

// --- trip_stops() over real drive paths
for (const d of G.trip_stops) {
  eq(L.tripStops(d.path), d.stops, `tripStops(drive ${d.id})`)
}

// --- short_address() over awkward inputs
for (const c of G.short_address) {
  eq(shortAddress(c.in), c.out, `shortAddress(${JSON.stringify(c.in)})`)
}

// --- pyRound must match Python's half-to-even on exact ties (the geo-cache cell key)
eq(pyRound(0.0005, 3), 0.0, 'pyRound tie -> even (down)')
eq(pyRound(0.0015, 3), 0.002, 'pyRound tie -> even (up)')
eq(pyRound(-0.0005, 3), -0.0, 'pyRound negative tie')
eq(pyRound(42.1234, 3), 42.123, 'pyRound ordinary')
eq(pyRound(-72.7687, 4), -72.7687, 'pyRound negative ordinary')

if (fails.length) {
  console.error(`❌ labels: ${fails.length} mismatch(es)`)
  for (const f of fails.slice(0, 20)) console.error('  ' + f)
  process.exit(1)
}
console.log(
  `✅ labels: endpoint_label matches places.py on ${G.endpoint_label.length} coords ` +
    `(${named} named), nearest + trip_stops on ${G.trip_stops.length} drives, ` +
    `short_address on ${G.short_address.length} cases`
)
