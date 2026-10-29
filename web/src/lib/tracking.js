// The one place that answers "is tracking on, and is it actually running?".
//
// This file exists because that question was independently re-derived in three places — the
// header icon (App.svelte), the Settings switch + pill, and the first-run wizard — and all
// three got it wrong in exactly the same way: they read `trackingMode`, which is the desired
// *tier* (auto | driving | light | off) and defaults to **'auto'** on a fresh install, and
// called that "on".
//
// The cost was not cosmetic. Every surface told users tracking was running on phones whose
// logger had never started once: a green "Tracking on" header icon, a green "enabled (idle)"
// pill, a pre-flipped switch, and a wizard step reading "✓ Tracking is on" that therefore never
// showed its own "Turn on tracking" button. Nobody turns on what the app insists is already on,
// so the tracker never ran — and because it never ran, it never died, so the kill detector had
// nothing to report and the light stayed green. Users drove for weeks recording nothing.
//
// The master switch is `loggingEnabled`, and the liveness is `LiveState.logging`. Read those.
// If you are about to write `trackingMode !== 'off'` anywhere, this is the thing to call instead.

/** How long a fresh start gets before we're willing to call it a failure. `Control.applyMode`
 *  returns before `LocationService.onCreate` has flipped `LiveState.logging`, and a normal
 *  start must never flash red. */
export const START_GRACE_MS = 8000

/** Deadline to hand [isTrackingStalled] after a user-initiated start. */
export function startGraceUntil(now = Date.now()) {
  return now + START_GRACE_MS
}

/**
 * Has the user actually STARTED the logger?
 *
 * `loggingEnabled` is the master switch and the only honest answer. It is written synchronously
 * by `Control.applyMode` *before* the service is asked to start, so it never races a start, and
 * it survives process death — unlike `LiveState`, which is in-memory only.
 *
 * @param {object|null} settings the `getSettings()` bridge snapshot (null in a browser)
 */
export function isTrackingOn(settings) {
  return !!settings && !!settings.loggingEnabled
}

/**
 * Is the logging service alive RIGHT NOW?
 *
 * Returns `true` / `false` / `null`, and the third one matters: `live` is null in a browser and
 * null on any bridge error (`invokeJson` never returns `{}`), so "we cannot see the logger" is
 * reported as **unknown**, never as dead. Nothing in this app may convict the tracker on absent
 * evidence — that mistake is the whole reason `Health` was built (it used to accuse itself of
 * dying every time the car sat in a driveway).
 *
 * @param {object|null} settings the `getSettings()` snapshot
 * @param {object|null} live the `liveState()` snapshot
 * @returns {boolean|null}
 */
export function isTrackingLive(settings, live) {
  if (!isTrackingOn(settings)) return false
  if (live == null) return null
  return !!live.logging
}

/**
 * Switched on, but not running — the failure this app exists to not have.
 *
 * This catches what the kill detector structurally cannot. `Health` reports a logger that *died*;
 * a logger that never *started* has no death to report, so `killWarning` stays empty forever. The
 * only way to see that state is to compare the switch against live liveness, which is this.
 *
 * @param {number} graceUntil epoch ms from [startGraceUntil]; a start in flight is not a failure
 */
export function isTrackingStalled(settings, live, graceUntil = 0, now = Date.now()) {
  if (!isTrackingOn(settings)) return false
  if (live == null) return false
  if (now < graceUntil) return false
  return !live.logging
}

/**
 * The whole state as one word, for a status pill or an icon:
 * `'off'` | `'stalled'` | `'driving'` | `'idle'` | `'unknown'`.
 */
export function trackingState(settings, live, graceUntil = 0, now = Date.now()) {
  if (!isTrackingOn(settings)) return 'off'
  if (isTrackingStalled(settings, live, graceUntil, now)) return 'stalled'
  if (live == null) return 'unknown'
  return live.driving || live.tier === 'DRIVING' ? 'driving' : 'idle'
}
