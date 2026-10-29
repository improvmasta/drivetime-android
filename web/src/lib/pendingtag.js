// Tag-during-a-drive (3a). While a drive is live it has no final `start_ts` yet — the
// segmenter mints one only once the drive materializes into a detail_trips row. So a tap
// on a HUD tag chip records a PENDING tag keyed by the logger's own drive start
// (`activeDrive.startedTs` = native `drive_started_at`); when the real row shows up (the
// same OVERLAP_TOL window `isLiveRow` uses), we apply the tag through the normal purpose
// path — the exact call a Mileage row makes — so it rides the offline outbox by start_ts.
import { writable, get } from 'svelte/store'
import * as idb from './idb.js'
import { tagDrives } from './driveActions.js'
import { bumpDrives } from './stores.js'

// seconds — a materialized row whose start is within this of the live start is that drive
// (kept in step with live.js's OVERLAP_TOL, duplicated to avoid an import cycle).
const OVERLAP_TOL = 180
const META_KEY = 'pending_tag'

// { startedTs, tagId } | null — the current live drive's chosen-but-not-yet-applied tag,
// so the HUD can highlight the chip immediately (before the drive row exists).
export const pendingTag = writable(null)

// Guard against re-applying the same (drive, tag) every sync tick — only a changed target
// or a changed chip re-issues the purpose write.
let lastApplied = ''

/** Load any persisted pending tag on startup (a drive can outlive an app restart). */
export async function initPendingTag() {
  try {
    const v = await idb.getMeta(META_KEY, null)
    if (v && v.startedTs) pendingTag.set(v)
  } catch (e) {}
}

async function persist(v) {
  try { await idb.setMeta(META_KEY, v) } catch (e) {}
}

export async function clearPendingTag() {
  pendingTag.set(null)
  lastApplied = ''
  await persist(null)
}

/** A HUD chip tap: choose (or, if re-tapping the active one, clear) the live drive's tag. */
export async function setLiveTag(startedTs, tagId) {
  if (!startedTs) return
  const cur = get(pendingTag)
  const off = cur && cur.startedTs === startedTs && cur.tagId === tagId // re-tap toggles off
  const next = off ? null : { startedTs, tagId }
  pendingTag.set(next)
  lastApplied = ''
  await persist(next)
  await applyPendingTag() // apply now if the drive has already materialized
}

/**
 * Apply the pending tag to the live drive's materialized row, if it exists yet. Called on
 * every sync tick (after the rebuild) and right after a chip tap. Idempotent — it re-issues
 * the purpose write only when the target drive or the chosen tag changed. Returns 1 if it
 * applied, else 0. Keeps the pending record until the drive is done (the HUD clears it when
 * the live drive ends), so a re-cut mid-drive re-applies.
 */
export async function applyPendingTag() {
  const p = get(pendingTag)
  if (!p || !p.startedTs) return 0
  // Toggled-off (no tag) pending is just a "leave it untagged" marker — nothing to apply.
  if (p.tagId == null) return 0
  let drives
  try { drives = await idb.getAll('detail_trips') } catch (e) { return 0 }
  const now = Date.now() / 1000
  // The live drive's real row: start within the overlap window, not hidden. Newest wins if
  // an outage fragmented it (the bridge merges them into one durable row by the time it ends).
  const match = drives
    .filter((d) => !d.hidden && d.start_ts >= p.startedTs - OVERLAP_TOL && d.start_ts <= now + 5)
    .sort((a, b) => b.start_ts - a.start_ts)[0]
  if (!match) return 0
  const key = `${match.start_ts}:${p.tagId}`
  if (key === lastApplied) return 0
  lastApplied = key
  await tagDrives([], p.tagId, { startTss: [match.start_ts], silent: true, done: bumpDrives })
  return 1
}
