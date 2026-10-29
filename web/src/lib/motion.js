// Reduced-motion, in one place.
//
// `prefers-reduced-motion` is a request to drop *travel*, not a request for hard cuts: a
// snackbar that appears with no transition at all reads as a rendering glitch, and the user
// loses the cue that something arrived. So every reduced-motion path here degrades to a plain
// opacity cross-fade — the change still announces itself, nothing slides.
//
// Read at call time, not module load: the OS setting can flip mid-session.
import { fade } from 'svelte/transition'

export function reducedMotion() {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
}

/**
 * Wrap a Svelte transition so it cross-fades under reduced motion.
 *
 *   const t = softly(fly, { y: 12, duration: 180 })
 *   <div transition:t>…</div>
 *
 * The fade inherits the motion transition's duration unless `fadeMs` overrides it.
 */
export function softly(fn, params = {}, fadeMs = null) {
  return (node, args) =>
    reducedMotion()
      ? fade(node, { duration: fadeMs ?? params.duration ?? 150 })
      : fn(node, params, args)
}
