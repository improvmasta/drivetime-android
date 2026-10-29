// One place for every drive mutation — tag, exclude, hide, merge, delete, reset.
// Drives, Mileage, and DriveDetail all called the same `writeOrQueue → toast →
// reload` shape inline (~15 near-identical copies with drifting toast copy). These
// wrappers make the behaviour and wording identical everywhere.
//
//   await tagDrives(ids, tagId, { tagName, startTss, done })
//
// opts:
//   done    — called after a successful write (refresh the list)
//   startTss— optional start_ts keys; resolved from the replica when omitted. Always
//             sent alongside the ids: start_ts is the drive's stable identity, and the
//             only one the server can honor for a phone-owned drive (local 'L…' id).
//   silent  — suppress the success toast (per-row inline edits that reload quietly)
//   tagName — the tag's display name, for the tag/clear toast copy
import {
  writeOrQueue, tssForIds, purgeDrivesLocal, applyOptimistic, hasFixesFor,
  driveIdSpanning, tripLocal,
} from './sync.js'
import { rebuildLocal, localId } from './localseg.js'
import * as idb from './idb.js'
import { buildManualRecord, putManual, dropManual } from './manual.js'
import { toast, bumpDrives, pushUndo } from './stores.js'
import { api, hasServer } from './api.js'

// run the write (online or queued), toast the outcome, refresh. `good` may be a
// function of the result so the copy can note the offline path. `make` builds the
// api call from the payload AFTER startTss resolution, so online calls carry the
// stable keys too. `before` runs once the stable keys exist but before the write, for
// the replica surgery that `writeOrQueue` only performs on its offline branch.
// `bump` (default on): tell every mounted view the drive data moved. This lives HERE, in the one
// function every drive mutation passes through, rather than at the call sites — the call sites are
// exactly where it kept being forgotten. A tag applied from the notification centre, a live Split
// from the drive HUD, and an edit made in DriveDetail all wrote to the replica and left the list
// mounted behind them showing the old rows, because each had to remember to pass `done` and none
// of them did. `done` is the *initiating* view's callback; the bump is everybody else's.
//
// `recut` opts out (bump: false) and bumps itself — it re-segments AFTER commit returns, so a bump
// here would repaint the lists from boundaries that are about to change.
async function commit({ make, kind, payload, good, done, silent, before, after, bump = true }) {
  if (!payload.startTss?.length && payload.ids?.length) {
    try {
      payload = { ...payload, startTss: await tssForIds(payload.ids) }
    } catch (e) {} // no replica (plain browser first load) — ids alone are fine there
  }
  // Stamp the edit time once, here — so the online call and the queued replay carry the SAME
  // edit time. Only purpose/mileageExclude consume it (edit-time LWW); harmless on the rest.
  payload = { ...payload, editedTs: payload.editedTs ?? Date.now() }
  if (before) {
    try {
      await before(payload)
    } catch (e) {} // no replica — nothing local to reconcile
  }
  const r = await writeOrQueue(() => make(payload), kind, payload)
  if (r.ok) {
    if (!silent && good) toast(typeof good === 'function' ? good(r) : good, 'good')
    if (bump) bumpDrives()
    // `after` runs with the RESOLVED payload (startTss/editedTs filled in) BEFORE `done`, so a
    // caller that reloads in `done` sees a replica that already reflects the write. `writeOrQueue`
    // only touches the replica on its offline branch; an online write leaves it stale until the
    // next down-sync — hence this hook for the online path (see saveDriveNote).
    if (after) { try { await after(r, payload) } catch (e) {} }
    done?.()
  } else {
    toast(`Couldn't save${r.status ? ` (${r.status})` : ''}`, 'bad')
  }
  return r
}
// The confirmation text for an edit. This is a phone-primary, local-first app: every write lands
// locally first and syncs when it can, so "(offline — will sync)" was on the happy path constantly
// and read as a warning about something that's just... how the app works. Dropped — the toast says
// what happened, not how the plumbing carried it.
const off = (r, s) => s

