// Svelte action: fire `onlongpress` after a stationary press-and-hold (touch or
// mouse). Cancels the moment the pointer moves past a small slop, so a scroll or a
// horizontal swipe never trips it. After firing it swallows the click the browser
// synthesises on release, so a long-press to select never also opens the row.
//
//   <div use:longpress={{ onlongpress: () => enterSelect(t), disabled: false }}>…</div>
//
// opts: { onlongpress: () => void, delay?: ms (default 420), slop?: px (default 10),
//         disabled?: bool, ignore?: css selector — a press starting inside a matching
//         descendant never arms the hold (see selectableRow's `[data-noselect]`) }
// Two shared, document-level capture listeners back every row (a 300-row list must
// not attach 300 window listeners):
//   • click  — eats the one click the browser synthesises after a long-press fires,
//     so the hold selects without also opening the row.
//   • selectstart — while any row is pressed, cancels the native text-selection /
//     magnifier the WebView starts on a long hold (some Android WebViews ignore the
//     CSS `user-select: none`, so belt-and-suspenders here at the document root
//     catches it wherever the selection begins).
let suppressNextClick = false
let suppressTimer = null // auto-clears the flag so a stale latch can't eat a later tap
let pressing = 0 // rows currently held down (a press is in progress)
let liveRows = 0

function swallowShared(e) {
  if (!suppressNextClick) return
  clearSuppress()
  e.stopPropagation()
  e.preventDefault()
}
function clearSuppress() {
  suppressNextClick = false
  if (suppressTimer != null) {
    clearTimeout(suppressTimer)
    suppressTimer = null
  }
}
function blockSelect(e) {
  if (pressing > 0 || suppressNextClick) e.preventDefault()
}

// Did this event start inside an opted-out descendant? Svelte 5 DELEGATES click,
// mousedown and touchstart to the app root, so a child's `e.stopPropagation()` runs
// long after a listener attached directly to an ancestor node (like ours) has already
// fired — a child can't stop us by stopping propagation. Ancestors must ask instead.
export function isIgnored(e, selector) {
  if (!selector) return false
  const t = e.target
  return !!(t && t.closest && t.closest(selector) && t.closest(selector) !== e.currentTarget)
}

export function longpress(node, opts = {}) {
  let timer = null
  let pressed = false // this node currently counts toward `pressing`
  let startX = 0
  let startY = 0

  const delay = () => opts.delay ?? 420
  const slop = () => opts.slop ?? 10

  function cancel() {
    if (timer != null) {
      clearTimeout(timer)
      timer = null
    }
  }
  // release: drop this node's contribution to the shared press count and stop the timer
  function endPress() {
    if (pressed) {
      pressed = false
      if (pressing > 0) pressing--
    }
    cancel()
  }
  function fire() {
    timer = null
    suppressNextClick = true
    // The synthetic click lands within ~350ms of release; clear the flag a little
    // later so it can NEVER linger and swallow an unrelated tap (the bug where the
    // first press of "+ Tag" or a per-row tag button did nothing and you had to
    // press twice, or the press landed on a row and opened the drive).
    if (suppressTimer != null) clearTimeout(suppressTimer)
    suppressTimer = setTimeout(clearSuppress, 600)
    try {
      navigator.vibrate?.(12)
    } catch (e) {}
    opts.onlongpress?.()
  }
  function down(e) {
    clearSuppress() // a fresh gesture starts clean — never inherit a stale latch
    if (opts.disabled || isIgnored(e, opts.ignore)) return
    if (e.button != null && e.button !== 0) return // primary press only
    const p = e.touches ? e.touches[0] : e
    startX = p.clientX
    startY = p.clientY
    if (!pressed) {
      pressed = true
      pressing++
    }
    cancel()
    timer = setTimeout(fire, delay())
  }
  function move(e) {
    if (timer == null) return
    const p = e.touches ? e.touches[0] : e
    if (Math.abs(p.clientX - startX) > slop() || Math.abs(p.clientY - startY) > slop()) cancel()
  }

  node.addEventListener('touchstart', down, { passive: true })
  node.addEventListener('touchmove', move, { passive: true })
  node.addEventListener('touchend', endPress, { passive: true })
  node.addEventListener('touchcancel', endPress, { passive: true })
  node.addEventListener('mousedown', down)
  node.addEventListener('mousemove', move)
  node.addEventListener('mouseup', endPress)
  node.addEventListener('mouseleave', endPress)
  if (liveRows++ === 0) {
    window.addEventListener('click', swallowShared, true)
    document.addEventListener('selectstart', blockSelect, true)
  }

  return {
    update(next) {
      opts = next || {}
    },
    destroy() {
      endPress()
      node.removeEventListener('touchstart', down)
      node.removeEventListener('touchmove', move)
      node.removeEventListener('touchend', endPress)
      node.removeEventListener('touchcancel', endPress)
      node.removeEventListener('mousedown', down)
      node.removeEventListener('mousemove', move)
      node.removeEventListener('mouseup', endPress)
      node.removeEventListener('mouseleave', endPress)
      if (--liveRows === 0) {
        window.removeEventListener('click', swallowShared, true)
        document.removeEventListener('selectstart', blockSelect, true)
      }
    },
  }
}
