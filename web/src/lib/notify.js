// The notification centre (NOTIFICATIONS.md P1) — one feed for every decision the app wants
// from the driver, replacing the banners that used to be scattered through the page content.
//
// The governing idea: items are DERIVED, decisions are STORED. An item is computed live from
// the replica (an untagged drive, a merge suggestion, a coverage gap, native status) and
// resolves itself by simply no longer being produced once the drive is tagged, the pair is
// merged, or the fixes are re-segmented. Nothing needs to hunt down and retract a stale item.
// The ONLY durable state is what the user decided — a dismissal — which lands in the synced
// `notice_state` store (gas-stop dismissals keep riding the older `suggest_dismissed`).
//
// Everything below reads the local replica, so the centre works with no server at all.
import { derived, get, writable } from 'svelte/store'
import * as idb from './idb.js'
import { recentTripsLocal, writeOrQueue, applyOptimistic } from './sync.js'
import { downtimeFor } from './health.js'
import { mergeSuggestionsLocal } from './localmerge.js'
import { tagDrives, mergeDrives, dismissMergeSuggestions } from './driveActions.js'
import { getStatus, getSettings, getBackupStatus, hasNative, dismissKillWarning } from './native.js'
import { api } from './api.js'
import { toast } from './stores.js'
import { hm, dist1, distUnit, routeLabel, clockHM } from './format.js'
import { KM_TO_MI } from './segment.js'

// Tag prompts age out and are capped: an unbounded backlog of "tag this drive" is noise, not
// attention. Everything older/beyond stays visible on Mileage, which is the place for a backlog.
const TAG_PROMPT_DAYS = 14
const TAG_PROMPT_CAP = 20

/**
 * An outage worth telling the driver about: at least 30 minutes long, STARTING in waking hours.
 *
 * Both halves earn their keep, and they answer different questions. The tracker being down is a
 * FACT now (health.js) — but a fact is not automatically worth saying. A tracker killed at 2 a.m.
 * and restarted at 7 lost no drives, because you were asleep; announcing "drives may be missing
 * 02:00–07:00" every morning would be technically true and practically noise, which is the exact
 * failure mode this whole feature is a correction of. So the *fault* still gets said once — via
 * the `tracking_interrupted` notice, which is about the battery setting and not about any
 * particular window — while the "you may have lost drives HERE" rows stay bound to hours you
 * could plausibly have been driving in.
 */
export function isNotableGap(g) {
  if (!g || g.to - g.from < 1800) return false
  const h = new Date(g.from * 1000).getHours()
  return h >= 7 && h < 22
}

const tagName = (tags, id) => tags?.find((t) => t.id === id)?.name || 'usual'

/**
 * Kinds whose dismissal must NOT go in the synced `notice_state` store.
 *
 * A durable dismissal identifies one thing that happened — *this* drive, *this* pair, *this*
 * gap — so its key is unique and dismissing it suppresses exactly that. The health notices
 * are different: they are about a CONDITION, and their key is a constant ('kill|1',
 * 'auth|1', and a trouble code that can clear and come back). Writing one of those to
 * `notice_state` would suppress every FUTURE episode as well, on every synced device — X the
 * "tracking was interrupted" notice once and the app could never warn you again, which is
 * precisely the silent-data-loss failure the watchdog exists to prevent.
 *
 * So they are dismissed against the episode instead, and are self-healing: the kill warning
 * against native's `killAcknowledgedAt` (a later kill re-raises it), the auth and check-engine
 * notices against a local-only ack that is dropped again the moment the condition clears.
 */
const EPISODIC = new Set(['tracking_interrupted', 'auth_failed', 'check_engine', 'backup_health'])

