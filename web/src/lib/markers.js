// Markers: the driver's own waypoints inside a drive ("this is where the job started").
// See ../../../MARKERS.md.
//
// A marker is a point in time and space — never a foreign key onto a drive. It belongs to
// whichever drive currently spans its `ts`, resolved at read time by markersFor(). That is
// the whole design: `detail_trips.start_ts` is minted and destroyed by merge, split, and the
// fixes→trips rebuild, so anything storing it would orphan the marker the first time the
// segmenter changed its mind. Every other user-authored table here keys on a stable moment
// the same way (trip_merges on its boundary, trip_splits on at_ts).
//
// The phone is the source of truth: a marker lands in IndexedDB first and reaches the server
// through the outbox, so marking a job site works with the radio off.

import * as idb from './idb.js'
import { api } from './api.js'
import { writeOrQueue } from './sync.js'
import { cacheReverse, junctionCached } from './geonames.js'
import { fetchNearby } from './nearby.js'
import { haversineKm } from './segment.js'
import { ABSORB_M } from './legs.js'

export { uuid } from './idb.js'

const nowS = () => Math.floor(Date.now() / 1000)
const metres = (a, b) => haversineKm(a.lat, a.lon, b.lat, b.lon) * 1000

/**
 * The name a new marker inherits from its neighbourhood: the nearest already-named marker
 * within 50 yards, across ALL drives. That scope is the whole point — markers cluster into
 * named places at 50-yard resolution, so stamping the same job site next week inherits the
 * name you typed last month. It is why the labels are worth editing at all.
 *
 * Local, so it works offline and needs no round-trip. A linear scan of a store holding a few
 * hundred rows; if it ever isn't, the fix is a geohash index, not a server call.
 */
export async function inheritLabel({ lat, lon }) {
  const all = await idb.getAll('markers')
  let best = null
  let bestD = ABSORB_M
  for (const m of all) {
    if (!m.label || m.lat == null) continue
    const d = metres({ lat, lon }, m)
    if (d <= bestD) { bestD = d; best = m }
  }
  if (!best) return null
  return {
    label: best.label, address: best.address ?? null,
    intersection: best.intersection ?? null, label_src: 'inherited',
  }
}

/**
 * Name a marker's coordinate on the device (address + intersection) — Nominatim for the
 * street address (geonames.cacheReverse, into the same geo_cache the endpoints use) and
 * Overpass for the corner (geonames.junctionCached, into the local junction_cache). The
 * server is not involved (LOCAL_FIRST.md — the old `/api/markers/label` path is
 * deleted). Enrichment, never a gate: it runs after the marker is already stored and
 * visible, and a failure leaves the marker as "Marker 3" — which still measures legs,
 * still syncs, still works.
 *
 * Never overwrites a `user` label: an edit the driver typed outranks anything a map knows.
 * The suggested label prefers the intersection when one is close (a mark mid-drive is "the
 * corner of Main & Elm") and the street address otherwise — the same shaping the server
 * path had (markers_api.marker_label).
 */
async function enrich(id) {
  const m = await idb.get('markers', id)
  if (!m || m.label_src === 'user' || m.label_src === 'inherited') return
  const [g, j] = await Promise.all([
    cacheReverse(m.lat, m.lon).catch(() => null),
    junctionCached(m.lat, m.lon).catch(() => null),
  ])
  const address = g?.address || null
  const intersection = j?.intersection || null
  if (!address && !intersection) return
  const cur = await idb.get('markers', id)
  if (!cur || cur.label_src === 'user') return // the driver named it while we were away
  await updateMarker(id, {
    label: intersection || address, address,
    intersection, label_src: 'geocode',
  })
}

/** The markers a drive spans, oldest first. */
export async function markersFor(trip) {
  if (!trip || trip.start_ts == null || trip.end_ts == null) return []
  return sortByTs(await idb.getAllByTs('markers', trip.start_ts, trip.end_ts))
}

/** The markers stamped at or after [ts] — a drive still in progress has no end yet. */
export async function markersSince(ts) {
  if (ts == null) return []
  return sortByTs(await idb.getAllByTs('markers', ts, Number.MAX_SAFE_INTEGER))
}

