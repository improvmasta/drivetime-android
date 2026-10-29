// Address → coordinate, for the manual-drive form (manual.js).
//
// Everything else in the app names a coordinate the user ALREADY drove to (labels.js does it
// offline, from replicated places + caches). This is the one place that has to go the other way:
// the user types "88 Main St, Springfield" for a drive the phone never tracked, and we need a
// lat/lon — because every downstream feature (the map, the endpoint labels, the CSV's From/To,
// the route-default tag suggestion) is derived from the path's two endpoints and nothing else.
//
// ## Why not just use the server's TomTom key
//
// Because most users won't have a server. drivetime is phone-primary and server-optional, so a
// feature that only works with a server is a feature most users don't have. The key also can't
// be shipped in the APK: anyone can extract it from an installed app, the quota is shared across
// every user, and the bill lands on us.
//
// So the providers are TIERED, cheapest-and-most-available first:
//
//   1. SAVED PLACES — offline, instant, free, and usually right. The driver's own history: home,
//      the yard, the customers he's already been to. No network at all. Tried first, always.
//   2. PHOTON (photon.komoot.io) — free, keyless, and explicitly built for search-as-you-type.
//      This is what makes autocomplete work for a standalone user with no server and no key.
//   3. NOMINATIM — free, keyless, the OSM fallback the backend already leans on. Its usage
//      policy FORBIDS per-keystroke autocomplete, so it is only ever called on an explicit
//      submit (the `search()` path), never from the typeahead. Do not wire it into `suggest()`.
//   4. THE SERVER — if one is configured, `/api/geo/search` proxies TomTom (better US address
//      coverage, and the key stays server-side where it can't be extracted).
//
// Both public services are fair-use, ~1 req/sec, no uptime guarantee. So: a 350 ms debounce and
// a 3-character floor in the caller, and an in-memory cache here — a form where the user tweaks
// one character of a query must not re-ask the network for an answer it already has.

import { getAll } from './idb.js'
import { api, hasServer } from './api.js'
import { makeLabeler, effectiveLabel, isNamed } from './labels.js'
import { haversineKm } from './segment.js'

const PHOTON = 'https://photon.komoot.io/api'
const NOMINATIM = 'https://nominatim.openstreetmap.org/search'
// Nominatim's policy requires a real, identifying User-Agent/Referer. A browser sets Referer for
// us and forbids setting User-Agent from script, so the honest identification we CAN make is this
// — sent where the API allows it, and the Referer carries the rest.
const CONTACT = 'drivetime (self-hosted personal mileage log)'

/** A suggestion, whatever produced it. `src` drives the little tag in the dropdown, so the user
 *  can see that "Home" came from his own places and "88 Main St" came from a map service. */
const hit = (label, sub, lat, lon, src) => ({ label, sub, lat, lon, src })

const cache = new Map()
const CACHE_MAX = 200
function cached(key, fn) {
  if (cache.has(key)) return Promise.resolve(cache.get(key))
  return fn().then((v) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value)
    cache.set(key, v)
    return v
  })
}

/** The user's own places, matched on the label he gave them. Offline, and the best answer he can
 *  get: these are the spots he actually drives to, already named the way he thinks of them. */
async function fromPlaces(q) {
  const [places, placeMeta] = await Promise.all([getAll('places'), getAll('place_meta')])
  if (!places.length) return []
  const metaById = new Map(placeMeta.map((m) => [m.place_id, m]))
  const needle = q.toLowerCase()
  const out = []
  for (const p of places) {
    const m = metaById.get(p.id) || null
    // The label the user actually sees for this place: his own override, then the geocoded
    // name, then the raw label — and never a `place_N` stub (labels.js).
    const name = effectiveLabel(p.label, m)
    if (!isNamed(name)) continue
    const addr = m?.address || null
    if (!name.toLowerCase().includes(needle) && !addr?.toLowerCase().includes(needle)) continue
    out.push(hit(name, addr ? shortish(addr) : 'Saved place', p.lat, p.lon, 'place'))
    if (out.length >= 4) break
  }
  return out
}

/** A full geocoded address is too long for a dropdown row; the first three parts locate it. */
const shortish = (addr) => addr.split(',').slice(0, 3).join(',').trim()

/** Photon — free, keyless, built for typeahead. `near` biases results toward the user. */
async function fromPhoton(q, near) {
  let url = `${PHOTON}?q=${encodeURIComponent(q)}&limit=6`
  if (near) url += `&lat=${near.lat}&lon=${near.lon}`
  const r = await fetch(url, { headers: { Accept: 'application/json' } })
  if (!r.ok) throw new Error('photon ' + r.status)
  const data = await r.json()
  return (data.features || []).map((f) => {
    const p = f.properties || {}
    const [lon, lat] = f.geometry?.coordinates || []
    if (lat == null || lon == null) return null
    // Photon returns the components separately; the name is the POI/house, the rest is the
    // address that disambiguates two streets with the same name in different towns.
    const street = [p.housenumber, p.street].filter(Boolean).join(' ')
    const label = p.name || street || p.city || 'Unnamed'
    const sub = [street !== label ? street : null, p.city, p.state, p.postcode]
      .filter(Boolean).join(', ')
    return hit(label, sub, lat, lon, 'photon')
  }).filter(Boolean)
}