/**
 * Every notification kind, and the setting that decides whether it appears IN THE APP.
 *
 * There are two toggles per kind now, and they are independent. The one the phone reads
 * (`notify_gas_stop`, …) gates the **system** notification — `Notify.post` on the Kotlin side is
 * the only thing that consults it. The one here gates the **bell**, and until now it did not
 * exist: the notification centre showed every kind unconditionally, so a user who turned "Gas
 * stop" off got no buzz from the OS and a notice in the app anyway, with nothing in Settings
 * admitting the difference.
 *
 * Keyed by the SPA's kind names, which are NOT the phone's (`tag_prompt` is the phone's
 * `drive_complete`, `tracking_interrupted` is its `tracking_health`). The names are load-bearing —
 * they key `notice_state`, the durable dismissal table, which is synced — so they stay as they
 * are and the mapping lives here, in one table, rather than being re-derived at each use.
 *
 * DEFAULT ON, everywhere, and the default matters: it is exactly what the app does today, and a
 * missing key (an older shell's `getSettings`, or a plain browser with no bridge at all) has to
 * mean "show it" or an app upgrade would silently empty the user's notification centre.
 */
export const IN_APP_KEYS = {
  tag_prompt: 'notify_drive_complete_inapp',
  gas_stop: 'notify_gas_stop_inapp',
  apply_usual: 'notify_apply_usual_inapp',
  weekly_digest: 'notify_digest_inapp',
  check_engine: 'notify_check_engine_inapp',
  tracking_interrupted: 'notify_tracking_health_inapp',
  coverage_gap: 'notify_coverage_gap_inapp',
  backup_health: 'notify_backup_health_inapp',
  auth_failed: 'notify_auth_failed_inapp',
}

/** How many consecutive failed automatic backups before the bell says so. Mirrors the phone's
 *  `BackupWorker.FAIL_STREAK` — the two must agree, or the app and the OS disagree about whether
 *  backups are "failing" and the user gets one without the other. */
const BACKUP_FAIL_STREAK = 3

/**
 * The whole feed, as a pure function of the inputs — so it is testable without a browser,
 * an IndexedDB, or a native bridge. Actionable items (a decision is being asked of you) come
 * first and are what the bell counts; notices are FYI and never nag the badge.
 *
 * @param drives  recentTripsLocal() rows (tag_id / excluded / suggested_tag_id resolved)
 * @param downtime  health.js downtimeFor() rows: [{from, to, reason, fault}] — the windows the
 *                  tracker RECORDED that it was not running. Not a fix-stream gap: see below.
 * @param merges  computeMergeSuggestions() rows
 * @param dismissed  notice_state rows (or a Set of their keys) — durable kinds only
 * @param native  getStatus() — { killWarning, conn: {state}, dtcs: [] } — or null in a browser
 * @param authAck  the auth_failed notice was dismissed for this episode (local meta)
 * @param dtcAck   trouble codes dismissed while still standing (local meta)
 */
