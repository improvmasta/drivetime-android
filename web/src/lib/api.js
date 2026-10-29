// Thin fetch layer. A 401 means we're not authed → hand off to the app's auth-fail
// transition (App.svelte decides: login shell, or local mode when the replica is usable).
// Except in local mode (offline / standalone, B7): the app is usable from the replica, so
// a 401 must NOT eject the user — the calling view falls back to its local read.
//
// NEVER a full-document navigation here: the old `location.href = '/login'` white-screened
// the native shell (the bundled-asset origin has no /login page — login is an App.svelte
// state, and the router is hash-based anyway).
import { writable } from 'svelte/store'
import { getPref, setPref } from './prefs.js'

let _localMode = false
export function setLocalMode(v) {
  _localMode = !!v
}
let _authFailHandler = null
/** App.svelte registers its in-SPA transition here at mount. A 401 arriving before that
 *  (the pre-mount sync tick) is simply dropped — boot()/check() resolve auth right after. */
export function setOnAuthFail(fn) {
  _authFailHandler = fn
}
function onAuthFail() {
  if (_localMode) return
  if (_authFailHandler) _authFailHandler()
}

// The API lives at an absolute base URL, not necessarily the page origin. A plain browser
// served BY the server keeps `_base = ''` (same-origin). The native app serves the bundled
// SPA from its own secure origin and points the app at the configured server via
// setApiBase()/setAuthHeader() — so `/api/*` calls cross-origin to the server, authenticated
// with stateless HTTP Basic (LOCAL_FIRST.md: the server is an optional *sync target*, reached
// over an absolute URL, never the page origin). Empty base + no header ⇒ classic same-origin.
let _base = ''
let _authHeader = ''
let _native = false
export function setApiBase(url) {
  // Normalize what a user may have typed: default a scheme-less host to https://, and
  // treat anything unparseable as "no server" — a relative base would silently aim every
  // /api/* call at the bundled-asset origin (permanent 404s that read as a broken app).
  let v = (url || '').trim().replace(/\/+$/, '')
  if (v && !/^https?:\/\//i.test(v)) v = 'https://' + v
  if (v) {
    try {
      new URL(v)
    } catch (e) {
      v = ''
    }
  }
  _base = v
  updateServerPresent()
}
export function getApiBase() {
  return _base
}
export function setAuthHeader(h) {
  _authHeader = h || ''
}
/**
 * Is there a server to talk to at all? In the native shell the SPA runs on its own
 * bundled origin, so "no configured server URL" means standalone — `/api/*` would just
 * hit the asset origin. A plain browser is by definition served BY the server. The
 * outbox/sync loop checks this instead of relying on a fetch to fail in a particular way.
 */
export function hasServer() {
  return !_native || !!_base
}
/** Reactive twin of [hasServer] for the UI (nav gates the Commute tab on it — the route
 *  comparison is server-computed, so the tab is meaningless standalone). Updated whenever
 *  the base changes, so pairing mid-session reveals the tab without a relaunch. */
export const serverPresent = writable(true)

// ---- sync mode (LOCAL_FIRST.md): "just up" vs "up + down" ----
//
// A paired server is a live backup by default: the phone pushes (ingest, outbox, declare)
// and pulls NOTHING — the server cannot say anything to the phone it didn't ask for.
// Two-way ("up + down") is the explicit advanced mode for a user who edits labels/tags/
// notes on the server's web UI and wants the phone to pick them up; every down-flowing
// edit still passes the replica's LWW guard (idb.applyDelta). A plain browser is by
// definition the server's own view — its replica exists only through the pull — so the
// mode applies to the native shell alone.
const SYNC_MODE_KEY = 'dt_sync_mode'
let _syncMode = getPref(SYNC_MODE_KEY, 'up') // 'up' | 'two'
export function getSyncMode() {
  return _syncMode === 'two' ? 'two' : 'up'
}
export function setSyncMode(mode) {
  _syncMode = mode === 'two' ? 'two' : 'up'
  setPref(SYNC_MODE_KEY, _syncMode)
  updateServerPresent()
}
/** May the app consume server answers (the sync pull + render-time server reads)?
 *  True in a plain browser; in the native shell only when the user opted into two-way. */
export function syncPullEnabled() {
  return hasServer() && (!_native || _syncMode === 'two')
}
/** Reactive twin of [syncPullEnabled] — the Commute tab (server-computed until its
 *  phone-side rebuild) rides this gate. */
export const pullAllowed = writable(true)

function updateServerPresent() {
  serverPresent.set(!_native || !!_base)
  pullAllowed.set(syncPullEnabled())
}
/** Read the server URL + auth from the Android shell's bridge (no-op in a plain browser).
 *  Called once at boot so cross-origin API calls target the configured server with creds. */
export function initServerFromNative() {
  const n = typeof window !== 'undefined' ? window.DrivetimeNative : null
  if (!n) return
  _native = true
  updateServerPresent()
  try {
    if (typeof n.serverUrl === 'function') setApiBase(n.serverUrl())
  } catch (e) {}
  try {
    if (typeof n.authHeader === 'function') setAuthHeader(n.authHeader())
  } catch (e) {}
}

// Resolve a `/api/...` path against the configured base (same-origin when unset).
function u(path) {
  return _base && path.startsWith('/') ? _base + path : path
}
// Merge the cross-origin auth header in when we have one (native app → server).
function h(extra) {
  return _authHeader ? { ...extra, Authorization: _authHeader } : extra
}

// A hung socket on a flaky mobile link never rejects on its own, which would leave a
// revalidating view waiting forever on a response that is never coming. Every GET carries a
// hard deadline; an abort surfaces like any other failure, so the caller keeps its replica read.
const GET_TIMEOUT_MS = 8000

export async function get(url, timeoutMs = GET_TIMEOUT_MS) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  let r
  try {
    r = await fetch(u(url), { headers: h({ Accept: 'application/json' }), signal: ac.signal })
  } finally {
    clearTimeout(timer)
  }
  if (r.status === 401) {
    onAuthFail()
    throw new Error('auth')
  }
  if (!r.ok) throw new Error(`GET ${url} → ${r.status}`)
  return r.json()
}

