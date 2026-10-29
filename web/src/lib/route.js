// A road route between two points, for a manual drive (manual.js).
//
// Two very different answers, and the app must never confuse them:
//
//   'route' — a REAL driving route from the server's Valhalla (roads.py already runs one for
//             map-matching). Gives an honest road distance and a road-following path. This is
//             the number a mileage deduction should be built on.
//   'crow'  — a straight line between the endpoints. Not a route. It is a floor (a road can only
//             be longer), a shape for the map, and nothing more. The UI draws it DASHED and the
//             distance it implies is only ever offered as a labelled estimate the user must
//             confirm — never silently written into a tax figure.
//
// A standalone phone has no Valhalla, so 'crow' is what most users get. That is fine: the user
// types the distance he actually drove (or reads it off his odometer), and the straight line is
// just the map. What would NOT be fine is quietly presenting a crow-flies number as if it were
// a measured one.

import { api, hasServer } from './api.js'
import { haversineKm } from './segment.js'
import { odKey, pathEnds } from './localmileage.js'

/** Straight line: the two endpoints, and the distance between them. */
export function crowRoute(a, b) {
  return {
    path: [[a.lat, a.lon], [b.lat, b.lon]],
    distance_km: haversineKm(a.lat, a.lon, b.lat, b.lon),
    src: 'crow',
  }
}

/**
 * The best route we can get between two points.
 *
 * With a server: ask Valhalla. On any failure (no Valhalla configured, a routing error, offline)
 * fall back to the straight line rather than failing the form — a manual drive must be saveable
 * with no network at all.
 */
export async function routeBetween(a, b) {
  if (!a || !b) return null
  if (hasServer()) {
    try {
      const r = await api.routeBetween(a, b)
      if (r?.path?.length && r.distance_km > 0) {
        return { path: r.path, distance_km: r.distance_km, src: 'route' }
      }
    } catch (e) {
      // fall through to the straight line
    }
  }
  return crowRoute(a, b)
}

/**
 * The distance this user has ACTUALLY driven between these two places before.
 *
 * The best distance estimate in the app, and it needs no network, no key and no router — just
 * his own history. A driver who runs the same route every week has already measured it dozens of
 * times; the median of those real GPS-measured drives beats anything a map service would guess.
 *
 * Matches on the same rounded origin→destination key the route-default TAG suggestion uses
 * (localmileage.odKey), so "the app knows this trip" means the same thing in both features.
 */
export function historicalDistanceKm(drives, a, b) {
  const odk = odKey([[a.lat, a.lon], [b.lat, b.lon]])
  if (!odk) return null
  const seen = []
  for (const d of drives) {
    // Only drives that were actually MEASURED. Seeding an estimate from a previous estimate
    // would let one typo propagate through every future trip on the same route.
    if (!d.distance_km || d.origin === 'manual') continue
    if (odKey(pathEnds(d.path)) !== odk) continue
    seen.push(d.distance_km)
  }
  if (!seen.length) return null
  seen.sort((x, y) => x - y)
  const mid = seen.length >> 1
  // Median, not mean: one drive that took a wild detour shouldn't move the number the user is
  // about to put on a tax return.
  const median = seen.length % 2 ? seen[mid] : (seen[mid - 1] + seen[mid]) / 2
  return { distance_km: median, n: seen.length }
}
