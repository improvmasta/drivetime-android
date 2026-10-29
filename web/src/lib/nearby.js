// Nearby-places lookup, ON THE PHONE — a keyless POI search so "name this place" works with
// no server. The server's TomTom path (geocode.py) is higher quality but runs on the owner's
// box with the owner's key; a standalone install has neither, so without this the label
// editor's candidate list is simply empty. OpenStreetMap's Overpass API needs no key, is free,
// sends CORS headers (so the WebView can call it directly), and returns named POIs around a
// point — a real candidate list. Used as an on-demand enrichment in the label editor; when a
// server IS connected its candidates merge in alongside these.
//
// The parser (`parseNearby`) is pure and golden-tested (tests/nearby.test.mjs); `fetchNearby`
// is the thin network wrapper and never throws into the caller (a failure → an empty list).

import { haversineKm } from './segment.js'

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter'
// Wide on purpose, matching the server (geocode.py): a big-box store's mapped point sits deep
// past its parking lot, so a storefront-sized radius would miss the destination you drove to.
const RADIUS_M = 250
const MAX = 8

// The OSM tags that mark something a person would call "a place" (a name alone isn't enough —
// a named road or a named bench is not a destination). Kept broad so shops, food, services,
// and civic POIs all surface.
const POI_KEYS = ['shop', 'amenity', 'leisure', 'tourism', 'office', 'healthcare']

/** A compact street/town address from OSM `addr:*` tags, or null. */
function tagAddress(t) {
  const parts = []
  const street = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ')
  if (street) parts.push(street)
  const town = t['addr:city'] || t['addr:town'] || t['addr:village'] || t['addr:suburb']
  if (town) parts.push(town)
  if (t['addr:state']) parts.push(t['addr:state'])
  return parts.join(', ') || null
}

/** A readable category from whichever POI tag matched (`shop=supermarket` → "supermarket"). */
function tagCategory(t) {
  for (const k of POI_KEYS) {
    if (t[k] && t[k] !== 'yes') return String(t[k]).replace(/_/g, ' ')
  }
  return null
}

/**
 * Pure: turn an Overpass response into candidates shaped like geocode.reverse's
 * ({name, category, address, dist_m}), nearest first, de-duplicated by name. `lat`/`lon` is
 * the query point (a drive's endpoint) so each POI's distance is measured from where you stopped.
 */
export function parseNearby(data, lat, lon, max = MAX) {
  const els = (data && data.elements) || []
  const byName = new Map()
  for (const e of els) {
    const t = e.tags || {}
    const name = t.name
    if (!name) continue
    // `out center` gives ways/relations a representative point; nodes carry their own.
    const plat = e.lat != null ? e.lat : e.center && e.center.lat
    const plon = e.lon != null ? e.lon : e.center && e.center.lon
    if (plat == null || plon == null) continue
    if (!POI_KEYS.some((k) => t[k])) continue
    const cand = {
      name,
      category: tagCategory(t),
      address: tagAddress(t),
      dist_m: Math.round(haversineKm(lat, lon, plat, plon) * 1000),
    }
    // Keep the nearest instance of a repeated name (a chain mapped as both a node and a way).
    const key = name.toLowerCase()
    const prev = byName.get(key)
    if (!prev || cand.dist_m < prev.dist_m) byName.set(key, cand)
  }
  return [...byName.values()].sort((a, b) => a.dist_m - b.dist_m).slice(0, max)
}

/** The Overpass QL for named POIs within `radius` of a point. `nwr` = nodes + ways + relations;
 *  `out center tags` gives ways/relations a centroid without their full geometry. */
export function nearbyQuery(lat, lon, radius = RADIUS_M) {
  const clauses = POI_KEYS.map((k) => `nwr(around:${radius},${lat},${lon})[name][${k}];`).join('')
  return `[out:json][timeout:20];(${clauses});out center tags 60;`
}

/**
 * Fetch named POIs around a coordinate from Overpass. Never throws — a network/parse failure
 * (offline, rate-limited, timeout) resolves to `[]`, so the caller just shows no extra
 * candidates. `signal` lets the caller abort (e.g. the editor closed).
 */
export async function fetchNearby(lat, lon, { radius = RADIUS_M, max = MAX, signal } = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return []
  const ctrl = signal ? null : new AbortController()
  const to = ctrl ? setTimeout(() => ctrl.abort(), 15000) : null
  try {
    const res = await fetch(OVERPASS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: nearbyQuery(lat, lon, radius),
      signal: signal || (ctrl && ctrl.signal),
    })
    if (!res.ok) return []
    return parseNearby(await res.json(), lat, lon, max)
  } catch (e) {
    return []
  } finally {
    if (to) clearTimeout(to)
  }
}