/** Nominatim — free, keyless. SUBMIT ONLY: its usage policy forbids autocomplete. */
async function fromNominatim(q, near) {
  let url = `${NOMINATIM}?format=jsonv2&limit=6&q=${encodeURIComponent(q)}&email=`
  if (near) url += `&viewbox=${near.lon - 0.5},${near.lat + 0.5},${near.lon + 0.5},${near.lat - 0.5}`
  const r = await fetch(url, { headers: { Accept: 'application/json', 'Accept-Language': 'en' } })
  if (!r.ok) throw new Error('nominatim ' + r.status)
  const data = await r.json()
  return (data || []).map((d) => {
    const name = d.display_name || ''
    const [head, ...tail] = name.split(',')
    return hit(head.trim(), tail.join(',').trim(), Number(d.lat), Number(d.lon), 'osm')
  })
}

/** The server's TomTom proxy, when there is a server. Best US address coverage of the three. */
async function fromServer(q, near) {
  const data = await api.geoSearch(q, near)
  return (data?.results || []).map((d) => hit(d.label, d.sub, d.lat, d.lon, 'tomtom'))
}

/**
 * Type-ahead suggestions. Places first (offline, free, his own), then ONE network provider.
 * Never calls Nominatim — see the header. Returns [] rather than throwing: a dead public
 * geocoder must degrade to "no suggestions", not break the form the user is filling in.
 */
export async function suggest(q, { near = null } = {}) {
  const query = (q || '').trim()
  if (query.length < 3) return []
  const local = await fromPlaces(query).catch(() => [])
  const key = `s|${query}|${near ? `${near.lat.toFixed(2)},${near.lon.toFixed(2)}` : ''}`
  const remote = await cached(key, () =>
    (hasServer() ? fromServer(query, near) : fromPhoton(query, near)).catch(() => [])
  ).catch(() => [])
  // The user's own places always outrank a map service's guess at the same spot.
  const seen = new Set(local.map((h) => cellKey(h)))
  return [...local, ...remote.filter((h) => !seen.has(cellKey(h)))].slice(0, 8)
}

/**
 * An explicit search (the user hit enter / tapped Search). Same as `suggest`, but Nominatim is
 * allowed here as the fallback — one deliberate request, which its policy permits, where a
 * per-keystroke stream would not.
 */
export async function search(q, { near = null } = {}) {
  const out = await suggest(q, { near })
  if (out.length) return out
  const query = (q || '').trim()
  if (query.length < 3) return []
  return cached(`n|${query}`, () => fromNominatim(query, near).catch(() => []))
}

/** Two hits at the same spot (~110 m) are the same answer from two providers. */
const cellKey = (h) => `${h.lat.toFixed(3)}|${h.lon.toFixed(3)}`

/** Whether address lookup can work at all right now. The form uses this to decide between the
 *  address box and the "pick a saved place / drop a pin" fallback. */
export const canGeocode = () => navigator.onLine !== false

/**
 * Where to centre a search, so "Main St" means the one in the user's town. Offline, and no GPS
 * fix requested — a form has no business turning the radio on.
 *
 * Derived from the endpoints of the most recent drives rather than from a `visits` count: the
 * replicated `places` rows don't carry one (the count lived on the retired `drives` table), so
 * ranking by it would just return whichever place happened to be first. The last place driven
 * to is a better guess anyway.
 */
export async function homeBias() {
  const places = await getAll('places')
  if (!places.length) return null
  const drives = await getAll('detail_trips')
  const recent = drives
    .filter((d) => d.start_ts != null)
    .sort((a, b) => b.start_ts - a.start_ts)
    .slice(0, 20)
  // Which known place those recent drives touched most often.
  const labeler = makeLabeler({ places, placeMeta: await getAll('place_meta') })
  const tally = new Map()
  for (const d of recent) {
    const ends = endpointsOf(d)
    for (const [lat, lon] of ends) {
      const p = labeler.nearest(lat, lon)
      if (!p) continue
      tally.set(p.id, (tally.get(p.id) || 0) + 1)
    }
  }
  if (tally.size) {
    const [bestId] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]
    const p = places.find((x) => x.id === bestId)
    if (p) return { lat: p.lat, lon: p.lon }
  }
  return { lat: places[0].lat, lon: places[0].lon }
}

/** The first and last coordinate of a drive's stored path, without parsing the whole thing. */
function endpointsOf(d) {
  try {
    const path = typeof d.path === 'string' ? JSON.parse(d.path) : d.path
    if (!path?.length) return []
    return path.length === 1 ? [path[0]] : [path[0], path[path.length - 1]]
  } catch (e) {
    return []
  }
}

/** Reverse: name a coordinate the user dropped a pin on. Offline-first — a known place wins, and
 *  with no network we simply show the coordinate rather than blocking the save. */
export async function nameForPoint(lat, lon) {
  const [places, placeMeta, geoCache] = await Promise.all([
    getAll('places'), getAll('place_meta'), getAll('geo_cache'),
  ])
  const labeler = makeLabeler({ places, placeMeta, geoCache })
  const snapped = labeler.endpointLabel?.(lat, lon)
  if (isNamed(snapped)) return snapped
  return `${lat.toFixed(4)}, ${lon.toFixed(4)}`
}

/** Distance between two picked endpoints — the sanity floor for a typed distance (manual.js). */
export { haversineKm }

/** Nominatim asks callers to identify themselves; exported so a future non-browser caller
 *  (a native fetch, a test harness) can set the header a browser won't let us set. */
export const NOMINATIM_CONTACT = CONTACT