// `source` marks provenance: omitted → 'user'; pass 'rule:<id>' when the auto-tagging
// engine applies a tag, so the server (and replica) record it and a rule can never
// overwrite a manual choice. Rule application is always `silent`.
export function tagDrives(ids, tagId, { tagName, note = '', startTss, done, silent, source } = {}) {
  return commit({
    make: (p) => api.setPurpose(p.ids, p.tagId, p.note, p.startTss, p.editedTs, p.source),
    kind: 'purpose',
    payload: { ids, startTss, tagId, note, ...(source ? { source } : {}) },
    good: (r) => off(r, tagId ? `Tagged ${ids.length} as ${tagName}` : `Cleared tag on ${ids.length}`),
    done, silent,
  })
}

export function excludeDrives(ids, excluded, { startTss, done, silent } = {}) {
  return commit({
    make: (p) => api.setMileageExcluded(p.ids, p.excluded, p.startTss, p.editedTs),
    kind: 'mileageExclude',
    payload: { ids, startTss, excluded },
    good: (r) => off(r, `${excluded ? 'Excluded' : 'Included'} ${ids.length}`),
    done, silent,
  })
}

export function hideDrives(ids, hidden, { startTss, done, silent } = {}) {
  return commit({
    make: (p) => api.hideTrips(p.ids, p.hidden, p.startTss, p.editedTs),
    kind: 'hide',
    payload: { ids, startTss, hidden },
    good: (r) => off(r, hidden ? `Hid ${ids.length}` : `Unhid ${ids.length}`),
    done, silent,
  })
}

// Merging is a re-cut like the other three (it moves a boundary), so it goes through `recut` —
// which resegments the replica and offers the undo. It used to be a plain `commit`, which is why
// a merge was the one track edit with no way back except hunting for the ⋯ menu on the drive it
// had just made.
export async function mergeDrives(ids, { startTss, done, silent, noUndo } = {}) {
  // Resolve the stable keys BEFORE the write, not inside the undo: the merge re-cuts the drives,
  // and the ids the caller handed us stop existing the moment it lands. Reading them afterwards
  // resolves to nothing, and the Undo button would have quietly done nothing at all.
  const tss = await resolveTss({ ids, startTss })
  const n = tss.length || ids?.length || 0
  return recut({
    make: (p) => api.mergeTrips(p.ids, p.startTss),
    kind: 'merge',
    payload: { ids, startTss: tss },
    // No stable keys (a plain browser with no replica, addressing drives by id alone) → no undo
    // offered, rather than an Undo button with nothing behind it.
    undoMsg: noUndo || !tss.length ? null : `Merged ${n} drives into one`,
    // Undoing a merge is unmerging the drive it produced — so find that drive (it spans the first
    // leg's start) and run the real inverse on it, rather than reconstructing the boundary keys
    // here. That also undoes the merge's hidden-leg chaining, which those keys don't describe.
    undo: async () => {
      const t = await tripAtTs(tss[0])
      if (t) await unmergeDrive(t, { noUndo: true })
    },
    good: () => 'Merged',
    done, silent,
  })
}

// The server can't finish a delete for us: the phone holds the raw fixes the drive was
// segmented from, so they (and the drive's markers) must go locally too, on BOTH the online
// and the queued path — hence `before` rather than relying on writeOrQueue's offline branch.
export function deleteDrives(ids, { startTss, done, silent } = {}) {
  return commit({
    make: (p) => api.deleteTrips(p.ids, p.startTss),
    kind: 'delete',
    payload: { ids, startTss },
    before: (p) => purgeDrivesLocal(p.ids, p.startTss),
    good: (r) => off(r, `Deleted ${ids.length} drive${ids.length > 1 ? 's' : ''}`),
    done, silent,
  })
}

