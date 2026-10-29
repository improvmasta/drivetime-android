// Body scroll lock — the app had none, anywhere. Modal, Popover and the notification shade all
// relied on a full-viewport scrim to "hold" the page, but a scrim only swallows CLICKS: a
// touch-drag on it still chains its scroll to the document, so the app slid around behind
// every popup.
//
// This locks the ROOT SCROLLER (<html>) with `overflow: hidden`, deliberately NOT the popular
// `body { position: fixed; top: -scrollY }` trick. That trick shifts the whole document up by
// the scroll offset, and this app's header is `position: sticky` — with no scroll left to stick
// against, the topbar would render at its natural offset, i.e. scrolled clean off the top of the
// screen. Open a popup halfway down the Drives list and the header would vanish. Hiding the root
// overflow freezes the page exactly where it is, and sticky positions hold.
//
// On desktop, hiding the overflow reclaims the scrollbar's width and the content jumps sideways;
// pad it back by exactly that width. On the phone (overlay scrollbars) the width is 0 and this is
// a no-op — which is the case that actually matters.
//
// Refcounted: a confirm can open on top of a Modal, and the page must stay locked until the LAST
// one closes. Callers just do `const release = lock(); … release()`.

let depth = 0
let prevOverflow = ''
let prevPadRight = ''

export function lock() {
  if (depth++ === 0) {
    const html = document.documentElement
    const gutter = window.innerWidth - html.clientWidth
    prevOverflow = html.style.overflow
    prevPadRight = document.body.style.paddingRight
    html.style.overflow = 'hidden'
    if (gutter > 0) document.body.style.paddingRight = `${gutter}px`
  }
  let released = false
  return () => {
    if (released) return // a double-release must not unbalance the refcount
    released = true
    if (--depth === 0) {
      document.documentElement.style.overflow = prevOverflow
      document.body.style.paddingRight = prevPadRight
    }
  }
}

// Svelte $effect helper: `$effect(() => lockScroll())` — the returned release runs on teardown.
export const lockScroll = () => lock()

// True while any overlay is open (Modal, Popover, notification shade — each locks). A
// convenient "is a popup up?" proxy for code that must stand down while one is: e.g. the tab
// swipe (swipenav.js) must not step tabs out from under an open dialog.
export const overlayOpen = () => depth > 0
