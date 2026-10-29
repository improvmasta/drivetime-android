import { writable, derived } from 'svelte/store'
import { api } from './api.js'
import { invalidate } from './netcache.js'
import { tagsLocal, vehiclesLocal } from './sync.js'
import { getPref, setPref } from './prefs.js'

// ---- live ingest connection (header pill) ----
export const connection = writable(null)
// Did the last poll actually reach the server? null = not asked yet. The pill only appears
// when something is WRONG, so it needs this: `connection` keeps its last-known value on a
// failed tick (deliberately — one dropped request shouldn't blank the state), which means a
// server that has gone away is invisible in `connection` alone.
export const connOk = writable(null)
let connTimer = null

export function startConnectionPoll() {
  if (connTimer) return
  const tick = async () => {
    // A backgrounded phone (screen off, app not visible) has nobody to show the pill to.
    // Unguarded, this woke the radio every 8 seconds forever — to update a header icon.
    if (typeof document !== 'undefined' && document.hidden) return
    try {
      connection.set(await api.connection())
      connOk.set(true)
    } catch (e) {
      /* keep last state on transient error */
      connOk.set(false)
    }
  }
  tick()
  connTimer = setInterval(tick, 8000)
  // Foregrounding refreshes it at once rather than waiting out the interval.
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tick()
    })
  }
}

// ---- mileage tags (shared across Mileage / Drives / DriveDetail) ----
// Suggested colours for new tags (any hex is accepted). A client constant now — it was a
// server constant (mileage.PALETTE) fetched per load, which made the palette the last thing
// still rendering off a server answer.
export const TAG_PALETTE = ['#46c463', '#4cc2ff', '#e7a417', '#f2607a', '#b98cff', '#35c6b0',
  '#ff8a5c', '#7f8ea3']
export const tags = writable([])
export const tagPalette = writable(TAG_PALETTE)
export async function loadTags() {
  // `mileage_tags` replicates two-way, so the replica is the whole answer — a tag edited
  // elsewhere arrives through the sync pull like every other row, never a side-channel fetch.
  const local = await tagsLocal().catch(() => [])
  tags.set(local)
  return local
}

// ---- vehicles (shared across Settings / Drives / Mileage / DriveDetail) ----
// The multi-vehicle registry (vehicles.js owns the CRUD; this is the shared view of it).
export const vehicles = writable([])
export async function loadVehicles() {
  // The registry replicates and rides the normal sync pull into the replica, so (unlike tags)
  // there is no separate list endpoint — the local read is authoritative online or off.
  const local = await vehiclesLocal().catch(() => [])
  vehicles.set(local)
  return local
}

// A quick id → vehicle lookup for chips (name/color) across the app.
export const vehiclesById = derived(vehicles, ($v) => new Map($v.map((x) => [x.id, x])))

// ---- toasts ----
export const toasts = writable([])
let toastId = 0
export function toast(message, kind = 'info', ms = 2600) {
  const id = ++toastId
  toasts.update((t) => [...t, { id, message, kind }])
  setTimeout(() => toasts.update((t) => t.filter((x) => x.id !== id)), ms)
}

// ---- undo snackbar (a single, replaceable pending undo) ----
// Every mutation that changes drives offers a few seconds to take it back. Newer
// changes replace the pending one (last-change-wins — the common bulk-edit flow).
export const undoState = writable(null) // { id, message, fn } | null
let undoId = 0
let undoTimer = null
export function pushUndo(message, fn, ms = 6000) {
  if (undoTimer) clearTimeout(undoTimer)
  const id = ++undoId
  undoState.set({ id, message, fn })
  undoTimer = setTimeout(() => {
    undoState.update((u) => (u && u.id === id ? null : u))
  }, ms)
}
export function clearUndo() {
  if (undoTimer) clearTimeout(undoTimer)
  undoTimer = null
  undoState.set(null)
}
export async function runUndo() {
  let cur
  undoState.update((u) => ((cur = u), null))
  if (undoTimer) clearTimeout(undoTimer)
  undoTimer = null
  try {
    await cur?.fn?.()
  } catch (e) {
    toast("Couldn't undo", 'bad')
  }
}

// ---- cross-view drive invalidation ----
// An undo (or any late mutation) can land after the view that initiated it was
// unmounted — its captured `reload` would repaint a dead component and the mounted
// view would go stale. Mutators bump this; whichever drive view is mounted reloads.
export const drivesRev = writable(0)
// Coalesced. A single user action legitimately bumps several times — `resetDrives` is two writes,
// an undo restores each prior-state group separately, a sync tick can land a delta and a rebuild —
// and each bump costs a mounted Drives *and* Mileage a full replica re-read (every drive in the
// period, then the mileage report re-derived over it). Un-coalesced that is four of those for one
// tap of Undo, which on a phone with a few hundred drives is visible. The frame's worth of delay
// is not: nothing reads `drivesRev` synchronously, and the views repaint from an effect anyway.
let bumpT = null
export const bumpDrives = () => {
  // Any drive edit (merge, hide, delete, exclude-from-route) can move a route's fork tree and
  // typical times, so the cached route-graph / timing / overview answers are no longer valid.
  // Invalidated immediately, NOT on the timer: a caller that bumps and then reads must not be
  // served the stale cache in the gap.
  invalidate()
  if (bumpT) return
  bumpT = setTimeout(() => {
    bumpT = null
    drivesRev.update((n) => n + 1)
  }, 30)
}

// ---- tag order (shared, remembered arrangement of the tag chips) ----
// The Tag panel on Drives + Mileage lets you drag the chips into the order you
// like; it's persisted so the tags you reach for sit where you left them.
const TAG_ORDER_KEY = 'dt_tag_order'
function loadTagOrder() {
  try {
    return JSON.parse(getPref(TAG_ORDER_KEY, '[]')) || []
  } catch (e) {
    return []
  }
}
export const tagOrder = writable(loadTagOrder())
export function setTagOrder(ids) {
  const clean = [...new Set(ids.map((n) => Number(n)))]
  tagOrder.set(clean)
  setPref(TAG_ORDER_KEY, JSON.stringify(clean))
}
// tags sorted by the remembered order; unseen tags keep their natural order at the end
export const orderedTags = derived([tags, tagOrder], ([$tags, $order]) => {
  const rank = new Map($order.map((id, i) => [id, i]))
  return [...$tags].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : Infinity
    const rb = rank.has(b.id) ? rank.get(b.id) : Infinity
    return ra - rb
  })
})