export function computeNoticeItems({ drives = [], downtime = [], merges = [], dismissed = [],
  native = null, tags = [], authAck = false, dtcAck = [], settings = null, backup = null,
  now = Date.now() } = {}) {
  const gone = dismissed instanceof Set
    ? dismissed
    : new Set((dismissed || []).map((d) => d.key))
  const acked = dtcAck instanceof Set ? dtcAck : new Set(dtcAck || [])
  const items = []
  // The in-app toggle for a kind (IN_APP_KEYS). Absent settings — a plain browser, or a shell too
  // old to report the keys — means every kind shows, which is both the old behaviour and the only
  // honest one: the website has no notification settings UI, so nothing there could have turned a
  // kind off, and defaulting to "hidden" would empty a bell the user cannot refill.
  const shows = (kind) => {
    if (!settings) return true
    const key = IN_APP_KEYS[kind]
    return !key || settings[key] !== false
  }
  // Episodic kinds never consult `gone` — see EPISODIC. This also renders inert any 'kill|1' /
  // 'auth|1' row an older build wrote there before the distinction existed.
  const add = (it) => {
    if (!shows(it.kind)) return
    if (EPISODIC.has(it.kind) || !gone.has(it.key)) items.push(it)
  }
  const nowS = Math.floor(now / 1000)

  // ---- actionable ----------------------------------------------------------------

  // Gas-stop splits: two legs that are really one drive interrupted by a fuel/errand stop.
  for (const s of merges) {
    add({
      key: `gas|${s.right_ts}`, kind: 'gas_stop', actionable: true, icon: '⛽',
      title: 'Likely gas-stop split',
      meta: `${hm(s.gap_min)} stop · ${clockHM(s.right_ts)}`,
      route: `/drive/${s.earlier_id}`,
      primary: 'Merge',
      ts: s.right_ts,
      suggestion: s,
    })
  }

  // Untagged drives, newest first, aged out and capped.
  const untagged = drives
    .filter((d) => !d.tag_id && !d.excluded && !d.hidden)
    .filter((d) => nowS - d.start_ts <= TAG_PROMPT_DAYS * 86400)
    .sort((a, b) => b.start_ts - a.start_ts)
  // The drives that would prompt if there were room: untagged, and not already dismissed. Split
  // out from the loop because the digest roll-up below needs to know how many of them the CAP
  // truncated — which is a different question from how many were skipped because you dismissed
  // them, and the two must not be confused (see there).
  const eligible = untagged.filter((d) => !gone.has(`tag|${d.start_ts}`))
  let shown = 0
  // Not routed through `add()` (it does its own dismissal check, and `shown` has to count what is
  // actually listed) — so the in-app gate has to be applied here by hand, or switching this kind
  // off in Settings would silence the phone and leave every prompt sitting in the bell anyway.
  for (const d of eligible) {
    if (!shows('tag_prompt')) break
    if (shown >= TAG_PROMPT_CAP) break
    const key = `tag|${d.start_ts}`
    shown++
    items.push({
      key, kind: 'tag_prompt', actionable: true, icon: '🏷',
      title: 'Tag your drive',
      meta: `${routeLabel(d)} · ${dist1(d.distance_km)} ${distUnit()}`,
      route: `/drive/${d.id}`,
      primary: 'Open',
      // A drive on a route you've tagged before can be settled from here in one tap.
      secondary: d.suggested_tag_id
        ? { label: `Apply ${tagName(tags, d.suggested_tag_id)}`, tagId: d.suggested_tag_id }
        : null,
      ts: d.start_ts,
      drive: d,
    })
  }

  // One aggregate offer to settle every recurring route at once. Keyed on the NEWEST
  // suggested drive, so the item re-arms as new suggestions accrue after a dismissal.
  const suggested = untagged.filter((d) => d.suggested_tag_id)
  if (suggested.length > 1) {
    add({
      key: `usual|${suggested[0].start_ts}`, kind: 'apply_usual', actionable: true, icon: '↩',
      title: `Apply the usual tag to ${suggested.length} drives`,
      meta: 'Recurring routes you have tagged before',
      route: '/mileage',
      primary: `Apply ${suggested.length}`,
      ts: suggested[0].start_ts,
      count: suggested.length,
    })
  }

  // ---- notices (FYI — never counted by the badge) ---------------------------------

  if (native?.killWarning) {
    add({
      key: 'kill|1', kind: 'tracking_interrupted', actionable: false, icon: '⚠',
      title: 'Tracking was interrupted',
      meta: native.killWarning,
      route: '/settings',
      primary: 'Fix setting',
    })
  }

  if (native?.conn?.state === 'auth_failed' && !authAck) {
    add({
      key: 'auth|1', kind: 'auth_failed', actionable: false, icon: '🔑',
      title: 'Server rejected this device',
      meta: 'Re-pair to resume syncing',
      route: '/settings',
      primary: 'Re-pair',
    })
  }

  // Check-engine (P5). The standing trouble codes come from the native bridge — the dongle is
  // the only thing that knows them and nothing replicates them — so this row simply mirrors
  // what the OBD reader last saw. It resolves the same way every other item does: the code
  // clears, the bridge stops reporting it, the row stops being produced.
  for (const code of native?.dtcs || []) {
    if (acked.has(code)) continue
    add({
      key: `dtc|${code}`, kind: 'check_engine', actionable: false, icon: '🔧',
      title: `Check engine: ${code}`,
      meta: 'Your vehicle reported a trouble code',
      route: '/settings',
      code,
    })
  }

  // Lost drives — from what the tracker RECORDED about its own downtime, not from the silence in
  // the fix stream.
  //
  // This used to read a fix-stream gap and call it a failure. It isn't one, and it never was: the
  // only thing that ever writes a fix is the FusedLocationProvider callback, so a healthy tracker
  // sitting in a parked car writes exactly as much as a dead one — nothing. The feature told the
  // user their tracker had died every time they parked for an hour, and it was right only by
  // coincidence. Silence is not evidence.
  //
  // The tracker now keeps a liveness ledger (drivetime-android `Health.kt` → health.js). It beats
  // while it is alive — from a fix, an upload, a watchdog pass, whatever it happens to be doing —
  // so the *absence* of a beat is a real fact about a real process, and every outage is written
  // down with both ends and a cause. `fault` is the one that matters here: the phone killed us
  // ('killed') or the OS did ('system'), as against you turning it off ('stop') or restarting the
  // phone ('reboot'). Only a fault can have cost you a drive you didn't know you were losing.
  //
  // So this reports a window we KNOW we were not running in. A gap with no downtime behind it is
  // the tracker beating away happily with nothing to record, which is to say: a parked car. It
  // gets no row, and that is the whole fix.
  for (const d of downtime) {
    if (!d.fault || !isNotableGap(d)) continue
    add({
      key: `gap|${d.from}`, kind: 'coverage_gap', actionable: false, icon: '📡',
      title: 'Drives may be missing',
      meta: `The tracker wasn't running for ${hm((d.to - d.from) / 60)} from ${clockHM(d.from)}`,
      route: '/settings',
      ts: d.from,
    })
  }

  // The weekly digest — the phone has posted this since P4 and the bell has never shown it, so
  // "every kind has both toggles" was not true of it. In the app it is not a weekly *event* (the
  // app is not a scheduler; you are looking at it right now), it is the thing the digest exists to
  // report: the backlog of drives still waiting on a tag.
  //
  // ONLY for the backlog the prompts above could not SHOW you — `eligible > shown`, i.e. the cap
  // truncated the list. Two things this deliberately is not:
  //
  //   - It is not a summary of the prompts you can already see. A row saying "2 drives still need
  //     a tag" directly above two rows each saying "tag your drive" is not a summary, it is the
  //     same news twice.
  //   - It does not count prompts you DISMISSED. Those are `untagged` but not `eligible`: you told
  //     the app to stop asking about them, and re-raising them as a number would be the same nag
  //     wearing a hat. (This is why `eligible` exists at all — see above.)
  //
  // It does still appear when per-drive prompts are switched off in-app: `shown` is then 0, so
  // this becomes the one row that tells you the backlog exists at all, which is the right
  // behaviour — you turned off the per-drive nagging, not the fact.
  //
  // Keyed by the WEEK rather than by a constant, so Clear-all dismisses this week's and next
  // week's still arrives — the same cadence the OS notification has. Not actionable: the badge
  // counts decisions, and the drives being counted are already asking for theirs.
  if (eligible.length > shown) {
    add({
      key: `digest|${weekKey(nowS)}`, kind: 'weekly_digest', actionable: false, icon: '🗂️',
      title: `${eligible.length} drive${eligible.length === 1 ? '' : 's'} still need a tag`,
      meta: 'Your mileage log is incomplete until they are classified',
      route: '/mileage',
      ts: nowS,
    })
  }

  // Backups have been failing. The other half of the phone's KIND_BACKUP_HEALTH, which likewise
  // had no bell row (NOTIFICATIONS.md called it "the obvious follow-up" and it was).
  //
  // Read off the phone's OWN fail streak rather than inferred from `lastBackupOk`: one manual
  // "Back up now" clears that flag while the SCHEDULE is still quietly broken, which is the exact
  // false-reassurance the notification was added to prevent. Episodic — the producer retracts it
  // (the streak resets on the first success), so it must never be durably dismissed.
  if (backup && (backup.failStreak || 0) >= BACKUP_FAIL_STREAK) {
    add({
      key: 'backup|1', kind: 'backup_health', actionable: false, icon: '⚠️',
      title: 'Backups are failing',
      meta: `The last ${backup.failStreak} scheduled backups did not complete`,
      route: '/settings',
      ts: Number(backup.lastBackupAt) || nowS,
    })
  }

  // actionable first, then newest first within each half
  return items.sort((a, b) =>
    (b.actionable ? 1 : 0) - (a.actionable ? 1 : 0) || (b.ts || 0) - (a.ts || 0))
}

