// One multi-select state machine for every drive list (Drives + Mileage). Both
// tabs used to hand-roll their own copy — same idea, subtly divergent range /
// select-all / entry logic. This is the single source of truth so they behave
// identically: long-press (or the Select button) to enter, tap to toggle, hold or
// shift-click for a range, keyed by stable id.
//
//   let ids = $derived(rows.map((r) => r.id))   // reactive, in render order
//   const pick = createSelection(() => ids)
//   ... pick.active, pick.has(id), pick.size, pick.ids, pick.allSelected
//
// `getIds` must return the current id list in the same order the rows render, so a
// range can span day dividers / groups. Runes work here because the file is
// `.svelte.js`.
import { pushOverlay } from './backstack.js'

export function createSelection(getIds) {
  let active = $state(false)
  let sel = $state(new Set())
  let anchor = $state(null) // last-touched index, the pivot for a range

  const list = () => getIds() || []
  const idxOf = (id) => list().indexOf(id)

  // Hardware/browser BACK should leave selection mode before it changes tabs. Register
  // with the shared back stack while active (below any dialog opened while selecting, so a
  // back press closes that dialog first, then a second press exits selection). See
  // lib/backstack.js.
  if (typeof window !== 'undefined') {
    $effect(() => {
      if (!active) return
      return pushOverlay(() => clear())
    })
  }

  function enter(id = null) {
    active = true
    if (id != null) {
      sel = new Set([id])
      anchor = idxOf(id)
    }
  }
  function clear() {
    active = false
    sel = new Set()
    anchor = null
  }
  function toggle(id) {
    const s = new Set(sel)
    s.has(id) ? s.delete(id) : s.add(id)
    sel = s
    anchor = idxOf(id)
  }
  // extend the selection from the anchor to `id` (touch hold-to-extend / shift-click)
  function rangeTo(id) {
    const l = list()
    const i = l.indexOf(id)
    if (i < 0 || anchor == null) return toggle(id)
    const [lo, hi] = anchor < i ? [anchor, i] : [i, anchor]
    const s = new Set(sel)
    for (let k = lo; k <= hi; k++) s.add(l[k])
    sel = s
    anchor = i
  }
  // a plain tap: outside select mode run `onopen(id)` (open the row); inside it
  // toggles, or extends when shift is held (desktop).
  function tap(id, ev, onopen) {
    if (!active) return onopen?.(id)
    if (ev?.shiftKey && anchor != null) return rangeTo(id)
    toggle(id)
  }
  // long-press: enter selecting this row, or extend the range if already selecting.
  function longPress(id) {
    active ? rangeTo(id) : enter(id)
  }
  function selectAll() {
    const l = list()
    sel = l.length && sel.size >= l.length ? new Set() : new Set(l)
    anchor = null
  }
  // Drop selected ids that no longer exist in the list — call after a reload/filter
  // change so a bulk action can never hit rows that aren't on screen (a stale Set
  // once let "Delete 3" purge drives the user could no longer see).
  function prune() {
    if (!sel.size) return
    const l = new Set(list())
    const s = new Set([...sel].filter((id) => l.has(id)))
    if (s.size !== sel.size) {
      sel = s
      anchor = null
    }
  }

  return {
    get active() { return active },
    get size() { return sel.size },
    get ids() { return [...sel] },
    get allSelected() { const l = list(); return l.length > 0 && sel.size >= l.length },
    has: (id) => sel.has(id),
    enter, clear, toggle, rangeTo, tap, longPress, selectAll, prune,
  }
}
