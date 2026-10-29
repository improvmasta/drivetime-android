// The bug this file exists to prevent, and it is the worst one the app has shipped: for months
// every surface told users tracking was ON while the logger had never started once.
//
// The cause was one predicate, `trackingMode !== 'off'`, re-derived independently in three files
// (the header icon, the Settings switch + pill, the setup wizard). `trackingMode` is the desired
// *tier* and defaults to 'auto' on a fresh install — it is not, and has never been, a claim that
// anything is running. The master switch is `loggingEnabled`, default false.
//
// So a phone straight out of setup rendered a green "Tracking on" header icon, a green
// "enabled (idle)" pill, a switch already in the ON position, and a wizard step reading
// "✓ Tracking is on" — which meant the wizard never showed its own "Turn on tracking" button.
// Nobody turns on what the app says is already on. The tracker never ran; because it never ran it
// never died; because it never died the kill detector had nothing to report and the light stayed
// green. It surfaced only when a user sent a problem report whose activity log was completely
// empty of tracker lifecycle events, on a phone with every permission granted.
//
// Every assertion below is that story. Run: `node tests/tracking.test.mjs` (part of `npm test`).
import assert from 'node:assert/strict'
import {
  isTrackingOn, isTrackingLive, isTrackingStalled, trackingState, startGraceUntil, START_GRACE_MS,
} from '../src/lib/tracking.js'

// A fresh install exactly as the bridge reports it: never started, mode at its 'auto' default.
const FRESH = { trackingMode: 'auto', loggingEnabled: false }
// Started, and the service is up.
const RUNNING = { trackingMode: 'auto', loggingEnabled: true }
const LIVE_IDLE = { logging: true, driving: false, tier: 'LIGHT' }
const LIVE_DRIVING = { logging: true, driving: true, tier: 'DRIVING' }
const LIVE_DEAD = { logging: false, driving: false, tier: null }

// ---- the regression itself ----
{
  // THE test. A fresh install is NOT tracking, no matter what the mode says.
  assert.equal(isTrackingOn(FRESH), false, 'a fresh install has never started the logger')
  assert.equal(FRESH.trackingMode, 'auto', 'and the mode still reads auto — that is the trap')
  assert.equal(trackingState(FRESH, null), 'off')

  // The exact shape of the old bug: mode says auto, so mode-derived logic says "on".
  assert.notEqual(
    isTrackingOn(FRESH), FRESH.trackingMode !== 'off',
    'isTrackingOn must NOT agree with the mode-derived predicate that caused this bug',
  )
}

// ---- the master switch is the master switch ----
{
  // Forcing a tier is not starting. `setMode` does start the service in practice, but the
  // question "is it on" must be answered by the switch alone, never inferred from the tier.
  assert.equal(isTrackingOn({ trackingMode: 'driving', loggingEnabled: false }), false)
  assert.equal(isTrackingOn({ trackingMode: 'light', loggingEnabled: false }), false)
  // ...and once started, any tier is on.
  assert.equal(isTrackingOn({ trackingMode: 'driving', loggingEnabled: true }), true)
  assert.equal(isTrackingOn({ trackingMode: 'auto', loggingEnabled: true }), true)
  // A deliberate OFF is off whatever else is set.
  assert.equal(isTrackingOn({ trackingMode: 'off', loggingEnabled: false }), false)
}

// ---- no bridge / no settings ----
{
  assert.equal(isTrackingOn(null), false, 'a browser has no logger')
  assert.equal(isTrackingOn(undefined), false)
  assert.equal(trackingState(null, null), 'off')
}

// ---- liveness: unknown must never read as dead ----
{
  // `liveState()` returns null in a browser and null on any bridge error — never {}. Reporting
  // that as "not running" would accuse the tracker on absent evidence, which is the mistake
  // Health.kt exists to have stopped making.
  assert.equal(isTrackingLive(RUNNING, null), null, 'no live snapshot = unknown, NOT dead')
  assert.equal(isTrackingStalled(RUNNING, null), false, 'unknown is never a failure')
  assert.equal(trackingState(RUNNING, null), 'unknown')

  assert.equal(isTrackingLive(RUNNING, LIVE_IDLE), true)
  assert.equal(isTrackingLive(RUNNING, LIVE_DEAD), false)
  assert.equal(isTrackingLive(FRESH, LIVE_DEAD), false, 'off is not live')
}

// ---- the state the kill detector structurally cannot see ----
{
  // Switched on + service not running. Health reports a logger that DIED; a logger that never
  // STARTED has no death to report, so killWarning stays empty forever. This comparison is the
  // only thing that can see it.
  assert.equal(isTrackingStalled(RUNNING, LIVE_DEAD, 0), true, 'on but not running is stalled')
  assert.equal(trackingState(RUNNING, LIVE_DEAD, 0), 'stalled')

  // Off is not stalled — you cannot fail to do what you were never asked to do.
  assert.equal(isTrackingStalled(FRESH, LIVE_DEAD, 0), false)

  // A running logger is never stalled.
  assert.equal(isTrackingStalled(RUNNING, LIVE_IDLE, 0), false)
  assert.equal(isTrackingStalled(RUNNING, LIVE_DRIVING, 0), false)
}

// ---- the start grace: a normal start must never flash red ----
{
  // applyMode returns before LocationService.onCreate flips LiveState.logging, so there is a beat
  // where a perfectly good start looks dead. Inside the grace we say nothing.
  const now = 1_000_000
  const grace = startGraceUntil(now)
  assert.equal(grace, now + START_GRACE_MS)

  assert.equal(
    isTrackingStalled(RUNNING, LIVE_DEAD, grace, now + 100), false,
    'a start in flight is not a failure',
  )
  assert.equal(
    isTrackingStalled(RUNNING, LIVE_DEAD, grace, now + START_GRACE_MS - 1), false,
    'still in flight at the last millisecond of the grace',
  )
  // ...but the grace expires. It suppresses the warning, it must not swallow it.
  assert.equal(
    isTrackingStalled(RUNNING, LIVE_DEAD, grace, now + START_GRACE_MS), true,
    'once the grace is up, a dead logger is reported — the grace delays, never hides',
  )
}

// ---- driving vs idle ----
{
  assert.equal(trackingState(RUNNING, LIVE_IDLE, 0), 'idle')
  assert.equal(trackingState(RUNNING, LIVE_DRIVING, 0), 'driving')
  // tier alone is enough (the header icon reads it this way).
  assert.equal(trackingState(RUNNING, { logging: true, tier: 'DRIVING' }, 0), 'driving')
  // Critically: 'idle' and 'stalled' are DIFFERENT. Rendering both as a green "enabled (idle)"
  // is what let a dead logger hide behind a word that means "fine".
  assert.notEqual(trackingState(RUNNING, LIVE_IDLE, 0), trackingState(RUNNING, LIVE_DEAD, 0))
}

console.log('tracking.test.mjs OK')