const sortByTs = (rows) => (rows || []).sort((a, b) => a.ts - b.ts)

/** Store a marker, name it from its neighbourhood, queue it for the server, and — only if
 *  nothing named it — ask the server for a name in the background. The one write path.
 *
 *  `fields` — when the caller already has the name/address (the create dialog, which showed
 *  those defaults and let the driver edit them), they win and inheritance is skipped. A marker
 *  still carrying no label asks the server for one; a labelled or user-set one never does. */
async function store({ id, ts, lat, lon, origin, created_ts, fields = null }) {
  const defaults = fields || (await inheritLabel({ lat, lon })) || {}
  const row = {
    id,
    ts: Math.round(ts),
    lat, lon,
    label: null, address: null, intersection: null, label_src: null,
    ...defaults,
    origin,
    created_ts,
    updated_ts: nowS(),
  }
  await idb.put('markers', row)
  await writeOrQueue(() => api.createMarker(row), 'markerCreate', { body: row })
  // Only a marker nothing named needs a name from outside, and it never waits for one.
  if (!row.label && row.label_src !== 'user') enrich(row.id).catch(() => {})
  return row
}

/**
 * Best guess at a marker's name and address BEFORE it exists — the defaults the create dialog
 * shows in its Name/Address fields (MARKERS.md §4). Inheritance first (offline, instant: the
 * name you gave this spot last week), then the geocoder for an address + intersection + nearby
 * candidates. Stores nothing; a failure just leaves the fields blank. `intersection` is carried
 * as the name's fallback when the coordinate has no street address, not shown as its own field.
 */
export async function previewMarker({ lat, lon }) {
  // All three lookups are the phone's own: inheritance (offline, instant), Nominatim for
  // the address, Overpass for the corner + the nearby-POI candidate list (nearby.js).
  const [inherited, g, j, pois] = await Promise.all([
    inheritLabel({ lat, lon }),
    cacheReverse(lat, lon).catch(() => null),
    junctionCached(lat, lon).catch(() => null),
    fetchNearby(lat, lon).catch(() => []),
  ])
  return {
    // name: a nearby named marker wins; else the street address; else the intersection
    label: inherited?.label || g?.address || j?.intersection || null,
    address: inherited?.address || g?.address || null,
    intersection: inherited?.intersection || j?.intersection || null,
    label_src: inherited ? 'inherited' : g || j ? 'geocode' : null,
    candidates: (pois || []).map((c) => ({ name: c.name || '', address: c.address || '' })),
  }
}

/**
 * Create a marker at a moment on the route: `ts` from the fix it sits on (seconds), plus
 * that fix's position. `origin` distinguishes a mark stamped while driving from one
 * reconstructed afterwards, which matters if you ever audit the mileage behind it.
 */
export function createMarker({ ts, lat, lon, origin = 'live', fields = null }) {
  return store({ id: idb.uuid(), ts, lat, lon, origin, created_ts: nowS(), fields })
}

/**
 * Take ownership of a marker the native shell stamped while the SPA was dead (the
 * notification's Mark button, Android Auto). Native's `id` and `ts` are authoritative and
 * are kept; naming and syncing are the SPA's job.
 *
 * Keeping native's `id` is what makes the drain idempotent (MARKERS.md §6): a crash between
 * the buffer append and this call re-delivers the marker instead of duplicating it. The mark
 * was made at its `ts`, so that — not "whenever the app next woke up" — is its created_ts.
 */
export function adoptNativeMarker({ id, ts, lat, lon, origin = 'live' }) {
  return store({ id, ts, lat, lon, origin, created_ts: Math.round(ts) })
}

/** Edit a marker's name fields (label / address / intersection / label_src). */
export async function updateMarker(id, patch) {
  const cur = await idb.get('markers', id)
  if (!cur) return null
  const row = { ...cur, ...patch, updated_ts: nowS() }
  await idb.put('markers', row)
  await writeOrQueue(() => api.updateMarker(id, row), 'markerUpdate', { body: row })
  return row
}

export async function deleteMarker(id) {
  await idb.del('markers', id)
  await writeOrQueue(() => api.deleteMarker(id), 'markerDelete', { id })
}