// ---- the re-cut edits: unmerge, split, rejoin, dismiss ----
//
// These four don't set a flag on a drive — they move a boundary, and it is the PHONE's segmenter
// that re-derives drives from it. So the overlay row has to land in the replica and the drives be
// re-segmented right now, on the online path too. `writeOrQueue` only writes the replica when it
// queues (the server is the authority for a flag), and waiting for the edit to come back down the
// sync journal means the next `rebuildLocal()` — seconds away — undoes it on screen first.
//
// Applied only once the write is accounted for, never before: a definitive server rejection would
// otherwise leave a boundary in the replica that no down-sync can ever contradict, because the
// server never had it to tombstone.
//
// EVERY re-cut is undoable, and the undo bar — not a toast — is how it reports itself. These four
// operations are exact inverses of each other in pairs (split ⇄ rejoin, merge ⇄ unmerge), all of
// them keyed on timestamps that survive the re-segmentation, so "take that back" is always just
// the other one of the pair run on the same boundary. Before this, undoing a split meant noticing
// that a *different* drive had appeared, opening it, and finding "Rejoin halves" in an overflow
// menu — which is a lot to ask of someone who has just realised they cut in the wrong place. A
// toast that says "Split into two drives" and then vanishes is a notification; an undo bar is a
// way out. So `undo` replaces `good`, and the toast only survives for the offline note.
//
// `undo` runs its inverse with noUndo, so an undo doesn't stack another undo bar behind itself.
async function recut({ kind, payload, make, good, done, silent, resegment = true, undo = null, undoMsg = null }) {
  // bump: false — the boundaries the lists would repaint from are about to move (below). Bumping
  // here would paint the pre-split drive, and nothing would repaint it after the re-cut landed.
  const r = await commit({ make, kind, payload, good, silent: silent || !!undoMsg, bump: false })
  if (!r.ok) return r
  try {
    if (!r.offline) await applyOptimistic(kind, payload) // the queued path already did
    if (resegment) await rebuildLocal()
  } catch (e) {} // no replica (a plain browser) — the server's own rebuild is the answer there
  bumpDrives() // now the drives are re-cut: every mounted list re-reads them
  if (undoMsg && undo && !silent) {
    pushUndo(off(r, undoMsg), async () => {
      await undo()
      bumpDrives()
    })
  }
  done?.()
  return r
}

/** The drive that currently spans a moment — the only stable way to find a drive again after a
 *  re-cut has re-minted every id around it. Replica first (the phone owns drive identity), the
 *  server as the fallback a plain browser needs. */
async function tripAtTs(ts) {
  if (ts == null) return null
  let id = null
  try { id = await driveIdSpanning(ts) } catch (e) {}
  if (id == null) return null
  try { return await tripLocal(id) } catch (e) {}
  try { return await api.trip(id) } catch (e) {}
  return null
}

/** The stable start_ts keys for an edit, sorted — resolved from the replica when the caller only
 *  had volatile ids. Same resolution `commit` does, hoisted so an undo can use it too. */
async function resolveTss({ ids, startTss }) {
  const tss = startTss?.length ? startTss : await tssForIds(ids || []).catch(() => [])
  return [...tss].sort((a, b) => a - b)
}

/** Re-cutting a drive means re-segmenting it — which needs the raw fixes. An online server has
 *  its own copy (and pre-app / other-device drives only ever existed there), so it can always do
 *  it. Offline, only the phone can, and only while it still holds the fixes: a sealed drive whose
 *  buffer was trimmed can't be re-cut on device. Say so rather than queue an edit that can't apply. */
async function hasRecutSource(trip) {
  if (hasServer() && (typeof navigator === 'undefined' || navigator.onLine)) return true
  try {
    return await hasFixesFor(trip.start_ts, trip.end_ts)
  } catch (e) {
    return true // no replica (a plain browser) — nothing local to re-segment from anyway
  }
}

