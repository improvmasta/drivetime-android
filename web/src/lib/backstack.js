// One back-navigation stack for the whole app, so the hardware/browser BACK button
// behaves predictably everywhere (NATIVE_APP.md / the native shell's onBackPressed):
//
//   1. an open dialog closes (topmost first, one press each)
//   2. an active multi-select exits
//   3. from any non-home route, jump to the first tab (Drives, '/')
//   4. on the home tab with nothing open, do NOTHING — back never closes the app
//
// Dismissable layers (dialogs via Modal.svelte / Popover.svelte, the selection
// machine) register a close fn while open and unregister when gone.
//
// - Native shell: it calls `window.__dtHandleBack()` on every back press (see App.svelte),
//   which consults hasOverlay()/popOverlay() then the route. No history entries are used.
// - Plain browser: each open overlay pushes one history entry; a browser back press pops
//   it and closes the topmost overlay (the proven single-overlay dance from the old
//   selection code, generalised to a LIFO stack). Closing via the UI consumes its own
//   entry so a later back press isn't wasted.
const stack = []
let consuming = false // true while WE call history.back() to reclaim our own marker

const isNative = () => typeof window !== 'undefined' && !!window.DrivetimeNative

/** Register a close handler for an open overlay. Returns an unregister fn (safe to call
 *  more than once) — use it as a Svelte `$effect` cleanup:
 *    $effect(() => { if (open) return pushOverlay(() => (open = false)) }) */
export function pushOverlay(closeFn) {
  const entry = { closeFn, marker: false }
  stack.push(entry)
  if (!isNative() && typeof history !== 'undefined') {
    entry.marker = true
    history.pushState({ dtBack: true }, '')
  }
  return () => unregister(entry)
}

function unregister(entry) {
  const i = stack.indexOf(entry)
  if (i < 0) return
  stack.splice(i, 1)
  // Web + closed via the UI (scrim/Escape/button): reclaim the history entry we pushed so
  // the next back press isn't a dead one.
  if (entry.marker) {
    entry.marker = false
    if (!isNative() && typeof history !== 'undefined' && history.state && history.state.dtBack) {
      consuming = true
      history.back()
    }
  }
}

export function hasOverlay() {
  return stack.length > 0
}

/** Close the topmost overlay. The close fn flips the owner's state, whose own cleanup
 *  then unregisters the (already-removed) entry — idempotent. */
export function popOverlay() {
  const entry = stack.pop()
  if (!entry) return false
  entry.marker = false
  try {
    entry.closeFn()
  } catch (e) {}
  return true
}

// Browser back button: pop the topmost overlay (native uses __dtHandleBack instead).
if (typeof window !== 'undefined' && !isNative()) {
  window.addEventListener('popstate', () => {
    if (consuming) {
      consuming = false
      return
    }
    if (stack.length) {
      const entry = stack.pop()
      entry.marker = false // its history entry was just popped by this back press
      try {
        entry.closeFn()
      } catch (e) {}
    }
  })
}
