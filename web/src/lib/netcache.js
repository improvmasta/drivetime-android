// Persisted stale-while-revalidate for the handful of GETs the phone genuinely cannot
// compute — the route graph, commute timing, and the routes overview. They need `trip_edges`
// (Valhalla map-matched way ids), which is deliberately not replicated: it's rebuilt by
// DELETE + re-INSERT on a volatile key, so syncing it would flood the journal with tombstones.
//
// But their answers are near-immutable: a route's fork tree and typical times change only when
// a NEW drive lands on that route. Refetching them on every mount — Overview on every Commute
// tab, routesOverview again on every drive-detail open — meant a network round trip for an
// answer that was identical last time. Cache the last answer, paint it instantly, revalidate
// behind it.
//
// Cached in the replica's `meta` store, so it survives a relaunch (that's the launch this
// actually matters on). Never used for anything the replica can derive itself — those read
// IndexedDB directly and don't belong here.

import * as idb from './idb.js'
import { hasServer } from './api.js'

const mem = new Map()
const KEY = (k) => 'cache:' + k

/**
 * Call `apply` with the cached value (if any) right away, then again with the fresh one.
 * `apply` must be idempotent — it can be called twice, or once, or (offline, cold) never.
 * Resolves once the network pass settles, so a caller can await a full refresh.
 */
export async function swr(key, fetcher, apply) {
  if (!mem.has(key)) {
    const stored = await idb.getMeta(KEY(key), undefined).catch(() => undefined)
    if (stored !== undefined && stored !== null) mem.set(key, stored)
  }
  if (mem.has(key)) apply(mem.get(key), { stale: true })

  if (!hasServer()) return
  try {
    const fresh = await fetcher()
    mem.set(key, fresh)
    idb.setMeta(KEY(key), fresh).catch(() => {})
    apply(fresh, { stale: false })
  } catch (e) {
    /* offline: whatever we painted from cache stands */
  }
}

/** Drop cached answers whose inputs changed (a new drive, a route exclusion). */
export async function invalidate(prefix = '') {
  for (const k of [...mem.keys()]) {
    if (k.startsWith(prefix)) {
      mem.delete(k)
      idb.setMeta(KEY(k), null).catch(() => {})
    }
  }
}
