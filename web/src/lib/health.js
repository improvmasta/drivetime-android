// The tracker's liveness ledger — the SPA half of the native `Health` buffer.
//
// This module exists to end a specific, expensive class of lie. Everything the app knew about
// whether the logger was running came from the GPS fix stream, and the fix stream cannot answer
// the question: a parked car and a killed tracker both write nothing. The app used to read that
// silence as failure and told the user their tracker had died every time they parked for an hour,
// which is how four features ended up built on a comment that simply wasn't true.
//
// The native side now records what it actually knows (drivetime-android `Health.kt`):
//
//   { kind: 'down', ts, from, to, reason, fault }   the logger was NOT running in [from, to]
//   { kind: 'cond', ts, loc_on, perms, saver }      a TRANSITION in what it needs to work
//
// `reason` is 'killed' (the process was destroyed — the OEM battery manager) | 'system' (the OS
// stopped the service) | 'stop' (the user turned tracking off) | 'reboot' (the phone restarted).
// `fault` is true for the first two only: the difference between "you lost drives and here is the
// setting to fix" and "you switched it off", which is exactly the distinction the old gap feature
// lacked.
//
// The rule this module exists to enforce, and the one to keep in mind before adding any reader:
// **a gap in the fixes is not evidence of anything. A `down` row is.**
import * as idb from './idb.js'

const nowS = () => Math.floor(Date.now() / 1000)

/** A gap worth explaining is at least this long. Below it, an absence is a parked car at a long
 *  traffic light, or a tracker restarting itself — not a story. */
export const NOTABLE_DOWN_S = 1800

let _draining = false

/**
 * Drain the native liveness rows into the local `health` store. No-op in a plain browser (there
 * is no tracker to have a liveness). Idempotent by construction: rows are keyed `kind|ts`, so a
 * cursor overlap re-delivering one is a write of the same row.
 *
 * The cursor is at-or-after (`nativeHealthTs`), matching the native buffer — a `down` row and the
 * `cond` row that follows it share a second, and a strictly-after cursor would drop one of them.
 * Losing the `down` row is precisely the thing this feature cannot afford.
 */
export async function drainNativeHealth() {
  if (_draining) return 0
  _draining = true
  try {
    const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
    if (!bridge || typeof bridge.pullHealth !== 'function') return 0
    const since = (await idb.getMeta('nativeHealthTs', 0)) || 0
    let rows
    try {
      rows = JSON.parse(bridge.pullHealth(since))
    } catch (e) {
      return 0
    }
    if (!Array.isArray(rows) || !rows.length) return 0
    let maxTs = since
    let added = 0
    for (const r of rows) {
      if (!r || r.ts == null || !r.kind) continue
      if (r.ts > maxTs) maxTs = r.ts
      await idb.put('health', { ...r, k: `${r.kind}|${r.ts}` })
      added += 1
    }
    await idb.setMeta('nativeHealthTs', maxTs)
    return added
  } finally {
    _draining = false
  }
}

/** Every recorded downtime whose window touches the last `days`, oldest first. */
export async function downtimeFor(days) {
  try {
    const from = nowS() - days * 86400
    const rows = await idb.getAll('health')
    return rows
      .filter((r) => r.kind === 'down' && r.to >= from)
      .sort((a, b) => a.from - b.from)
  } catch (e) {
    return []
  }
}

/** Every recorded condition transition, oldest first — the raw material for [blindSpans]. */
export async function conditionsFor(days) {
  try {
    const from = nowS() - days * 86400
    const rows = await idb.getAll('health')
    return rows.filter((r) => r.kind === 'cond' && r.ts >= from).sort((a, b) => a.ts - b.ts)
  } catch (e) {
    return []
  }
}

