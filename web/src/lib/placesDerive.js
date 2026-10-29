// Places, derived on the device from the drives you actually took (not the retired
// Google-Timeline `places`/`drives` tables the tab used to read — which left it empty with
// every visit count stuck at 0 on a phone-primary install).
//
// A "place" here is a spot your drives start or end at. We take every drive's two endpoints,
// snap each to a place you've already named (within SNAP_KM), and cluster the leftovers into
// new *derived* places — so everywhere you go shows up, named or not, with a REAL visit count.
// Naming or tagging a derived place materializes a real `places` row (via savePlaceLabel / a
// place-condition rule keyed by the centroid); until then it needs no server and no row.
//
// Pure + golden-tested (tests/placesDerive.test.mjs) like labels.js / localmileage.js: the
// core `derivePlaces()` takes the raw replica arrays and returns the list the view renders.

import { dedupPreferLocal } from './localseg.js'
import { pathEnds } from './localmileage.js'
import { haversineKm } from './segment.js'
import { SNAP_KM, effectiveLabel, isNamed, shortAddress } from './labels.js'
import { parseConditions } from './tagrules.js'

// Two endpoints farther apart than this are different places; nearer, the same one. Matches the
// display-snap radius labels.js names an endpoint by, so the tab agrees with the Drives list.
const CLUSTER_KM = SNAP_KM

const parseCandidates = (c) => {
  if (!c) return []
  if (Array.isArray(c)) return c
  try { return JSON.parse(c) || [] } catch (e) { return [] }
}

/** A stable id for a derived (un-materialized) place — its centroid, rounded. Stable across
 *  renders so the list keys and the open-editor row survive a reload. */
const derivedId = (lat, lon) => `d:${lat.toFixed(5)},${lon.toFixed(5)}`

/** The enabled place-condition rules, parsed + ordered so the first match wins (the same order
 *  the auto-tag engine applies them in). Each entry keeps the tag + role for the row chip. */
function placeRulesOf(rules) {
  return (rules || [])
    .filter((r) => r && r.enabled && r.tag_id != null)
    .map((r) => ({ id: r.id, tag_id: r.tag_id, sort: r.sort ?? 0, name: r.name, place: parseConditions(r.conditions).place }))
    .filter((r) => r.place)
    .sort((a, b) => a.sort - b.sort || String(a.id).localeCompare(String(b.id)))
}

/**
 * Derive the Places list from the replica.
 *   drives     — detail_trips rows (raw, with `path`)
 *   places     — the `places` table (named snap targets)
 *   placeMeta  — the `place_meta` overlay (labels, addresses, geocode)
 *   geoCache   — reverse-geocode cells, keyed by rounded coord (names an unsnapped cluster)
 *   rules      — tag_rules, to show which place a drive-tag rule already covers
 * Returns one object per place: { id, place_id, lat, lon, label, unnamed, name, category,
 *   address, candidates, user_label, geo_source, visits, lastVisit, rule }.
 */