/** The Monday-anchored week a timestamp falls in — the digest notice's dismissal key, so that
 *  clearing it this week doesn't silence it forever. */
function weekKey(ts) {
  return Math.floor((ts - 4 * 86400) / (7 * 86400)) // epoch day 0 was a Thursday
}

/**
 * The native attention push (NOTIFICATIONS.md P3): what the shell stores so a headless
 * DriveCompleteWorker can speak with the SPA's words ("Home → Depot · 12.3 mi"), and — the
 * retraction channel — so any posted notification whose item is no longer here gets
 * cancelled on the next tick. `untagged`/`suggested` are the running totals the P4 weekly
 * digest will read. Pure, so the shape the shell parses is pinned by a test.
 */
export function buildAttentionPayload(items, { untagged = 0, suggested = 0 } = {}) {
  return {
    tagPrompts: items
      .filter((i) => i.kind === 'tag_prompt')
      .map((i) => ({
        start_ts: i.drive.start_ts,
        label: routeLabel(i.drive) || '',
        miles: Math.round((i.drive.distance_km || 0) * KM_TO_MI * 10) / 10,
      })),
    gasPairs: items.filter((i) => i.kind === 'gas_stop').map((i) => i.suggestion.right_ts),
    untagged,
    suggested,
  }
}