// Posts get a deadline too — longer than GETs (a fix-batch upload on a slow link is
// legitimate work), but bounded: a wrong server that accepts the socket and never answers
// used to hang the outbox/declare/ingest pushes and wedge the whole single-flight sync tick.
const POST_TIMEOUT_MS = 20000

export async function post(url, body) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), POST_TIMEOUT_MS)
  let r
  try {
    r = await fetch(u(url), {
      method: 'POST',
      headers: h({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body || {}),
      signal: ac.signal,
    })
  } finally {
    clearTimeout(timer)
  }
  if (r.status === 401) onAuthFail()
  return r
}

// JSON-or-throw POST with the parsed body, for endpoints we always read back.
export async function postJSON(url, body) {
  const r = await post(url, body)
  let data = null
  try {
    data = await r.json()
  } catch (e) {}
  return { ok: r.ok, status: r.status, data }
}

// Drive-edit bodies address drives two ways (LOCAL_FIRST.md): volatile server `trip_ids`
// (numeric — a phone-owned drive's local 'L<start_ts>' id means nothing to the server and
// is filtered out) and stable `start_tss`, which the server honors even for drives it has
// never seen. Callers pass both when they have them; the offline outbox replays with
// start_tss so edits to phone-captured drives can't silently no-op (they used to).
const numIds = (ids) => (ids || []).filter((i) => /^\d+$/.test(String(i))).map(Number)
const idsBody = (ids, startTss, rest = {}) => ({
  trip_ids: numIds(ids),
  ...(startTss?.length ? { start_tss: startTss } : {}),
  ...rest,
})