async function canRecut(trip) {
  if (await hasRecutSource(trip)) return true
  toast("This drive's raw GPS is no longer on the device", 'bad')
  return false
}

// Splitting and rejoining also work with NO raw fixes, by re-cutting the drive from its embedded
// track (the same posture as `applySealedMerges` for merges):
//  • a phone-owned (`_local`) row carries its track (path + series), never trimmed;
//  • a server row imported before the server was turned off carries its track in the replicated
//    `trip_extra` series — `applySealedSplits` adopts it into two phone-owned halves.
// So the cut is blocked only when neither a re-cut source nor an embedded track exists. (Check
// `_local`/`trip_extra`, not `trip.series` — `tripLocal` strips the series off the object it
// returns, but the pass reads it back from the row/`trip_extra`. Unmerge has no sealed path yet.)
async function canSplit(trip) {
  if (await hasRecutSource(trip)) return true
  if (trip?._local) return true
  try {
    if (trip?.start_ts != null && (await idb.get('trip_extra', trip.start_ts))?.series) return true
  } catch (e) {}
  toast("This drive can't be split offline — its track isn't on this device", 'bad')
  return false
}

// Undo a merge: drop the merge overlay behind each of the drive's layovers. Each is keyed by
// the later leg's start_ts — the same stable edge `detail._load_merges` reads.
export async function unmergeDrive(trip, { done, noUndo } = {}) {
  if (!(await canRecut(trip))) return { ok: false }
  const rightTss = (trip.layovers || []).map((s) => s.end_ts)
  if (!rightTss.length) return { ok: false }
  // the legs this comes apart into: this drive's own start, plus one per layover
  const legTss = [trip.start_ts, ...rightTss]
  return recut({
    kind: 'unmerge', payload: { rightTss },
    make: (p) => api.unmergeTrip(p.rightTss),
    undoMsg: noUndo ? null : `Unmerged into ${legTss.length} drives`,
    undo: () => mergeDrives([], { startTss: legTss, noUndo: true }),
    done,
  })
}

// Split a drive in two — at its longest internal stop (the phone computes that ts itself
// via `sync.tripLocal` → `segment.longestInternalStop`, so it works with no server), or
// at an explicit `atTs` the user picked on the route (the pinned-point "Split here").
export async function splitDrive(trip, { atTs, done, noUndo, inheritTag } = {}) {
  const at = atTs ?? trip.split?.mid_ts
  if (!at || !(await canSplit(trip))) return { ok: false }
  const cut = Math.round(at)
  // Capture the tag to hand the new piece(s) BEFORE the split — the original's tag lives on its
  // start_ts (which the left half keeps), and `inheritTag` copies it onto whatever new drives the
  // cut mints. The drive-detail callers always pass it (the pin UI's toggle was cut for space).
  const inheritId = inheritTag ? (trip?.mileage?.tag_id ?? null) : null
  const r = await recut({
    kind: 'split', payload: { atTs: cut },
    make: (p) => api.splitTrip(p.atTs),
    undoMsg: noUndo ? null : 'Split into two drives',
    // The inverse is deleting the very split we just wrote — addressed by its own `at_ts`, not
    // by a seam window, so undoing a split can't also rejoin the drive next door.
    undo: () => rejoinAt(cut),
    // hold the caller's reload until the inherited tag is written, so it repaints the tagged piece
    done: null,
  })
  if (r.ok && inheritId) await inheritTagToNewPieces(trip, inheritId)
  done?.()
  return r
}

// Copy `tagId` onto the drives the split just carved out of `trip` — every phone-owned piece now
// inside the original's span except the original start (the left half, which already carried it).
// Skips a piece the user has already classified, so it never overwrites a deliberate tag.
async function inheritTagToNewPieces(trip, tagId) {
  let starts = []
  try {
    starts = (await idb.localDriveStartTss()).filter((s) => s > trip.start_ts && s <= trip.end_ts)
  } catch (e) { return }
  for (const st of starts) {
    const tp = await idb.get('trip_purpose', st).catch(() => null)
    if (tp?.tag_id || tp?.excluded) continue
    await tagDrives([localId(st)], tagId, { startTss: [st], silent: true })
  }
}