/** Hand the freshly-computed feed to the native shell (guarded — an old shell without the
 *  method, or a plain browser, no-ops). Rides every refresh, so retraction reacts to an
 *  in-app tag/merge as fast as to a sync tick. */
function pushAttentionToNative(items, drives) {
  try {
    const b = typeof window !== 'undefined' ? window.DrivetimeNative : null
    if (!b || typeof b.setPendingAttention !== 'function') return
    const open = drives.filter((d) => !d.tag_id && !d.excluded && !d.hidden)
    const payload = buildAttentionPayload(items, {
      untagged: open.length,
      suggested: open.filter((d) => d.suggested_tag_id).length,
    })
    b.setPendingAttention(JSON.stringify(payload))
  } catch (e) {}
}

// ---- the live feed ----------------------------------------------------------------

export const notices = writable([])
/** The bell's badge. ACTIONABLE ONLY — a coverage gap is worth reading, not worth nagging. */
export const noticeCount = derived(notices, ($n) => $n.filter((i) => i.actionable).length)

// getStatus() crosses the JS→Kotlin bridge; the drive list does not. Refreshes are frequent
// (every sync tick, every drive edit), so the native half is throttled and reused between them.
let nativeCache = null
let settingsCache = null
let backupCache = null
let nativeAt = 0
const NATIVE_TTL_MS = 30_000

/** Where the episodic acks live: local-only `meta`, never `notice_state` (see EPISODIC). They
 *  are per-device by nature — the phone that read the trouble code is the one holding it. */
const ACK_AUTH = 'notice_ack_auth'
const ACK_DTC = 'notice_ack_dtc'

/**
 * Drop an episodic ack whose condition has cleared, so the next episode arrives as a fresh
 * notice instead of one that is silently pre-dismissed. This is what keeps a constant key
 * ('auth|1', a trouble code) safe to dismiss at all: the dismissal expires with the problem.
 */
async function pruneEpisodicAcks(native, authAck, dtcAck) {
  const acks = { authAck: !!authAck, dtcAck: Array.isArray(dtcAck) ? dtcAck : [] }
  if (!native) return acks // a browser knows neither condition — never prune on no evidence
  if (acks.authAck && native.conn?.state !== 'auth_failed') {
    acks.authAck = false
    await idb.setMeta(ACK_AUTH, false).catch(() => {})
  }
  const standing = new Set(native.dtcs || [])
  const kept = acks.dtcAck.filter((c) => standing.has(c))
  if (kept.length !== acks.dtcAck.length) {
    acks.dtcAck = kept
    await idb.setMeta(ACK_DTC, kept).catch(() => {})
  }
  return acks
}

