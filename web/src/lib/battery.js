// Per-drive "battery used" overlay (Phase 5 — measure it). The native logger snapshots the
// battery charge at a drive's start and end and stamps one `{ts: <drive-start-sec>, start, end}`
// event; the SPA drains those events, resolves each to the drive that began at `ts`, and writes
// the LOCAL `trip_battery` overlay (start_ts → {start_pct, end_pct}). The drive-detail view then
// shows what the drive cost the battery, so improvements are visible and regressions catchable.
//
// Phone-local diagnostic — NOT synced to a server and NOT written through the outbox (unlike the
// vehicle/purpose overlays). It rides the SPA backup snapshot like any other IndexedDB store.
import * as idb from './idb.js'
import { bumpDrives } from './stores.js'

const nowS = () => Math.floor(Date.now() / 1000)

/** The drive that began at (or straddling) `ts`: prefer one whose [start_ts,end_ts] span
 *  contains it, else the drive whose start is nearest within a tolerance — the native start
 *  reading is stamped at the logger's drive start, which the segmenter may trim by a little. */
function driveForStart(ts, drives) {
  let best = null
  let bestD = Infinity
  for (const d of drives) {
    if (d.start_ts == null) continue
    if (d.end_ts != null && ts >= d.start_ts && ts <= d.end_ts) return d
    const dd = Math.abs(d.start_ts - ts)
    if (dd < bestD) { bestD = dd; best = d }
  }
  return bestD <= 1800 ? best : null // within 30 min of a drive's start
}

let _draining = false

/**
 * Drain the battery events the NATIVE logger stamped into the `trip_battery` overlay. For each
 * event, resolve the drive it belongs to and store its start/end percent. Idempotent: an event
 * whose drive already carries the same reading is skipped, so re-draining a cursor overlap is a
 * no-op. Returns the number of drives newly stamped.
 */
export async function drainNativeBattery() {
  if (_draining) return 0
  _draining = true
  try {
    const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
    if (!bridge || typeof bridge.pullBattery !== 'function') return 0
    const since = (await idb.getMeta('nativeBatteryTs', 0)) || 0
    let events
    try {
      events = JSON.parse(bridge.pullBattery(since))
    } catch (e) {
      return 0
    }
    if (!Array.isArray(events) || !events.length) return 0

    const drives = await idb.getAll('detail_trips')
    let maxTs = since
    let stamped = 0
    for (const ev of events) {
      if (!ev || ev.ts == null) continue
      if (ev.ts > maxTs) maxTs = ev.ts
      if (ev.start == null || ev.end == null) continue
      const drive = driveForStart(ev.ts, drives)
      if (!drive) continue // the drive hasn't been segmented yet — a later tick catches it
      const cur = await idb.get('trip_battery', drive.start_ts)
      if (cur && cur.start_pct === ev.start && cur.end_pct === ev.end) continue
      await idb.put('trip_battery', {
        start_ts: drive.start_ts,
        start_pct: ev.start,
        end_pct: ev.end,
        updated_ts: nowS(),
      })
      stamped += 1
    }
    await idb.setMeta('nativeBatteryTs', maxTs)
    if (stamped) bumpDrives()
    return stamped
  } finally {
    _draining = false
  }
}