// Rejoin a split drive: clear the split ts at this leg's seam. `trip.split_of.at_ts` is the exact
// cut when we know it (we always do, for a drive the phone segmented) — an exact key can't take a
// neighbouring split with it, which the ±30-minute seam window can when two cuts land close
// together. The window stays as the fallback for a drive whose split we only inferred.
export async function unsplitDrive(trip, { done, noUndo } = {}) {
  if (!(await canSplit(trip))) return { ok: false }
  const at = trip.split_of?.at_ts ?? null
  return recut({
    kind: 'unsplit', payload: { startTs: trip.start_ts, endTs: trip.end_ts, atTs: at },
    make: (p) => api.unsplitTrip(p.startTs, p.endTs, p.atTs),
    // Re-splitting needs the exact cut we just removed. Without a known `at_ts` there is nothing
    // to put back, so that (rare) case gets the plain toast instead of an undo bar.
    undoMsg: noUndo || !at ? null : 'Rejoined into one drive',
    undo: at ? () => splitDrive(trip, { atTs: at, noUndo: true }) : null,
    good: (r) => off(r, 'Rejoined round trip'),
    done,
  })
}

// Delete one split ts outright (the inverse of `splitDrive`). Not exported: the only thing that
// can legitimately do this is an undo of the split that created it.
function rejoinAt(atTs) {
  return recut({
    kind: 'unsplit', payload: { startTs: atTs, endTs: atTs, atTs },
    make: (p) => api.unsplitTrip(p.startTs, p.endTs, p.atTs),
    silent: true,
  })
}

// Dismiss gas-stop merge suggestions for good. A read-time filter, so no re-segmentation.
export function dismissMergeSuggestions(pairs, { done } = {}) {
  return recut({
    kind: 'dismissSuggest',
    payload: { pairs: pairs.map((p) => ({ left_ts: p.left_ts, right_ts: p.right_ts })) },
    make: (p) => api.dismissSuggestions(p.pairs),
    resegment: false, silent: true, done,
  })
}

// Save a drive's free-text note (the Mileage row pop-up + DriveDetail both had their own copy).
// The note is its own overlay field now — it rides on the trip_purpose row with OR without a
// tag, so an unclassified drive can carry a note (e.g. "why this trip mattered") before it's
// ever tagged. `tagId` is whatever tag the drive already has (may be null); the note write
// leaves it untouched. An excluded drive is the one exception — it holds no note (the callers
// don't offer the field there), so its exclusion stays intact.
export function saveDriveNote(id, tagId, note, { startTss, done } = {}) {
  // An authoritative note edit: a blank note must CLEAR the stored one, even on a tagged drive
  // (the default tag-write path COALESCEs an empty note back to the old text — that's what keeps
  // a re-tag from wiping a note, and what made "clear the note" silently no-op). `clearNote`
  // flags this write as the note's owner so an empty value actually empties it.
  const clearNote = !`${note ?? ''}`.trim()
  return commit({
    make: (p) => api.setPurpose(p.ids, p.tagId, p.note, p.startTss, p.editedTs, undefined, p.clearNote),
    kind: 'purpose',
    payload: { ids: [id], startTss, tagId, note, clearNote },
    // No toast: the note appearing (or vanishing) on the page IS the confirmation.
    // Reflect the note in the replica on the online path too (the offline path already did), so a
    // page that reloads in `done` shows the change at once — otherwise clearing a note leaves it
    // on screen until the server round-trip lands a beat after the pop-up closes.
    after: (r, p) => (r.offline ? null : applyOptimistic('purpose', p)),
    done,
  })
}

