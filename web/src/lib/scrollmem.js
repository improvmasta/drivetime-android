// Where you left a list.
//
// Opening a drive UNMOUNTS the list behind it — the router swaps Drives/Mileage out for
// DriveDetail (the copy you can see behind the card is a second, inert mount, App.svelte's
// `BehindView`). So coming back re-mounts the list from scratch and it paints at the top, which
// on a long ledger means scrolling back down to where you were every single time you look at a
// drive. Browsers restore scroll for a real back-navigation; a hash-router route swap isn't one.
//
// So the position is remembered here, in memory, keyed by the list. It deliberately does NOT
// persist across a reload: "carry on where I was" is about this session's train of thought, and
// a day-old scroll offset restored into a list that has since changed length is noise.
//
//   $effect(() => rememberOnScroll('drives'))     // save while mounted
//   const y = recallScroll('drives')              // restore once the rows are painted
//
// The reason saving is a live scroll listener rather than a save-on-exit is that a list has more
// exits than the one we'd remember to instrument: a row tap, a tab swipe, the tab bar, BACK.
const mem = new Map()

export const recallScroll = (key) => mem.get(key) || 0
export const forgetScroll = (key) => mem.delete(key)

/**
 * Track the window's scroll into `key` for as long as the caller lives. Returns a teardown, so
 * it drops straight into a Svelte `$effect`. Throttled to one write per frame — a scroll fires
 * these by the dozen.
 */
export function rememberOnScroll(key) {
  let raf = 0
  const onScroll = () => {
    if (raf) return
    raf = requestAnimationFrame(() => {
      raf = 0
      mem.set(key, window.scrollY || 0)
    })
  }
  window.addEventListener('scroll', onScroll, { passive: true })
  return () => {
    window.removeEventListener('scroll', onScroll)
    if (raf) cancelAnimationFrame(raf)
  }
}
