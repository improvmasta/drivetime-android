// Endpoint naming, on the device — a port of backend/places.py's read path.
//
// A drive's "start → destination" is not stored anywhere: the server derives it per row, per
// request, from `places` (the snap targets), `place_meta` (the user's overlay on them), and
// `geo_cache` (reverse-geocoded names). All three now replicate (sync.py SYNC_TABLES), so the
// phone can name its own drives with no network — which is the whole point, since a settled
// drive's endpoints never move and its label never changes.
//
// Golden-tested against the Python in tests/labels.test.mjs, like segment.js and localmileage.js.

import { haversineKm } from './segment.js'

export const SNAP_KM = 0.25 // display snap: parking-lot spread, not the store next door (places.py SNAP_KM)

/** Python's round(): half-to-even. The geo caches are keyed on rounded coordinates written
 *  by Python, so JS's round-half-up would miss the cell on an exact tie. */
export function pyRound(x, nd) {
  const f = 10 ** nd
  const v = x * f
  const r = Math.round(v)
  // Math.round(-0.5) is -0 (up), Python rounds a .5 tie to the even neighbour.
  const out = Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - Math.sign(v) : r
  return out / f
}

/** A real label, not a `place_N` stub (places.py:173). */
export const isNamed = (label) => !!label && !String(label).startsWith('place_')

const COUNTRY_TAIL = new Set(['united states', 'united states of america', 'usa', 'us'])

/**
 * A compact `street, town, ST` from a geocoded freeform address (places.py:181), so an
 * endpoint with no business name still says where it is. Drops a trailing country and the
 * ZIP (keeps the state), collapses a town that repeats (TomTom emits `HOLYOKE, Holyoke`),
 * caps at 3 parts.
 */
export function shortAddress(address) {
  if (!address) return null
  const parts = String(address)
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  const deduped = []
  for (const p of parts) {
    const prev = deduped[deduped.length - 1]
    if (prev && prev.toLowerCase() === p.toLowerCase()) {
      // prefer the mixed-case spelling of a repeated town
      if (prev === prev.toUpperCase() && p !== p.toUpperCase()) deduped[deduped.length - 1] = p
      continue
    }
    deduped.push(p)
  }
  if (deduped.length && COUNTRY_TAIL.has(deduped[deduped.length - 1].toLowerCase())) deduped.pop()
  if (deduped.length) {
    const toks = deduped[deduped.length - 1].split(/\s+/)
    if (toks.length && /^\d+$/.test(toks[toks.length - 1].replaceAll('-', ''))) {
      deduped[deduped.length - 1] = toks.slice(0, -1).join(' ')
      if (!deduped[deduped.length - 1]) deduped.pop()
    }
  }
  return deduped.slice(0, 3).join(', ') || null
}

/** The label to show: a manual override wins, then the geocoded name, then a REAL
 *  seed label — never the `place_N` stub, which is an internal id, not a name.
 *  Never a guessed role. (places.py effective_label) */
export function effectiveLabel(rawLabel, meta) {
  if (meta?.user_label) return meta.user_label
  if (meta?.name) return meta.name
  return isNamed(rawLabel) ? rawLabel : null
}

/**
 * An index over the replicated place/geocode tables, built once per read and reused for
 * every endpoint. The server re-scans `places` per coordinate; a drive list is 2 endpoints ×
 * N drives, so building the arrays once and scanning them is the same O() with none of the
 * IndexedDB round-trips.
 */
export function makeLabeler({ places = [], placeMeta = [], geoCache = [] } = {}) {
  const metaById = new Map(placeMeta.map((m) => [m.place_id, m]))
  const geoByCell = new Map(geoCache.map((g) => [`${g.lat_r}|${g.lon_r}`, g]))

  /** The known place closest to a coordinate within max_km, with its effective label. */
  function nearest(lat, lon, maxKm = SNAP_KM) {
    let best = null
    let bestd = maxKm
    for (const p of places) {
      const d = haversineKm(lat, lon, p.lat, p.lon)
      if (d < bestd) {
        best = p
        bestd = d
      }
    }
    if (!best) return null
    const m = metaById.get(best.id) || null
    let candidates = []
    try {
      candidates = m?.candidates ? JSON.parse(m.candidates) : []
    } catch (e) {}
    return {
      id: best.id,
      lat: best.lat,
      lon: best.lon,
      label: effectiveLabel(best.label, m),
      address: m?.address ?? null,
      candidates,
      dist_km: Math.round(bestd * 1000) / 1000,
    }
  }

  /** The reverse-geocode cache cell for a coordinate (~110 m), or null. */
  const geoAt = (lat, lon) => geoByCell.get(`${pyRound(lat, 3)}|${pyRound(lon, 3)}`) || null

  // A cached business NAME applies only this close to the point that was geocoded;
  // farther away the cell's address is the honest fallback (places.py NAME_CELL_M).
  const NAME_CELL_M = 130.0
  const cellNameOk = (g, lat, lon) =>
    g.qlat == null || haversineKm(lat, lon, g.qlat, g.qlon) * 1000.0 <= NAME_CELL_M

  /**
   * A short label for a drive's start/end, with NO geocoding (places.py endpoint_label):
   * a known place's label first, else the cached cell — its business name only when the
   * endpoint is actually near what was geocoded — else its address, else null.
   */
  function endpointLabel(lat, lon) {
    const near = nearest(lat, lon)
    if (near && isNamed(near.label)) return near.label
    const g = geoAt(lat, lon)
    if (g) return (cellNameOk(g, lat, lon) && g.name ? g.name : null) || shortAddress(g.address)
    return null
  }

  /** The labelable stops for a drive — its start & end (places.py:213 trip_stops). The
   *  server's version may reverse-geocode a missing one; offline we use the cache or
   *  nothing, and never invent a `proposed` label we couldn't have fetched. */
  function tripStops(path) {
    const out = []
    const ends = [
      ['start', path?.[0]],
      ['end', path?.[path.length - 1]],
    ]
    for (const [role, pt] of ends) {
      if (!pt) continue
      const [lat, lon] = pt
      const near = nearest(lat, lon)
      if (near && isNamed(near.label)) {
        out.push({
          role, lat, lon, place_id: near.id, label: near.label,
          address: shortAddress(near.address), candidates: near.candidates || [], proposed: false,
        })
        continue
      }
      const g = geoAt(lat, lon)
      const label = g ? g.name || g.address : null
      let candidates = []
      try {
        candidates = g?.candidates ? JSON.parse(g.candidates) : []
      } catch (e) {}
      out.push({
        role, lat, lon, place_id: near ? near.id : null, label,
        address: g ? shortAddress(g.address) : null, candidates, proposed: !!label,
      })
    }
    return out
  }

  return { nearest, endpointLabel, tripStops }
}