// Undo helper: put a set of drives back to their exact prior classification. Each
// prior is { id, tag_id, excluded } (mutually exclusive per the backend). Drives are
// grouped by identical prior state so each state is one bulk write; tag/exclude/reset
// are all reversible through the same three primitives (silent — the undo bar already
// spoke). Best-effort + offline-safe (the wrappers queue when there's no network).
export async function restoreClassification(priors, { done } = {}) {
  const groups = new Map() // key → { tag_id, excluded, ids }
  for (const p of priors) {
    const tag = p.excluded ? null : p.tag_id || null
    const key = p.excluded ? 'x' : tag ? `t${tag}` : 'n'
    if (!groups.has(key)) groups.set(key, { tag_id: tag, excluded: !!p.excluded, ids: [] })
    groups.get(key).ids.push(p.id)
  }
  for (const g of groups.values()) {
    if (g.excluded) await excludeDrives(g.ids, true, { silent: true })
    else if (g.tag_id) await tagDrives(g.ids, g.tag_id, { silent: true })
    else await resetDrives(g.ids, { silent: true })
  }
  toast('Change undone', 'good')
  done?.()
}

// reset = un-exclude then clear the tag → back to unclassified. Two ops so it works
// from either the excluded or the tagged state; both go through the shared wrapper
// (offline: queued as two edits, in order).
export async function resetDrives(ids, { startTss, done, silent } = {}) {
  const r1 = await commit({
    make: (p) => api.setMileageExcluded(p.ids, false, p.startTss, p.editedTs),
    kind: 'mileageExclude',
    payload: { ids, startTss, excluded: false },
    silent: true,
  })
  const r2 = await commit({
    make: (p) => api.setPurpose(p.ids, null, '', p.startTss, p.editedTs),
    kind: 'purpose',
    payload: { ids, startTss, tagId: null, note: '' },
    silent: true,
  })
  const ok = r1.ok && r2.ok
  if (ok && !silent) toast(off(r2, `Reset ${ids.length}`), 'good')
  if (ok) done?.()
  return { ok, offline: r2.offline }
}

// ---- manual drives (manual.js) ----
//
// A drive the user TYPED IN. Unlike every other action here it does not mutate a drive the
// segmenter produced — it CREATES one out of nothing, so the replica write is the whole point
// and must happen on the online path too (hence `before`, the way deleteDrives purges locally).
// `writeOrQueue` alone would only write the replica when it queued.
//
// The tag and the vehicle are NOT part of this payload. They are ordinary start_ts overlays with
// their own actions (tagDrives / setVehicleForDrive), so a manual drive is classified by exactly
// the same code path as a tracked one — and keeps its tag through an edit, because the overlay is
// keyed on a start_ts that an edit never moves.

/** Create or update a manual drive. `draft` is the form's shape (see manual.buildManualRecord). */
export async function saveManualDrive(draft, { done, silent, isEdit = false } = {}) {
  const rec = buildManualRecord(draft)
  return commit({
    make: (p) => api.upsertManualDrive(p.body),
    kind: 'manualDrive',
    payload: { body: rec, startTss: [rec.start_ts] },
    before: () => putManual(rec),
    good: (r) => off(r, isEdit ? 'Drive updated' : 'Drive added'),
    done, silent,
  })
}

/** Delete a manual drive. Separate from `deleteDrives` because there are no fixes to purge and
 *  no server-side drive id — the `manual_drives` record IS the drive, and dropping it is what
 *  removes it. Routing a manual drive through `deleteDrives` would tombstone a detail_trips row
 *  that the next rebuild would faithfully re-materialize from the record it left behind. */
export async function deleteManualDrive(startTs, { done, silent } = {}) {
  return commit({
    make: (p) => api.deleteManualDrive(p.startTs),
    kind: 'manualDriveDelete',
    payload: { startTs, startTss: [startTs] },
    before: () => dropManual(startTs),
    good: (r) => off(r, 'Drive deleted'),
    done, silent,
  })
}
