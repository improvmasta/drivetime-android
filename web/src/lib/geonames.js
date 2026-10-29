// Client-side reverse geocoding — the write path labels.js reads.
//
// The phone names its own drive endpoints, paired or not. A server only geocodes lazily
// (trip_stops runs when a drive is *viewed*), so waiting for its cells to sync down means a
// drive to anywhere new reads "— → —" until it's opened — and with NO server, forever. The
// phone calls OSM Nominatim directly (free, keyless — a couple of endpoints a day is well
// inside its courtesy limits) and writes the same row shape places.py's reverse_cached()
// writes, so makeLabeler()/endpointLabel() consume it unchanged. Paired coexistence is safe
// by construction: the sweep runs after the tick's down-sync (already-synced cells are
// skipped), and a server-written cell for the same pk supersedes on a later down-sync.
//
// Ports backend/geocode.py `_osm()` (the response → {name, category, address} shaping) and
// backend/places.py `reverse_cached()` (the ~110 m cell key + qlat/qlon proximity anchor).
// parseOsm is golden-style tested in tests/geonames.test.mjs.

import * as idb from './idb.js'
import { isNamed, makeLabeler, pyRound } from './labels.js'
import { pathEnds } from './localmileage.js'
import { dedupPreferLocal } from './localseg.js'
import { haversineKm } from './segment.js'

const NOMINATIM = 'https://nominatim.openstreetmap.org/reverse'
// Only successful lookups are cached (mirroring reverse_cached — no negative cells), so a
// failed/empty answer needs its own retry floor or every tick re-asks Nominatim for the
// same unnameable parking lot. One day matches "transient misses retry" without hammering.
const ATTEMPT_RETRY_S = 24 * 3600
const ATTEMPT_KEEP_S = 7 * 24 * 3600 // prune bookkeeping older than this
const ATTEMPTS_KEY = 'geo_attempted'
// Nominatim's courtesy limit is 1 req/s; the server side sleeps 1 s per call too. A few
// cells per tick is plenty — a normal day adds at most a handful of new endpoints.
const LOOKUP_GAP_MS = 1100
const MAX_LOOKUPS_PER_PASS = 4
const RECENT_DAYS = 45 // only name endpoints of drives the user actually looks at

/** geocode.py `_osm()`, response half: shape a Nominatim jsonv2 reverse answer into the
 *  geo_cache content columns. Null when there's nothing labelable (then nothing is cached,
 *  same as the server). Pure — golden-tested. */
export function parseOsm(data) {
  if (!data || typeof data !== 'object') return null
  const a = data.address || {}
  const road = [a.house_number, a.road].filter(Boolean).join(' ')
  const town = a.city || a.town || a.village || a.suburb || a.county
  const shortAddr = [road, town].filter(Boolean).join(', ') || data.display_name || null
  // A bare house number isn't a name; treat it as unnamed and fall back to address.
  let name = data.name || null
  if (name && /^\d+$/.test(String(name).trim())) name = null
  const cat = data.type || data.category || null
  if (!name && !shortAddr) return null
  return {
    source: 'osm',
    name,
    category: cat,
    address: shortAddr,
    candidates: [{ name, category: cat, dist_m: null, address: shortAddr }],
  }
}

async function reverseOsm(lat, lon, fetchFn = fetch) {
  const q = new URLSearchParams({ lat, lon, format: 'jsonv2', zoom: 18, addressdetails: 1 })
  try {
    const r = await fetchFn(`${NOMINATIM}?${q}`, { headers: { Accept: 'application/json' } })
    if (!r.ok) return null
    return parseOsm(await r.json())
  } catch (e) {
    return null // offline / blocked / rate-limited — the endpoint stays unnamed, retry later
  }
}

/** The replica cell key for a coordinate — must match how labels.js geoAt() reads and how
 *  keyForPk joins a server row's composite pk. */
export const cellKey = (lat, lon) => `${pyRound(lat, 3)}|${pyRound(lon, 3)}`

/** places.py reverse_cached(), client edition: look the cell up, else ask Nominatim and
 *  cache the answer — with qlat/qlon (the exact coordinate that populated the cell) so the
 *  130 m name-proximity gate works identically to a server-written cell. Returns the cached
 *  row or null; never throws. */
