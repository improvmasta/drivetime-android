// Shared logic for the "label this place" editors (DriveDetail's endpoint rename +
// the Places rows carried identical copies of both halves).
import { api } from './api.js'
import { writeOrQueue, applyOptimistic } from './sync.js'
import { bumpDrives } from './stores.js'

/**
 * Apply a picked candidate <option> onto an edit ({label, address}): the address
 * always fills in; the name only when the label field is still empty. Resets the
 * select so it reads as a picker, not a value. Returns true if anything changed.
 */
export function applyCandidate(edit, selectEl) {
  const o = selectEl.selectedOptions[0]
  if (!o) return false
  if (o.dataset.addr) edit.address = o.dataset.addr
  if (o.dataset.name && !edit.label.trim()) edit.label = o.dataset.name
  selectEl.selectedIndex = 0
  return true
}

/** Save a label at a coordinate (offline-capable). Returns the writeOrQueue result.
 *  The rename lands in the local replica on BOTH paths — queued (via enqueueWrite's
 *  applyOptimistic) and online (here) — so the list reflects it immediately instead
 *  of after the next sync tick. Idempotent; the server row supersedes on down-sync.
 *
 *  `placeId` names the exact place being RENAMED (Places editor, a stop snapped to a
 *  known place). Without it the server/mirror re-derive the target from coordinates,
 *  and their don't-clobber-a-named-neighbour guard reads the place's own old label as
 *  a different place — which made every second edit of a label silently mint a
 *  duplicate instead of saving. Pass it whenever the caller knows which place it is. */
export async function savePlaceLabel(lat, lon, edit, placeId = null) {
  // `edited_ts` (ms) is the edit's own clock: the server's LWW veto (places.set_label) and
  // the replica's pull guard (idb.applyDelta) both compare against it.
  const editedTs = Date.now()
  const body = { lat, lon, label: edit.label, address: (edit.address || '').trim(),
    edited_ts: editedTs, ...(placeId != null ? { place_id: placeId } : {}) }
  const r = await writeOrQueue(() => api.labelPlace(body), 'labelPlace', { body, editedTs })
  if (r.ok && !r.offline) {
    try { await applyOptimistic('labelPlace', { body, editedTs }) } catch (e) {}
  }
  // Naming a place renames an ENDPOINT, and every drive that starts or ends there renders that
  // name in its `start → destination` row. Both callers (Places, DriveDetail) only reloaded
  // themselves, so calling your office "Office" left every drive to it still reading "Elm St" on
  // the list behind — until a tab switch remounted it. Note the automatic geocoder has always
  // bumped after naming endpoints (sync.js, nameNewEndpoints); doing it by hand did not.
  if (r.ok) bumpDrives()
  return r
}
