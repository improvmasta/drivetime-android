// The bulk-action layer behind the selection bar — tag/exclude/clear/merge/hide/delete
// with undo and the delete-confirm state. Drives and Mileage each grew a copy of this
// (~130 duplicated lines that had already drifted: Mileage lost the startTss fast path
// and the empty-selection toast); this factory is the single implementation.
//
//   const ba = createBulkActions(pick, {
//     rows: () => rows,   // current rows in render order: { id, start_ts, tag_id, excluded }
//     reload,             // refetch after a successful action
//   })
//
// Pair it with <SelectionHost {pick} actions={ba} …/> which renders the bar + the
// delete confirm. Undo goes through the global drives revision (stores.bumpDrives)
// so it still refreshes correctly if the user changed tabs before pressing Undo.
import { get } from 'svelte/store'
import { toast, tags as tagsStore, pushUndo, bumpDrives } from './stores.js'
import { tagById } from './purpose.js'
import {
  tagDrives, excludeDrives, resetDrives, hideDrives, mergeDrives, deleteDrives,
  restoreClassification,
} from './driveActions.js'

export function createBulkActions(pick, { rows, reload }) {
  let confirmDel = $state(null) // { ids } pending the delete confirm

  const rowsFor = (ids) => rows().filter((r) => ids.includes(r.id))
  const startTsFor = (ids) => rowsFor(ids).map((r) => r.start_ts).filter((v) => v != null)
  // each drive's classification before an edit, so the undo bar can put it all back
  const priorsFor = (ids) => rowsFor(ids).map((r) => ({ id: r.id, tag_id: r.tag_id, excluded: r.excluded }))
  const after = () => {
    pick.clear()
    reload()
  }
  const offerUndo = (priors, msg) =>
    pushUndo(msg, () => restoreClassification(priors, { done: bumpDrives }))
  const picked = () => {
    if (pick.size) return pick.ids
    toast('Nothing selected', 'bad')
    return null
  }

  function tag(tagId) {
    const ids = picked()
    if (!ids) return
    const priors = priorsFor(ids)
    tagDrives(ids, tagId, {
      tagName: tagId ? tagById(get(tagsStore), tagId)?.name : '',
      startTss: startTsFor(ids),
      done: () => { after(); offerUndo(priors, tagId ? `Tagged ${ids.length}` : `Cleared tag on ${ids.length}`) },
    })
  }
  function exclude(ex = true) {
    const ids = picked()
    if (!ids) return
    const priors = priorsFor(ids)
    excludeDrives(ids, ex, {
      startTss: startTsFor(ids),
      done: () => { after(); offerUndo(priors, `${ex ? 'Excluded' : 'Included'} ${ids.length}`) },
    })
  }
  // Clear (tag panel, top): wipe both the tag and any exclusion → unclassified
  function clear() {
    const ids = picked()
    if (!ids) return
    const priors = priorsFor(ids)
    resetDrives(ids, {
      startTss: startTsFor(ids),
      done: () => { after(); offerUndo(priors, `Cleared ${ids.length}`) },
    })
  }
  function merge() {
    if (pick.size < 2) return toast('Pick ≥2 adjacent drives', 'bad')
    mergeDrives(pick.ids, { startTss: startTsFor(pick.ids), done: after })
  }
  function hide(hidden = true) {
    const ids = picked()
    if (!ids) return
    const startTss = startTsFor(ids)
    hideDrives(ids, hidden, {
      startTss,
      done: () => {
        after()
        pushUndo(hidden ? `Hid ${ids.length}` : `Unhid ${ids.length}`,
          () => hideDrives(ids, !hidden, { startTss, silent: true, done: bumpDrives }))
      },
    })
  }
  // delete → a confirm dialog (app language, not a browser confirm)
  function requestDelete() {
    const ids = picked()
    if (!ids) return
    confirmDel = { ids }
  }
  function confirmDelete() {
    const ids = confirmDel?.ids || []
    const startTss = startTsFor(ids)
    confirmDel = null
    deleteDrives(ids, { startTss, done: after })
  }
  function cancelDelete() {
    confirmDel = null
  }

  return {
    tag, exclude, clear, merge, hide, requestDelete, confirmDelete, cancelDelete,
    get confirmDel() { return confirmDel },
  }
}
