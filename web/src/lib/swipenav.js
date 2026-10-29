// Svelte action: a horizontal swipe over the content area steps between the mobile
// tab bar's destinations — swipe left → next tab, swipe right → previous, no wrap at
// the ends. Touch only (desktop has the nav strip). It bails on any gesture that
// begins inside a Leaflet map or a genuinely side-scrollable element, so panning a map
// or scrolling a wide table/chart never also flips the tab.
//
//   <main use:swipenav={{ tabs, active, navigate: (h) => push(h) }}>…</main>
//
// `tabs` is the FULL nav order (Settings last), each { href, hidden }. Stepping skips
// hidden entries, so a swipe never lands on a tab you've hidden from the bar — and if
// you're viewing a hidden tab's page (reached from Settings), a swipe still carries you
// to its nearest visible neighbour instead of doing nothing.
//
// opts: { tabs: {href: string, hidden: boolean}[]  — full nav order,
//         active: string|null — href of the current tab (null on a non-tab route),
//         navigate: (href, dir) => void  — dir is +1 (advanced) / -1 (retreated),
//                                           so the caller can slide the new tab in }
import { overlayOpen } from './scrolllock.js'

const THRESHOLD = 64 // min horizontal travel to count as a swipe (px)
const RATIO = 1.6 // horizontal must beat vertical by this factor (ignores diagonal scrolls)

// Walk from the touch target up to the action node: does an ancestor own the sideways
// gesture (a map, an actually-scrollable horizontal element, or an explicit opt-out)?
function ownsHorizontal(target, node) {
  let el = target
  while (el && el !== node && el.nodeType === 1) {
    if (el.classList?.contains('leaflet-container')) return true
    if (el.hasAttribute?.('data-noswipe')) return true
    if (el.scrollWidth > el.clientWidth + 1) {
      const ox = getComputedStyle(el).overflowX
      if (ox === 'auto' || ox === 'scroll') return true
    }
    el = el.parentElement
  }
  return false
}

// The gesture itself, shared by both actions below: fires cb(+1) on a clean swipe left and
// cb(-1) on a clean swipe right, and stays out of the way of anything that owns the sideways
// drag (a map pan, a side-scrolling chart). Returns its own teardown.
function horizontalSwipe(node, cb) {
  let x0 = 0
  let y0 = 0
  let tracking = false

  function start(e) {
    tracking = false
    if (e.touches.length !== 1) return // ignore pinch / multi-touch
    if (overlayOpen()) return // a modal/popover is up — don't step tabs (or panes) under it
    if (ownsHorizontal(e.target, node)) return
    x0 = e.touches[0].clientX
    y0 = e.touches[0].clientY
    tracking = true
  }
  function end(e) {
    if (!tracking) return
    tracking = false
    const p = e.changedTouches[0]
    if (!p) return
    const dx = p.clientX - x0
    const dy = p.clientY - y0
    if (Math.abs(dx) < THRESHOLD || Math.abs(dx) < Math.abs(dy) * RATIO) return
    cb(dx < 0 ? 1 : -1) // swipe-left advances, swipe-right retreats
  }
  function cancel() {
    tracking = false
  }

  node.addEventListener('touchstart', start, { passive: true })
  node.addEventListener('touchend', end, { passive: true })
  node.addEventListener('touchcancel', cancel, { passive: true })

  return () => {
    node.removeEventListener('touchstart', start)
    node.removeEventListener('touchend', end)
    node.removeEventListener('touchcancel', cancel)
  }
}

const buzz = () => {
  try {
    navigator.vibrate?.(8)
  } catch (err) {}
}

export function swipenav(node, opts = {}) {
  let o = opts
  const off = horizontalSwipe(node, (dir) => {
    const tabs = o.tabs || []
    const i = tabs.findIndex((t) => t.href === o.active)
    if (i < 0) return // not sitting on a top-level tab — nothing to step from
    let j = i + dir
    while (j >= 0 && j < tabs.length && tabs[j].hidden) j += dir // skip hidden tabs
    if (j < 0 || j >= tabs.length) return // clamp at the ends, no wrap
    buzz()
    o.navigate?.(tabs[j].href, dir)
  })
  return {
    update(next) {
      o = next || {}
    },
    destroy: off,
  }
}

/**
 * Svelte action: the same swipe, stepping a LOCAL tab strip in place rather than navigating —
 * the drive-detail panes (Speed / Legs / Roads / Engine). Same guards, so a swipe that starts on
 * the drive's map pans the map and a swipe on the speed chart scrolls the chart; only a swipe
 * over the pane itself changes the pane.
 *
 *   <div use:swipesteps={{ count: tabs.length, index: i, onstep: (j) => (tab = tabs[j].value) }}>
 *
 * opts: { count: number, index: number — current position, onstep: (next, dir) => void }
 * Clamps at both ends (no wrap), matching swipenav.
 */
export function swipesteps(node, opts = {}) {
  let o = opts
  const off = horizontalSwipe(node, (dir) => {
    const n = o.count || 0
    const i = o.index ?? -1
    const j = i + dir
    if (n < 2 || i < 0 || j < 0 || j >= n) return
    buzz()
    o.onstep?.(j, dir)
  })
  return {
    update(next) {
      o = next || {}
    },
    destroy: off,
  }
}