/**
 * Reconstruct the windows in which the tracker was RUNNING BUT BLIND — location services switched
 * off, or a permission revoked. Pure.
 *
 * `cond` rows are transitions, not samples, so a span opens on the first row that reports trouble
 * and closes on the first that doesn't; one still open at the end runs to `now` (it is still true).
 * `conds` must be sorted oldest-first.
 *
 * This is the other half of "why is there no data here", and the half a heartbeat alone can't
 * answer: the process was alive and beating the whole time — it just had nothing to record. Note
 * we cannot see a transition that happened while the process was DEAD; a downtime row covers that
 * window instead, which is the right answer anyway.
 */
export function blindSpans(conds, now = nowS()) {
  const out = []
  let open = null
  for (const c of conds || []) {
    const reason = c.loc_on === false ? 'location_off' : c.perms === false ? 'permission' : null
    if (reason && !open) open = { from: c.ts, reason }
    else if (!reason && open) {
      out.push({ ...open, to: c.ts })
      open = null
    }
  }
  if (open) out.push({ ...open, to: now })
  return out
}

const overlaps = (a, b) => a.from < b.to && b.from < a.to

/**
 * Why the tracker recorded nothing between `from` and `to` — or null when nothing explains it,
 * which is the honest answer and means "it was alive and had nothing to say". Pure.
 *
 * Read the null carefully: it is not a shrug, it is a *finding*. An unexplained gap means the
 * heartbeat was beating right through it, so the logger was up and simply parked. Rendering
 * anything at all for that case is what made the old "No tracking data" rows noise.
 */
export function explainGap(gap, downs = [], blinds = []) {
  const down = (downs || []).find((d) => overlaps(gap, d))
  if (down) return { kind: 'down', reason: down.reason, fault: !!down.fault, from: down.from, to: down.to }
  const blind = (blinds || []).find((b) => overlaps(gap, b))
  if (blind) return { kind: 'blind', reason: blind.reason, fault: false, from: blind.from, to: blind.to }
  return null
}

// ---- acknowledging an outage ----
//
// An outage row is a permanent *fact* — the ledger never forgets it, and it must not, because two
// outages are two facts and neither retracts the other. But the Drives timeline is not the ledger:
// once the driver has read "the phone restarted, that's why there's a gap", the row has done its
// job and sitting there forever is just noise. So a dismissal hides the row from the timeline
// WITHOUT touching the `down`/`cond` row it stands for.
//
// It is stored here in `meta`, deliberately NOT as a field on the health row: `drainNativeHealth`
// rewrites every row from the native buffer keyed `kind|ts`, so a flag written onto the row would
// be clobbered on the next pull. The key is the outage's stable identity — `from` and `reason`
// never move across a re-drain — so a re-delivered row lands already-dismissed.
const DISMISS_META = 'outagesDismissed'

/** Stable identity of an outage (a `down` or a [blindSpans] entry) for dismissal. */
export function outageKey(o) {
  return `${o.reason}|${o.from}`
}

/** The set of dismissed outage keys. Empty on any read failure — a lost dismissal shows a row
 *  the user already read, which is a smaller sin than hiding one they haven't. */
export async function dismissedOutageKeys() {
  try {
    const m = await idb.getMeta(DISMISS_META, null)
    return new Set(m && typeof m === 'object' ? Object.keys(m) : [])
  } catch (e) {
    return new Set()
  }
}

/** Hide an outage from the timeline (or, with `dismissed=false`, bring it back — the Undo path). */
export async function setOutageDismissed(o, dismissed = true) {
  try {
    const m = (await idb.getMeta(DISMISS_META, null)) || {}
    const key = outageKey(o)
    if (dismissed) m[key] = 1
    else delete m[key]
    await idb.setMeta(DISMISS_META, m)
  } catch (e) {
    /* a failed dismissal just leaves the row where it was — safe */
  }
}

/** One line of plain English for an [explainGap] result. */
export function gapCause(cause) {
  if (!cause) return ''
  switch (cause.reason) {
    case 'killed': return 'Your phone stopped the tracker to save battery'
    case 'system': return 'The system stopped the tracker'
    case 'stop': return 'Tracking was turned off'
    case 'reboot': return 'The phone was restarted'
    case 'location_off': return 'Location services were off'
    case 'permission': return 'The location permission was revoked'
    default: return ''
  }
}
