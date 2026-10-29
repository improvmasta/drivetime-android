// Svelte action: the full wiring for a selectable list row (Drives + Mileage rows
// carried four copies of this — longpress + click + Enter/Space + button semantics).
//
//   <div class="lrow" class:picked={pick.has(id)} use:selectableRow={{ pick, id, onopen }}>
//
// Tap opens the row (or toggles in select mode via the shared selection machine);
// long-press enters selection / extends the range. The row template keeps only its
// content + the .selcheck box.
//
// An inner control that owns its own press (the per-row tag button) marks its wrapper
// `data-noselect`; presses from inside it neither open the row nor arm the hold. It has
// to opt out this way round because Svelte 5 delegates click/mousedown/touchstart to the
// app root — a child's `stopPropagation()` runs only AFTER this node's own listener.
import { longpress, isIgnored } from './longpress.js'

const IGNORE = '[data-noselect]'

export function selectableRow(node, opts = {}) {
  node.setAttribute('role', 'button')
  node.setAttribute('tabindex', '0')

  const lp = longpress(node, { ignore: IGNORE, onlongpress: () => opts.pick?.longPress(opts.id) })
  const activate = (e) => {
    if (isIgnored(e, IGNORE)) return
    opts.pick?.tap(opts.id, e, opts.onopen)
  }
  const onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      activate(e)
    }
  }
  node.addEventListener('click', activate)
  node.addEventListener('keydown', onkeydown)

  return {
    update(next) {
      opts = next || {}
      lp.update({ ignore: IGNORE, onlongpress: () => opts.pick?.longPress(opts.id) })
    },
    destroy() {
      lp.destroy()
      node.removeEventListener('click', activate)
      node.removeEventListener('keydown', onkeydown)
    },
  }
}