export function derivePlaces({ drives = [], places = [], placeMeta = [], geoCache = [], rules = [] } = {}) {
  const metaById = new Map(placeMeta.map((m) => [m.place_id, m]))
  const geoByCell = new Map(geoCache.map((g) => [`${g.lat_r}|${g.lon_r}`, g]))
  const rulesForPlace = placeRulesOf(rules)

  // Every real place seeds an accumulator, so a place you named but haven't driven to lately
  // still shows (with 0 visits) rather than vanishing. Derived clusters are added as we go.
  const acc = new Map() // id → { id, place_id, lat, lon, seedLat, seedLon, visits, lastVisit }
  for (const p of places) {
    acc.set(p.id, { id: p.id, place_id: p.id, lat: p.lat, lon: p.lon, seedLat: p.lat, seedLon: p.lon, visits: 0, lastVisit: 0 })
  }

  // A drive's endpoint, with the drive's start_ts so a place can carry its most-recent visit.
  const endpoints = []
  for (const d of dedupPreferLocal(drives)) {
    const ends = pathEnds(d.path)
    if (!ends.length) continue
    const ts = d.start_ts || 0
    const a = ends[0]
    const b = ends[ends.length - 1]
    if (a && a.length >= 2) endpoints.push({ lat: a[0], lon: a[1], ts })
    if (b && b.length >= 2 && b !== a) endpoints.push({ lat: b[0], lon: b[1], ts })
  }
  // Deterministic clustering: sort endpoints so greedy assignment doesn't depend on drive order.
  endpoints.sort((x, y) => x.lat - y.lat || x.lon - y.lon || x.ts - y.ts)

  const realPlaces = places.slice()
  const derived = [] // { id, lat, lon, sumLat, sumLon, n, visits, lastVisit }

  const nearestReal = (lat, lon) => {
    let best = null
    let bestd = CLUSTER_KM
    for (const p of realPlaces) {
      const dkm = haversineKm(lat, lon, p.lat, p.lon)
      if (dkm < bestd) { best = p; bestd = dkm }
    }
    return best
  }
  const nearestDerived = (lat, lon) => {
    let best = null
    let bestd = CLUSTER_KM
    for (const c of derived) {
      const dkm = haversineKm(lat, lon, c.lat, c.lon)
      if (dkm < bestd) { best = c; bestd = dkm }
    }
    return best
  }
  const bump = (a, ts) => { a.visits += 1; if (ts > a.lastVisit) a.lastVisit = ts }

  for (const e of endpoints) {
    const real = nearestReal(e.lat, e.lon)
    if (real) { bump(acc.get(real.id), e.ts); continue }
    let c = nearestDerived(e.lat, e.lon)
    if (!c) {
      c = { lat: e.lat, lon: e.lon, sumLat: 0, sumLon: 0, n: 0, visits: 0, lastVisit: 0 }
      derived.push(c)
    }
    c.sumLat += e.lat; c.sumLon += e.lon; c.n += 1
    c.lat = c.sumLat / c.n; c.lon = c.sumLon / c.n // running centroid
    bump(c, e.ts)
  }

  // The winning place-rule for a coordinate (first by priority whose place is within SNAP_KM).
  const ruleFor = (lat, lon) => {
    for (const r of rulesForPlace) {
      if (haversineKm(lat, lon, r.place.lat, r.place.lon) <= SNAP_KM) return { id: r.id, tag_id: r.tag_id, role: r.place.role }
    }
    return null
  }

  const out = []

  // Real places: label + address + candidates from the place row & its meta overlay.
  for (const p of realPlaces) {
    const a = acc.get(p.id)
    const m = metaById.get(p.id) || null
    const label = effectiveLabel(p.label, m)
    out.push({
      id: p.id, place_id: p.id, lat: p.lat, lon: p.lon,
      label, unnamed: !isNamed(label), name: m?.name ?? null, category: m?.category ?? null,
      address: m?.address ?? null, candidates: parseCandidates(m?.candidates),
      user_label: m?.user_label ?? null, geo_source: m?.geo_source ?? null,
      visits: a.visits, lastVisit: a.lastVisit, rule: ruleFor(p.lat, p.lon),
    })
  }

  // Derived clusters: name/address/candidates from the reverse-geocode cell if we have one.
  for (const c of derived) {
    const g = cellFor(geoByCell, c.lat, c.lon)
    const name = g?.name || null
    const addr = g?.address || null
    const label = name || shortAddress(addr)
    out.push({
      id: derivedId(c.lat, c.lon), place_id: null, lat: c.lat, lon: c.lon,
      label, unnamed: !isNamed(label), name, category: g?.category ?? null,
      address: addr, candidates: parseCandidates(g?.candidates),
      user_label: null, geo_source: g?.source ?? null,
      visits: c.visits, lastVisit: c.lastVisit, rule: ruleFor(c.lat, c.lon),
    })
  }

  return out
}

// The reverse-geocode cell nearest a coordinate. geo_cache is keyed on 3-decimal (~110 m) cells;
// a centroid can land a hair off the cell its endpoints hashed to, so we scan for the closest
// cached cell within a cell's width rather than demanding an exact key hit.
function cellFor(geoByCell, lat, lon) {
  let best = null
  let bestd = 0.16 // ~1.5 cells; beyond that the cell isn't really "here"
  for (const g of geoByCell.values()) {
    const dkm = haversineKm(lat, lon, g.lat_r, g.lon_r)
    if (dkm < bestd) { best = g; bestd = dkm }
  }
  return best
}