export async function refreshNotices({ force = false } = {}) {
  try {
    if (hasNative() && (force || Date.now() - nativeAt > NATIVE_TTL_MS)) {
      nativeCache = getStatus()
      // The in-app toggles (IN_APP_KEYS) and the backup fail-streak both live behind the bridge,
      // and a refresh runs on every sync tick and every drive edit — so they ride the same
      // throttle as getStatus() rather than crossing into Kotlin three times a second.
      settingsCache = getSettings()
      backupCache = getBackupStatus()
      nativeAt = Date.now()
    }
    const native = hasNative() ? nativeCache : null
    const settings = hasNative() ? settingsCache : null
    const backup = hasNative() ? backupCache : null
    const [drives, downtime, merges, dismissed, tags, authAck, dtcAck] = await Promise.all([
      recentTripsLocal({ limit: 300, days: TAG_PROMPT_DAYS }),
      downtimeFor(TAG_PROMPT_DAYS).catch(() => []),
      mergeSuggestionsLocal().catch(() => []),
      idb.getAll('notice_state').catch(() => []),
      idb.getAll('mileage_tags').catch(() => []),
      idb.getMeta(ACK_AUTH, false).catch(() => false),
      idb.getMeta(ACK_DTC, []).catch(() => []),
    ])
    const acks = await pruneEpisodicAcks(native, authAck, dtcAck)
    const items = computeNoticeItems({
      drives, downtime, merges, dismissed, tags, native, settings, backup, ...acks,
    })
    notices.set(items)
    pushAttentionToNative(items, drives)
  } catch (e) {
    // No replica (a plain browser's first paint) — an empty feed is the honest answer.
  }
}

/** Read-state for the notices half. Local-only by nature (it is per-device), and deliberately
 *  NOT what the badge counts — the badge tracks outstanding decisions, not unread news. */
export async function markNoticesSeen() {
  try {
    await idb.setMeta('notices_seen_ts', Math.floor(Date.now() / 1000))
  } catch (e) {}
}

/**
 * Dismiss an item (or, below, a whole batch of them — "Clear all" is the same decisions taken
 * together). Where the decision is stored depends on what the item is ABOUT, and getting that
 * wrong is how a dismissal turns into a permanent gag (see EPISODIC):
 *
 * - **Durable + synced** (`tag_prompt`, `apply_usual`, `coverage_gap`) — the item names one
 *   thing that happened, its key is unique to that thing, and the decision should follow the
 *   user to every device. Lands in `notice_state`; gas-stops keep riding `suggest_dismissed`
 *   (the boundary key the server's own suggestion filter already reads). Both queue offline.
 * - **Episodic** (`tracking_interrupted`, `auth_failed`, `check_engine`) — the item describes
 *   a condition under a constant key, so the dismissal is held against the episode and
 *   expires with it. The kill warning's ack is native's (it also clears the notification from
 *   the shade); the other two use a local-only meta that `pruneEpisodicAcks` drops as soon as
 *   the condition does.
 */
export const dismissNotice = (item) => dismissNotices([item])

/**
 * Clear the whole feed. Same decisions as dismissing each item by hand — it just makes them
 * all at once, so the durable ones travel as ONE write instead of N (and the feed re-derives
 * once at the end rather than after every item).
 */
export async function dismissAllNotices() {
  const all = get(notices)
  if (!all.length) return 0
  await dismissNotices(all)
  return all.length
}

