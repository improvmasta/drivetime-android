import { writable } from 'svelte/store'

// Bottom-bar / navigation model. The four primary destinations can be reordered and
// hidden from the mobile tab bar (hidden ones surface in the Settings screen); Settings
// is always the last tab and is never reorderable or hideable — it's how you reach these
// very controls.
// `svg` is the inner path markup for a 24×24 viewBox, rendered by the mobile tab bar
// (the desktop nav is text-only). Material-style glyphs — recognisable at tab size.
const ICON = {
  car: '<path d="M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.21.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8l-2.08-5.99zM6.5 16c-.83 0-1.5-.67-1.5-1.5S5.67 13 6.5 13s1.5.67 1.5 1.5S7.33 16 6.5 16zm11 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zM5 11l1.5-4.5h11L19 11H5z"/>',
  route: '<path d="M19 15.18V7c0-2.21-1.79-4-4-4s-4 1.79-4 4v10c0 1.1-.9 2-2 2s-2-.9-2-2V8.82C8.16 8.4 9 7.3 9 6c0-1.66-1.34-3-3-3S3 4.34 3 6c0 1.3.84 2.4 2 2.82V17c0 2.21 1.79 4 4 4s4-1.79 4-4V7c0-1.1.9-2 2-2s2 .9 2 2v8.18C15.84 15.6 15 16.7 15 18c0 1.66 1.34 3 3 3s3-1.34 3-3c0-1.3-.84-2.4-2-2.82zM6 7c-.55 0-1-.45-1-1s.45-1 1-1 1 .45 1 1-.45 1-1 1zm12 12c-.55 0-1-.45-1-1s.45-1 1-1 1 .45 1 1-.45 1-1 1z"/>',
  paid: '<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm.88 15.76V19h-1.75v-1.29c-.74-.18-2.39-.77-3.02-2.96l1.65-.67c.06.22.58 2.09 2.4 2.09.93 0 1.98-.48 1.98-1.61 0-.96-.7-1.46-2.28-2.03-1.1-.39-3.35-1.03-3.35-3.31 0-.1.01-2.4 2.62-2.96V5h1.75v1.24c1.84.32 2.51 1.79 2.66 2.23l-1.58.67c-.11-.35-.59-1.34-1.9-1.34-.7 0-1.81.37-1.81 1.39 0 .95.86 1.31 2.64 1.9 2.4.83 3.01 2.05 3.01 3.45 0 2.63-2.5 3.13-3.02 3.22z"/>',
  place: '<path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/>',
  gear: '<path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/>',
}
export const NAV_ITEMS = [
  { id: 'drives', href: '/', label: 'Drives', svg: ICON.car, match: (p) => p === '/' || p.startsWith('/drive') },
  // Insights replaced Commute (INSIGHTS P2): comparable legs + advanced stats, phone-complete.
  // The id stays 'commute' so a saved nav order/hidden config keeps the user's arrangement.
  { id: 'commute', href: '/insights', label: 'Insights', svg: ICON.route, match: (p) => p.startsWith('/insights') },
  { id: 'mileage', href: '/mileage', label: 'Mileage', svg: ICON.paid, match: (p) => p.startsWith('/mileage') },
  { id: 'places', href: '/places', label: 'Places', svg: ICON.place, match: (p) => p.startsWith('/places') },
]
export const MORE_ITEM = { id: 'more', href: '/settings', label: 'Settings', svg: ICON.gear, match: (p) => p.startsWith('/settings') }

const KEY = 'dt_nav'
const DEFAULT = () => ({ order: NAV_ITEMS.map((n) => n.id), hidden: [] })

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY))
    if (!v || !Array.isArray(v.order)) return DEFAULT()
    // Keep only ids we still ship, then append any newly-added destinations so a saved
    // config never drops a tab that shipped in a later build.
    const known = new Set(NAV_ITEMS.map((n) => n.id))
    const order = v.order.filter((id) => known.has(id))
    for (const n of NAV_ITEMS) if (!order.includes(n.id)) order.push(n.id)
    const hidden = Array.isArray(v.hidden) ? v.hidden.filter((id) => known.has(id)) : []
    return { order, hidden }
  } catch (e) {
    return DEFAULT()
  }
}

export const navConfig = writable(load())
navConfig.subscribe((v) => {
  try { localStorage.setItem(KEY, JSON.stringify(v)) } catch (e) {}
})

const byId = Object.fromEntries(NAV_ITEMS.map((n) => [n.id, n]))

/** Primary items in the user's configured order (excludes More). */
export function orderedItems(c) {
  return c.order.map((id) => byId[id]).filter(Boolean)
}

// ---- mutations used by Settings ----
export function moveTab(id, dir) {
  navConfig.update((c) => {
    const order = [...c.order]
    const i = order.indexOf(id)
    const j = i + dir
    if (i < 0 || j < 0 || j >= order.length) return c
    ;[order[i], order[j]] = [order[j], order[i]]
    return { ...c, order }
  })
}
export function toggleTab(id) {
  navConfig.update((c) => ({
    ...c,
    hidden: c.hidden.includes(id) ? c.hidden.filter((x) => x !== id) : [...c.hidden, id],
  }))
}
export function resetNav() {
  navConfig.set(DEFAULT())
}