// ---- named endpoints (keeps views declarative) ----
export const api = {
  connection: () => get('/api/connection'),
  recentTrips: (limit = 80, includeHidden = false, days = null) =>
    get(`/api/trips/recent?limit=${limit}&include_hidden=${includeHidden}` + (days ? `&days=${days}` : '')),
  // (no mergeSuggestions: gas-stop splits are computed ON THE DEVICE now — localmerge.js. The
  // server endpoint stays for other clients; the SPA no longer asks anyone for them, which is
  // what makes them work with no server. Dismissals still POST, below.)
  coverage: (days) => get(`/api/coverage?days=${days}`),
  dismissSuggestions: (pairs) => postJSON('/api/trips/dismiss_suggestion', { pairs }),
  // Notification-centre dismissals (NOTIFICATIONS.md). items: [{key, kind}]
  dismissNotices: (items) => postJSON('/api/notices/dismiss', { items }),
  trip: (id) => get('/api/trips/' + id),
  // (no tripSeries: the phone's own embedded series is the chart, and DEM elevation is
  // fetched on-device now — lib/elevation.js. The server endpoint survives only to fill
  // trip_extra for replication.)
  // The phone states the complete set of drives it owns over `window`; the server adopts those
  // boundaries and stops segmenting the fixes they cover. Returns a per-drive server fix count.
  declareDrives: (window, drives) => postJSON('/api/drives/declare', { window, drives }),
  // Re-send fixes the uploader's queue dropped. Idempotent server-side on (ts, source).
  ingestFixes: (fixes) => postJSON('/api/ingest', fixes),
  mergeTrips: (ids, startTss) => postJSON('/api/trips/merge', idsBody(ids, startTss)),
  // The re-cut edits address the BOUNDARY, not the drive: a merge by its later leg's start_ts, a
  // split by the ts it cuts at, a rejoin by the leg's span. Those keys survive both segmenters'
  // rebuilds, and they mean something even for a drive the server has never ingested — a
  // phone-owned drive, whose only id (`L<start_ts>`) the server can't act on.
  unmergeTrip: (rightTss) => postJSON('/api/trips/unmerge', { right_tss: rightTss }),
  splitTrip: (atTs) => postJSON('/api/trips/split', { at_ts: atTs }),
  // `atTs` (when the caller knows the exact cut) deletes that one split and nothing else; the
  // start/end pair is the seam-window fallback for a split we only inferred.
  unsplitTrip: (startTs, endTs, atTs = null) =>
    postJSON('/api/trips/unsplit', { start_ts: startTs, end_ts: endTs, ...(atTs != null ? { at_ts: atTs } : {}) }),
  hideTrips: (ids, hidden, startTss, editedTs) =>
    postJSON('/api/trips/hide', idsBody(ids, startTss,
      { hidden, ...(editedTs ? { edited_ts: editedTs } : {}) })),
  deleteTrips: (ids, startTss) => postJSON('/api/trips/delete', idsBody(ids, startTss)),
  routesOverview: () => get('/api/routes/overview'),
  routeGraph: (origin, dest, weekdays, season) =>
    get(
      `/api/routegraph?origin=${encodeURIComponent(origin)}&dest=${encodeURIComponent(
        dest,
      )}&weekdays_only=${weekdays}&season=${season || ''}`,
    ),
  excludeDrive: (ids, excluded, startTss) =>
    postJSON('/api/routes/exclude', idsBody(ids, startTss, { excluded })),
  // mileage log ("get paid"): editable tags, classify drives, route defaults, ledger
  // editedTs (ms, client Date.now()) carries the edit's own time so the server can apply
  // later-edit-wins; omitted for old callers → server-now.
  // `source` marks provenance: omitted → 'user' (a person tagged it); 'rule:<id>' when the
  // auto-tagging engine applied it, so the server can refuse to clobber a manual choice.
  setPurpose: (ids, tagId, note, startTss, editedTs, source, clearNote) =>
    postJSON('/api/trips/purpose', idsBody(ids, startTss,
      { tag_id: tagId, note, ...(editedTs ? { edited_ts: editedTs } : {}), ...(source ? { source } : {}),
        ...(clearNote ? { clear_note: true } : {}) })),
  setMileageExcluded: (ids, excluded, startTss, editedTs) =>
    postJSON('/api/mileage/exclude', idsBody(ids, startTss,
      { excluded, ...(editedTs ? { edited_ts: editedTs } : {}) })),
  createTag: (body) => postJSON('/api/mileage/tags', body),
  updateTag: (id, body) => postJSON('/api/mileage/tags/' + id, body),
  deleteTag: (id) => postJSON(`/api/mileage/tags/${id}/delete`, {}),
  mileageReport: (from, to, tag) => {
    const q = new URLSearchParams()
    if (from) q.set('from', from)
    if (to) q.set('to', to)
    if (tag) q.set('tag', tag)
    return get('/api/mileage/report' + (q.toString() ? `?${q}` : ''))
  },
  // markers (MARKERS.md): the phone owns them; these back up the replica. `create` is an
  // idempotent upsert on the client's uuid, and `update`/`delete` are POSTs because the
  // CORS allow-list only crosses GET/POST for the WebView's cross-origin calls.
  // (no markerLabel: address + intersection come from the phone's own Nominatim/Overpass
  // lookups now — geonames.js.)
  createMarker: (body) => postJSON('/api/markers', body),
  updateMarker: (id, body) => postJSON('/api/markers/' + id, body),
  deleteMarker: (id) => postJSON(`/api/markers/${id}/delete`, {}),
  // auto-tagging rules (tagrules.js): same idempotent-uuid-upsert shape as markers.
  createTagRule: (body) => postJSON('/api/tagrules', body),
  updateTagRule: (id, body) => postJSON('/api/tagrules/' + id, body),
  deleteTagRule: (id) => postJSON(`/api/tagrules/${id}/delete`, {}),
  // multi-vehicle registry (vehicles.js): same idempotent-uuid-upsert shape as tag rules.
  createVehicle: (body) => postJSON('/api/vehicles', body),
  updateVehicle: (id, body) => postJSON('/api/vehicles/' + id, body),
  deleteVehicle: (id) => postJSON(`/api/vehicles/${id}/delete`, {}),
  // the per-drive vehicle overlay (trip_vehicle) — start_ts-keyed like setPurpose so the
  // offline outbox can stamp a drive the server hasn't ingested. vehicleId null/'' clears.
  setTripVehicle: (ids, vehicleId, startTss, editedTs) =>
    postJSON('/api/trips/vehicle', idsBody(ids, startTss,
      { vehicle_id: vehicleId, ...(editedTs ? { edited_ts: editedTs } : {}) })),
  // manually-added drives (manual.js) — start_ts-keyed, idempotent upsert. The drive the user
  // typed IS the record, so the server stores it as an overlay and materializes its own
  // detail_trips row from it; there is no fix stream behind it to re-segment.
  upsertManualDrive: (body) => postJSON('/api/drives/manual', body),
  deleteManualDrive: (startTs) => postJSON('/api/drives/manual/delete', { start_ts: startTs }),
  // forward-geocode an address (server-side, so the TomTom key stays off the device). The
  // standalone phone doesn't call this — it goes straight to the keyless providers (geo.js).
  geoSearch: (q, near) =>
    get('/api/geo/search?q=' + encodeURIComponent(q) +
      (near ? `&lat=${near.lat}&lon=${near.lon}` : '')),
  // a real road route between two points, from the server's Valhalla. Gives a manual drive an
  // honest road distance and a road-following path instead of a straight line we made up.
  routeBetween: (a, b) =>
    get(`/api/route?from=${a.lat},${a.lon}&to=${b.lat},${b.lon}`),
  labelPlace: (body) => postJSON('/api/places/label', body),
  settings: () => get('/api/settings'),
  rotateToken: () => postJSON('/api/settings/api-token', {}),
  authStatus: () => get('/api/auth/status'),
  // Passwordless (AUTH.md): the desktop gate exchanges the device token for a session.
  login: (token) => postJSON('/api/auth/login', { token }),
}