/** Dismiss a batch, grouping each kind's decision the way the doc above prescribes. */
export async function dismissNotices(list) {
  const keys = new Set(list.map((i) => i.key))
  notices.update((n) => n.filter((i) => !keys.has(i.key))) // optimistic — they just went away

  const gas = list.filter((i) => i.kind === 'gas_stop').map((i) => i.suggestion)
  const dtc = list.filter((i) => i.kind === 'check_engine').map((i) => i.code)
  const durable = list
    .filter((i) => !['gas_stop', 'check_engine', 'tracking_interrupted', 'auth_failed'].includes(i.kind))
    .map((i) => ({ key: i.key, kind: i.kind }))

  if (gas.length) await dismissMergeSuggestions(gas)
  if (list.some((i) => i.kind === 'tracking_interrupted')) dismissKillWarning()
  if (list.some((i) => i.kind === 'auth_failed')) await idb.setMeta(ACK_AUTH, true).catch(() => {})
  if (dtc.length) {
    const cur = (await idb.getMeta(ACK_DTC, []).catch(() => [])) || []
    const next = [...new Set([...cur, ...dtc])]
    if (next.length !== cur.length) await idb.setMeta(ACK_DTC, next).catch(() => {})
  }
  if (durable.length) {
    const items = durable
    // Write the replica FIRST, then tell the server.
    //
    // This is the whole "X puts it right back" bug. `writeOrQueue` only reaches the replica on
    // its OFFLINE branch — that branch calls enqueueWrite → applyOptimistic. Online, it awaits
    // the API call, succeeds, and returns without ever touching `notice_state`. The very next
    // line here re-derives the feed from an unchanged replica, so the notification you just
    // dismissed was rebuilt from scratch and pushed straight back into the list. It only stuck
    // once the 60s down-sync happened to pull the dismissal back down again.
    //
    // `hasServer()` is true in any browser and on any paired phone, so the broken branch was the
    // normal one; a fully-standalone install was the only place dismissal worked. The replica is
    // the source of truth this feed reads (LOCAL_FIRST.md), so it's what has to be written —
    // the server call is the replication of that decision, not the decision itself. Writing the
    // same row twice is a no-op, so the offline path staying as it is costs nothing.
    // applyOptimistic owns the notice_state row shape (and its seconds-based clock) — call it
    // rather than hand-rolling the row here, so the two paths can't drift apart.
    await applyOptimistic('noticeDismiss', { items }).catch(() => {})
    await writeOrQueue(() => api.dismissNotices(items), 'noticeDismiss', { items })
  }
  // force: the episodic acks live behind the 30s native-status cache, so a stale read would
  // hand the item straight back.
  await refreshNotices({ force: true })
}

/**
 * Apply every recurring route's usual tag in one go (the old Mileage "Apply N usual" button).
 *
 * Deliberately local-first, unlike the version this replaces: that one called the server's
 * /api/mileage/apply-suggestions and only fell back to the outbox from a `catch`. The route
 * defaults are already computed on the device (`suggested_tag_id`), and `tagDrives` →
 * `writeOrQueue` already handles online-and-offline — so there is one code path, it works
 * standalone, and the tags land through the same purpose write every other tag uses.
 */
export async function applyUsualTags() {
  const drives = await recentTripsLocal({ limit: 300 })
  const pend = drives.filter((d) => d.suggested_tag_id && !d.tag_id && !d.excluded && !d.hidden)
  if (!pend.length) return 0
  // Group by tag so N drives sharing a route default go up as ONE bulk write, not N.
  const byTag = new Map()
  for (const d of pend) {
    if (!byTag.has(d.suggested_tag_id)) byTag.set(d.suggested_tag_id, [])
    byTag.get(d.suggested_tag_id).push(d)
  }
  for (const [tagId, rows] of byTag)
    await tagDrives(rows.map((r) => r.id), tagId, { startTss: rows.map((r) => r.start_ts), silent: true })
  toast(`Applied ${pend.length} route default${pend.length === 1 ? '' : 's'}`, 'good')
  await refreshNotices()
  return pend.length
}

/** Merge a gas-stop pair from the centre. */
export async function mergeNotice(item) {
  await mergeDrives([item.suggestion.earlier_id, item.suggestion.later_id])
  await refreshNotices()
}

/** Apply one drive's suggested route-default tag from the centre. */
export async function applyNoticeTag(item) {
  const d = item.drive
  await tagDrives([d.id], item.secondary.tagId, {
    tagName: item.secondary.label.replace(/^Apply /, ''),
    startTss: [d.start_ts],
  })
  await refreshNotices()
}
