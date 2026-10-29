// DEM elevation, ON THE PHONE — the client half of what backend/elevation.py used to fold
// into `/api/trips/{id}/series` (LOCAL_FIRST.md; B14 died with this).
//
// GPS altitude is noisy (±10–30 m) and the app doesn't capture it anyway; a digital elevation
// model gives a clean ground profile. The phone queries OpenTopoData's US NED 10 m dataset
// directly — the same free, keyless API the server used, CORS-open, 100 points/call — and
// caches every looked-up point by rounded lat/lon in the LOCAL `elev_cache` store, so
// overlapping routes share lookups and the public API is barely touched. The elevation
// silhouette on the drive-detail chart therefore renders with no server at all, including for
// a drive finished thirty seconds ago.
//
// Never throws into the caller: a failure yields the series unchanged and the chart simply
// omits the profile. Nulls are cached as negatives so a no-data cell isn't re-asked every view.

import * as idb from './idb.js'
import { pyRound } from './labels.js'

const BASE = 'https://api.opentopodata.org/v1'
const DATASET = 'ned10m'
const PREC = 4 // ~11 m cells — matches the 10 m DEM, and collapses dense fixes
const BATCH = 100 // OpenTopoData's per-request location cap
const BATCH_GAP_MS = 1100 // the public API asks for ≤1 call/s
const M_TO_FT = 3.28084

const cellKey = (lat, lon) => `${pyRound(lat, PREC)},${pyRound(lon, PREC)}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchBatch(keys, fetchFn) {
  const url = `${BASE}/${DATASET}?locations=${encodeURIComponent(keys.join('|'))}`
  const r = await fetchFn(url, { headers: { Accept: 'application/json' } })
  if (!r.ok) throw new Error(`elevation ${r.status}`)
  const res = (await r.json()).results || []
  const out = {}
  keys.forEach((k, i) => { out[k] = res[i]?.elevation ?? null })
  return out
}

/**
 * Graft DEM elevation (feet, `alt`) onto a speed series' points. Cache-first from the local
 * `elev_cache`; misses are fetched in polite batches. Returns a NEW series array (the caller
 * reassigns it so Svelte repaints) or the original when nothing could be added. Single-flight:
 * the detail page can only be looking at one drive at a time, and two concurrent passes would
 * double-spend the API.
 */
let _busy = false
export async function attachElevation(series, { fetchFn = fetch } = {}) {
  if (!Array.isArray(series) || !series.length) return series
  if (series.some((p) => p && p.alt != null)) return series // already carries a profile
  if (typeof navigator !== 'undefined' && !navigator.onLine) return series
  if (_busy) return series
  _busy = true
  try {
    const pts = series.filter((p) => p && p.lat != null && p.lon != null)
    if (!pts.length) return series
    const keys = pts.map((p) => cellKey(p.lat, p.lon))
    const uniq = [...new Set(keys)]

    const have = {}
    const miss = []
    for (const k of uniq) {
      const row = await idb.get('elev_cache', k)
      if (row) have[k] = row.ele
      else miss.push(k)
    }
    for (let i = 0; i < miss.length; i += BATCH) {
      if (i) await sleep(BATCH_GAP_MS)
      const batch = miss.slice(i, i + BATCH)
      let got
      try {
        got = await fetchBatch(batch, fetchFn)
      } catch (e) {
        break // offline / rate-limited — keep what the cache gave us, retry on a later view
      }
      for (const k of batch) {
        have[k] = got[k] ?? null
        await idb.put('elev_cache', { k, ele: have[k] })
      }
    }

    let any = false
    const out = series.map((p) => {
      if (!p || p.lat == null || p.lon == null) return p
      const ele = have[cellKey(p.lat, p.lon)]
      if (ele == null) return p
      any = true
      return { ...p, alt: Math.round(ele * M_TO_FT) }
    })
    return any ? out : series
  } catch (e) {
    return series
  } finally {
    _busy = false
  }
}