export async function cacheReverse(lat, lon, fetchFn = fetch) {
  const pk = cellKey(lat, lon)
  const hit = await idb.get('geo_cache', pk)
  if (hit) return hit
  const g = await reverseOsm(lat, lon, fetchFn)
  if (!g) return null
  const row = {
    pk,
    lat_r: pyRound(lat, 3),
    lon_r: pyRound(lon, 3),
    name: g.name,
    category: g.category,
    address: g.address,
    candidates: JSON.stringify(g.candidates), // stored as a JSON string, like the SQLite column
    source: g.source,
    ts: Math.floor(Date.now() / 1000),
    qlat: lat,
    qlon: lon,
  }
  await idb.put('geo_cache', row)
  return row
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- on-device junction lookup (LOCAL_FIRST.md) — the port of geocode.py junction() ----

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter'
const JUNCTION_RADIUS_M = 100
// junction_cache cells are 4 decimals ≈ 11 m — finer than geo_cache's ~110 m cells, because
// markers rest on the 50-yard rule and two marks a block apart must not share a corner.
const JUNCTION_PREC = 4

const haversineM = (a, b, c, d) => haversineKm(a, b, c, d) * 1000

/** geocode.py parse_junction(): pick the nearest junction out of an Overpass response and name
 *  it "Main St & Elm St". A node is a junction only if two or more DISTINCT named ways share
 *  it; everything beyond the radius is mid-block → null. Pure — golden-tested. */
export function parseJunction(data, lat, lon) {
  if (!data) return null
  const els = data.elements || []
  const nodes = new Map()
  for (const e of els) if (e.type === 'node') nodes.set(e.id, e)
  if (!nodes.size) return null

  const namesByNode = new Map()
  for (const e of els) {
    if (e.type !== 'way') continue
    const name = e.tags?.name
    if (!name) continue
    for (const nid of e.nodes || []) {
      if (!nodes.has(nid)) continue
      let names = namesByNode.get(nid)
      if (!names) namesByNode.set(nid, (names = []))
      if (!names.includes(name)) names.push(name)
    }
  }

  let best = null
  for (const [nid, names] of namesByNode) {
    if (names.length < 2) continue
    const n = nodes.get(nid)
    const d = haversineM(lat, lon, n.lat, n.lon)
    // The query returns every node of every nearby way, so a junction two blocks up is in
    // the response. Mid-block must mean null, not "the nearest corner, wherever".
    if (d > JUNCTION_RADIUS_M) continue
    if (!best || d < best.dist_m) {
      // Stable order: the way names as Overpass listed them, so the same junction always
      // renders the same string rather than flipping on a cache miss.
      best = { intersection: names.slice(0, 2).join(' & '), dist_m: Math.round(d), lat: n.lat, lon: n.lon }
    }
  }
  return best
}

async function junctionOverpass(lat, lon, fetchFn = fetch) {
  // Named highway ways near the point, then their nodes — `node(around:)` on its own would
  // drag back every node in the radius to find a corner (mirrors geocode.py junction()).
  const q = `[out:json][timeout:25];way(around:${JUNCTION_RADIUS_M},${lat},${lon})["highway"]["name"]->.w;node(w.w)->.n;(.w; .n;);out body;`
  try {
    const r = await fetchFn(`${OVERPASS_URL}?${new URLSearchParams({ data: q })}`, {
      headers: { Accept: 'application/json' },
    })
    if (!r.ok) return null
    return parseJunction(await r.json(), lat, lon)
  } catch (e) {
    return null
  }
}

/**
 * places.py junction_cached(), client edition: the local `junction_cache` cell, else one
 * Overpass call whose answer — including the mid-block negative (`intersection: null`) — is
 * cached, so a mid-block marker never re-asks on every view. Overpass is free and
 * rate-limited, so this is called ONLY for markers (a handful per drive), never in a loop.
 */
export async function junctionCached(lat, lon, fetchFn = fetch) {
  const latR = pyRound(lat, JUNCTION_PREC)
  const lonR = pyRound(lon, JUNCTION_PREC)
  const pk = `${latR}|${lonR}`
  const hit = await idb.get('junction_cache', pk)
  if (hit) return hit.intersection ? hit : null
  if (typeof navigator !== 'undefined' && !navigator.onLine) return null
  const j = await junctionOverpass(lat, lon, fetchFn)
  await idb.put('junction_cache', {
    pk, lat_r: latR, lon_r: lonR,
    intersection: j?.intersection ?? null, dist_m: j?.dist_m ?? null,
    ts: Math.floor(Date.now() / 1000),
  })
  return j?.intersection ? { intersection: j.intersection, dist_m: j.dist_m } : null
}

/**
 * Name the still-unnamed endpoints of recent drives AND the still-unnamed saved places —
 * the phone's own reverse-geocode worker (LOCAL_FIRST.md; the successor to the
 * server's `/api/places/rebuild` backfill, which is deleted). Online only, paired or not.
 * The cell-exists / name-exists checks plus the attempt backoff keep a paired server's own
 * historical cells (which synced down before this runs) from double-spending Nominatim.
 * Runs off the sync tick, fire-and-forget — a lookup pass sleeps ~1 s per lookup and must
 * never gate a view's awaited sync. This is not urgent work; the budget is a few lookups
 * per tick and the queue drains over the day.
 *
 * Same precedence as always: a saved place's geocoded `name` lands in the LOCAL place_meta
 * row and never touches `user_label` — `label_src: 'user'` is sacred, and the LWW guard on
 * the pull keeps it that way from the other direction too.
 *
 * Returns how many names/cells were written (0 = nothing to do), so the caller knows
 * whether a repaint is worth signalling.
 */
let _naming = false
export async function nameNewEndpoints({ maxLookups = MAX_LOOKUPS_PER_PASS, fetchFn = fetch } = {}) {
  if (_naming) return 0
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 0
  _naming = true
  try {
    const [drives, places, placeMeta, geoCache] = await Promise.all([
      idb.getAll('detail_trips'),
      idb.getAll('places'),
      idb.getAll('place_meta'),
      idb.getAll('geo_cache'),
    ])
    const labeler = makeLabeler({ places, placeMeta, geoCache })
    const haveCell = new Set(geoCache.map((g) => `${g.lat_r}|${g.lon_r}`))
    const metaById = new Map(placeMeta.map((m) => [m.place_id, m]))
    const now = Math.floor(Date.now() / 1000)
    const attempts = (await idb.getMeta(ATTEMPTS_KEY, {})) || {}
    const backedOff = (key) => now - (attempts[key] || 0) < ATTEMPT_RETRY_S

    // Saved places first — one name here labels every drive that ends there.
    const placeTodo = []
    for (const p of places) {
      const m = metaById.get(p.id)
      if (m?.user_label || m?.name || isNamed(p.label)) continue // already named, one way or another
      const key = `p${p.id}`
      if (backedOff(key)) continue
      placeTodo.push({ key, place: p })
      if (placeTodo.length >= maxLookups) break
    }

    const cutoff = now - RECENT_DAYS * 86400
    const todo = new Map() // cell key → [lat, lon] (first-seen exact coordinate = qlat/qlon)
    const recent = dedupPreferLocal(drives)
      .filter((d) => !d.hidden && d.start_ts >= cutoff)
      .sort((a, b) => b.start_ts - a.start_ts)
    for (const d of recent) {
      if (placeTodo.length + todo.size >= maxLookups) break
      const ends = pathEnds(d.path)
      for (const pt of [ends[0], ends[ends.length - 1]]) {
        if (!pt) continue
        const [lat, lon] = pt
        const key = cellKey(lat, lon)
        if (todo.has(key) || haveCell.has(key)) continue
        if (labeler.endpointLabel(lat, lon) != null) continue // a place already names it
        if (backedOff(key)) continue
        todo.set(key, [lat, lon])
        if (placeTodo.length + todo.size >= maxLookups) break
      }
    }
    if (!placeTodo.length && !todo.size) return 0

    let wrote = 0
    let first = true
    for (const { key, place } of placeTodo) {
      if (!first) await sleep(LOOKUP_GAP_MS)
      first = false
      attempts[key] = now // stamp before the call: a thrown/empty answer must still back off
      const g = await reverseOsm(place.lat, place.lon, fetchFn)
      if (!g) continue
      // The same write shape places.py `_upsert_geo` produced — name/category/address on the
      // place's meta row, candidates for the label editor — merged so user fields survive.
      const cur = (await idb.get('place_meta', place.id)) || { place_id: place.id }
      if (cur.user_label || cur.name) continue // named while we slept — never overwrite
      await idb.put('place_meta', {
        ...cur,
        name: g.name ?? null,
        category: g.category ?? null,
        address: cur.address ?? g.address ?? null,
        candidates: JSON.stringify(g.candidates || []),
        geo_source: g.source,
        geocoded_ts: now,
      })
      wrote += 1
    }
    for (const [key, [lat, lon]] of todo) {
      if (!first) await sleep(LOOKUP_GAP_MS)
      first = false
      attempts[key] = now
      if (await cacheReverse(lat, lon, fetchFn)) wrote += 1
    }
    for (const [k, ts] of Object.entries(attempts)) if (now - ts > ATTEMPT_KEEP_S) delete attempts[k]
    await idb.setMeta(ATTEMPTS_KEY, attempts)
    return wrote
  } catch (e) {
    console.warn('[geonames] naming pass failed', e)
    return 0
  } finally {
    _naming = false
  }
}
