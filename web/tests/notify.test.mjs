// Unit tests for the notification centre's pure core (lib/notify.js) — item production,
// dismissal filtering, auto-resolution, the badge rule, and the coverage-gap predicate that
// Drives.svelte now shares with it. No IndexedDB, no bridge: computeNoticeItems() is a pure
// function of the replica rows handed to it, which is the whole point of that split.
import { computeNoticeItems, isNotableGap, buildAttentionPayload } from '../src/lib/notify.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }
const eq = (a, b, msg) =>
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`)

const NOW = 1720000000000            // fixed "now" in ms — nothing here is clock-dependent
const nowS = NOW / 1000
const daysAgo = (d) => nowS - d * 86400

const drive = (start_ts, extra = {}) => ({
  id: `L${start_ts}`, start_ts, distance_km: 20, start_label: 'Home', dest_label: 'Depot',
  tag_id: null, excluded: 0, hidden: 0, suggested_tag_id: null, ...extra,
})
// A recorded outage — the shape health.js hands the centre. This is the tracker's OWN statement
// that it was not running, NOT a hole in the GPS: the two are not the same thing, and confusing
// them is the bug this whole input exists to fix. 10:00 local on a fixed day, so it lands in
// waking hours in any timezone the suite runs in.
const AT_10AM = new Date(2026, 5, 15, 10, 0, 0).getTime() / 1000
const down = (o = {}) => ({ from: AT_10AM, to: AT_10AM + 3600, reason: 'killed', fault: true, ...o })

const TAGS = [{ id: 7, name: 'Business' }, { id: 9, name: 'Personal' }]
const kinds = (items) => items.map((i) => i.kind)
const byKind = (items, k) => items.filter((i) => i.kind === k)
const badge = (items) => items.filter((i) => i.actionable).length

// ---- tag_prompt: an untagged drive is a decision the app is waiting on ----------------
{
  const items = computeNoticeItems({ drives: [drive(daysAgo(1))], now: NOW })
  eq(kinds(items), ['tag_prompt'], 'an untagged drive produces a tag prompt')
  eq(items[0].key, `tag|${daysAgo(1)}`, 'keyed by start_ts (the drive\'s stable identity)')
  eq(items[0].route, `/drive/L${daysAgo(1)}`, 'deep-links to the drive')
  ok(items[0].actionable, 'a tag prompt is actionable')
  ok(items[0].meta.includes('Home → Depot'), 'meta carries the route')
}

// Auto-resolution: the item is DERIVED, so acting on the drive anywhere in the app stops it
// being produced. Nothing has to hunt down and retract a stale prompt.
{
  const settled = [
    drive(daysAgo(1), { tag_id: 7 }),          // tagged
    drive(daysAgo(2), { excluded: 1 }),        // deliberately excluded from mileage
    drive(daysAgo(3), { hidden: 1 }),          // hidden (a jitter loop, not a drive)
  ]
  eq(computeNoticeItems({ drives: settled, now: NOW }), [],
    'tagged / excluded / hidden drives produce nothing — items auto-resolve')
}

// Attention fatigue is the failure mode here, so prompts age out and are capped.
{
  const old = computeNoticeItems({ drives: [drive(daysAgo(15))], now: NOW })
  eq(old, [], 'a drive older than 14 days no longer prompts (the backlog lives on Mileage)')
  const edge = computeNoticeItems({ drives: [drive(daysAgo(13.9))], now: NOW })
  eq(kinds(edge), ['tag_prompt'], 'a drive inside the 14-day window still prompts')

  const many = Array.from({ length: 30 }, (_, i) => drive(daysAgo(1) - i * 3600))
  const capped = computeNoticeItems({ drives: many, now: NOW })
  ok(byKind(capped, 'tag_prompt').length === 20, `30 untagged drives cap at 20 prompts (got ${byKind(capped, 'tag_prompt').length})`)
  eq(capped[0].key, `tag|${daysAgo(1)}`, 'the cap keeps the NEWEST drives, not the oldest')
}

// A drive on a route you've tagged before can be settled in one tap, from the row itself.
{
  const items = computeNoticeItems({
    drives: [drive(daysAgo(1), { suggested_tag_id: 7 })], tags: TAGS, now: NOW,
  })
  eq(items[0].secondary, { label: 'Apply Business', tagId: 7 },
    'a suggested route-default becomes a secondary action naming the tag')
}

// ---- apply_usual: the aggregate offer (only worth making for more than one drive) -------
{
  const two = [drive(daysAgo(1), { suggested_tag_id: 7 }), drive(daysAgo(2), { suggested_tag_id: 9 })]
  const items = computeNoticeItems({ drives: two, tags: TAGS, now: NOW })
  const usual = byKind(items, 'apply_usual')
  ok(usual.length === 1, 'two suggested drives raise one aggregate "apply the usual" item')
  eq(usual[0].key, `usual|${daysAgo(1)}`, 'keyed on the NEWEST suggested drive, so it re-arms as more accrue')
  eq(usual[0].primary, 'Apply 2', 'the action states how many it will settle')

  const one = computeNoticeItems({ drives: [two[0]], tags: TAGS, now: NOW })
  eq(byKind(one, 'apply_usual'), [], 'a single suggested drive does not need an aggregate offer — its row has one')
}

// ---- gas_stop (P2: computed on-device now, so these arrive with no server) --------------
{
  const merges = [{ earlier_id: 'L100', later_id: 'L200', left_ts: 100, right_ts: 200, gap_min: 6 }]
  const items = computeNoticeItems({ merges, now: NOW })
  eq(kinds(items), ['gas_stop'], 'a merge suggestion produces a gas-stop item')
  eq(items[0].key, 'gas|200', 'keyed by right_ts — the same boundary a merge and a dismissal use')
  eq(items[0].route, '/drive/L100', 'links to the earlier leg')
  ok(items[0].actionable && items[0].primary === 'Merge', 'gas stops are actionable, primary is Merge')
}

// ---- notices: real, but not a decision — they must never nag the badge ------------------
{
  const native = { killWarning: 'Battery optimisation killed tracking', conn: { state: 'auth_failed' } }
  const items = computeNoticeItems({ downtime: [down()], native, now: NOW })
  const ks = new Set(kinds(items))
  ok(ks.has('tracking_interrupted'), 'a native killWarning surfaces as a notice')
  ok(ks.has('auth_failed'), 'a rejected device token surfaces as a notice')
  ok(items.every((i) => !i.actionable), 'notices are never actionable')
  ok(badge(items) === 0, 'THE BADGE RULE: notices alone leave the badge at zero')
}

// The badge counts outstanding DECISIONS, not unread news.
{
  const items = computeNoticeItems({
    drives: [drive(daysAgo(1))],
    merges: [{ earlier_id: 'L1', later_id: 'L2', left_ts: 1, right_ts: 2, gap_min: 6 }],
    downtime: [down()],
    native: { killWarning: 'x' },
    now: NOW,
  })
  ok(badge(items) === 2, `badge counts only the 2 actionable items, not the 2 notices (got ${badge(items)})`)
  ok(items[0].actionable && !items[items.length - 1].actionable,
    'actionable items sort above notices')
}

// ---- dismissal: the ONE thing that persists ---------------------------------------------
{
  const drives = [drive(daysAgo(1)), drive(daysAgo(2))]
  const all = computeNoticeItems({ drives, now: NOW })
  ok(all.length === 2, 'two untagged drives, two prompts')

  const dismissed = [{ key: `tag|${daysAgo(1)}`, kind: 'tag_prompt', state: 'dismissed' }]
  const left = computeNoticeItems({ drives, dismissed, now: NOW })
  eq(left.map((i) => i.key), [`tag|${daysAgo(2)}`], 'a dismissed item is filtered out; its sibling stays')

  // computeNoticeItems takes notice_state rows OR a bare Set of keys — the store hands it rows,
  // the tests (and any caller with keys already) can hand it the Set.
  const viaSet = computeNoticeItems({ drives, dismissed: new Set([`tag|${daysAgo(1)}`]), now: NOW })
  eq(viaSet.map((i) => i.key), [`tag|${daysAgo(2)}`], 'a Set of keys dismisses identically')

  // The cap counts what is SHOWN: dismissing one lets the next drive through, rather than
  // leaving a hole in a 20-item list.
  const many = Array.from({ length: 25 }, (_, i) => drive(daysAgo(1) - i * 3600))
  const gone = [{ key: `tag|${many[0].start_ts}`, kind: 'tag_prompt' }]
  const after = computeNoticeItems({ drives: many, dismissed: gone, now: NOW })
  ok(byKind(after, 'tag_prompt').length === 20,
    `dismissing one of 25 still shows a full 20 (got ${byKind(after, 'tag_prompt').length})`)
  ok(!after.some((i) => i.key === gone[0].key), 'and the dismissed one is not among them')
}

// ---- isNotableGap: worth SAYING, as against merely true ---------------------------------
// The outage is a fact now, but a fact isn't automatically worth telling: a tracker killed at
// 2am and restarted at 7 lost you nothing, because you were asleep.
{
  // 10:00 local on a fixed day — safely inside waking hours in any TZ this runs in.
  const at = (h, m = 0) => new Date(2026, 5, 15, h, m, 0).getTime() / 1000
  ok(!isNotableGap({ from: at(10), to: at(10) + 1799 }), '29m59s is not notable (< 30 min)')
  ok(isNotableGap({ from: at(10), to: at(10) + 1800 }), 'exactly 30 min IS notable')
  ok(!isNotableGap({ from: at(6, 59), to: at(6, 59) + 3600 }), 'an outage starting at 06:59 is overnight')
  ok(isNotableGap({ from: at(7), to: at(7) + 3600 }), 'an outage starting at 07:00 is waking hours')
  ok(isNotableGap({ from: at(21, 59), to: at(21, 59) + 3600 }), 'an outage starting at 21:59 is still waking hours')
  ok(!isNotableGap({ from: at(22), to: at(22) + 3600 }), 'an outage starting at 22:00 is overnight')
  ok(!isNotableGap(null), 'a missing window is not notable (never throws)')

  // and the centre applies it — a 3am kill is real, and still not worth a "drives may be
  // missing" card, because there were no drives to miss.
  const asleep = computeNoticeItems({
    downtime: [down({ from: at(3), to: at(3) + 7200 })], now: NOW,
  })
  eq(kinds(asleep), [], 'an outage while you slept produces no lost-drives notice')
}

// ---- buildAttentionPayload (P3): the shape the native shell parses (Notify.kt). The shell
// stores this to word a headless drive-complete prompt and to RETRACT posted notifications
// whose item is gone — so the field names here are a cross-repo contract. -----------------
{
  const drives = [
    drive(daysAgo(1), { distance_km: 20 }),
    drive(daysAgo(2), { suggested_tag_id: 7 }),
    drive(daysAgo(3), { tag_id: 9 }),          // settled — counts in neither total
  ]
  const merges = [{ earlier_id: 'L100', later_id: 'L200', left_ts: 100, right_ts: 200, gap_min: 6 }]
  const items = computeNoticeItems({ drives, merges, tags: TAGS, now: NOW })
  const p = buildAttentionPayload(items, { untagged: 2, suggested: 1 })
  eq(p.tagPrompts.map((t) => t.start_ts), [daysAgo(1), daysAgo(2)],
    'tagPrompts carry each open drive\'s start_ts, newest first')
  ok(p.tagPrompts[0].label.includes('Home') && p.tagPrompts[0].label.includes('Depot'),
    'each prompt carries the SPA\'s own route label')
  eq(p.tagPrompts[0].miles, 12.4, '20 km rounds to 12.4 mi')
  eq(p.gasPairs, [200], 'gasPairs carry each pending pair\'s right_ts')
  eq(p.untagged, 2, 'untagged total rides along (the P4 digest reads it)')
  eq(p.suggested, 1, 'suggested total rides along')

  const empty = buildAttentionPayload([], {})
  eq(empty, { tagPrompts: [], gasPairs: [], untagged: 0, suggested: 0 },
    'an all-caught-up feed pushes an EMPTY payload — that push is what retracts stale notifications')
}

// ---- check_engine (P5): the standing trouble codes, mirrored from the native bridge -------
{
  const native = { dtcs: ['P0420', 'P0171'] }
  const items = computeNoticeItems({ native, now: NOW })
  eq(kinds(items), ['check_engine', 'check_engine'], 'each standing trouble code is a notice')
  eq(items.map((i) => i.key).sort(), ['dtc|P0171', 'dtc|P0420'], 'keyed by the code')
  ok(items.every((i) => !i.actionable), 'a fault light is news, not a decision the app can settle')
  eq(badge(items), 0, 'so it never touches the bell')
  ok(byKind(items, 'check_engine')[0].title.includes('P0420'), 'the code is in the title')

  // Derived, like everything else: the dongle stops reporting the code, the row stops existing.
  eq(computeNoticeItems({ native: { dtcs: [] }, now: NOW }), [],
    'a fault that clears removes its own notice')
  eq(computeNoticeItems({ native: null, now: NOW }), [],
    'no bridge (a browser) means no check-engine row at all')
}

// ---- EPISODIC dismissal: the health notices must NOT be durably dismissible ---------------
//
// The regression this pins: their keys are CONSTANT ('kill|1', 'auth|1', a trouble code that
// can clear and return). A `notice_state` row for one of those is not "I dealt with this
// warning", it is "never warn me again, on any device" — for the very notice that exists to
// tell you the app silently stopped logging. So `gone` is ignored for them entirely, which
// also renders inert the rows an older build wrote there before the distinction existed.
{
  const native = {
    killWarning: 'Your phone killed logging for a while.',
    conn: { state: 'auth_failed' },
    dtcs: ['P0420'],
  }
  const poisoned = new Set(['kill|1', 'auth|1', 'dtc|P0420'])
  const items = computeNoticeItems({ native, dismissed: poisoned, now: NOW })
  eq(kinds(items).sort(), ['auth_failed', 'check_engine', 'tracking_interrupted'],
    'a durable dismissal cannot suppress a health notice — not even one an old build wrote')

  // They are dismissed against the EPISODE instead, and each ack expires with its condition.
  eq(computeNoticeItems({ native, authAck: true, dtcAck: ['P0420'], now: NOW }).map((i) => i.kind),
    ['tracking_interrupted'],
    'the episodic acks do suppress their own notices (the kill warning acks natively)')
  eq(computeNoticeItems({ native: { ...native, dtcs: ['P0420', 'P0301'] }, dtcAck: ['P0420'], now: NOW })
    .filter((i) => i.kind === 'check_engine').map((i) => i.code),
    ['P0301'],
    'acking one code leaves a NEW fault to speak for itself')

  // ---- lost drives are reported from what the tracker RECORDED, never from silence ----
  //
  // The rule, and the reason this input exists at all: a hole in the fix stream is not evidence
  // of anything. The only thing that writes a fix is the location callback, so a parked car and
  // a dead tracker produce identical silence — and reading that silence as failure had the app
  // announcing a dead tracker every time the engine was off for an hour.
  //
  // So the centre no longer sees gaps at all. It sees the logger's own liveness ledger: windows
  // it has STATED it was not running in, each with a cause. Absence of a row is now a finding in
  // its own right — the tracker was up and beating, with nothing to record.

  eq(kinds(computeNoticeItems({ now: NOW })), [],
    'no recorded outage → nothing to say. A quiet afternoon is a parked car, not a failure.')

  eq(kinds(computeNoticeItems({ downtime: [down()], now: NOW })), ['coverage_gap'],
    'a recorded FAULT is reported: the tracker says it was down, so drives really are missing')
  eq(computeNoticeItems({ downtime: [down()], now: NOW })[0].title, 'Drives may be missing',
    'and it says what it means, not "No tracking data"')

  // The distinction the old inference could never draw: WHY it was down. Turning tracking off,
  // or restarting the phone, is not a failure and must never be dressed up as one — that is the
  // same false alarm in a different costume.
  eq(kinds(computeNoticeItems({ downtime: [down({ reason: 'stop', fault: false })], now: NOW })), [],
    'you turned tracking off — that is not a lost drive')
  eq(kinds(computeNoticeItems({ downtime: [down({ reason: 'reboot', fault: false })], now: NOW })), [],
    'the phone rebooted — also not the tracker failing')
  eq(kinds(computeNoticeItems({ downtime: [down({ reason: 'system' })], now: NOW })), ['coverage_gap'],
    'the OS stopping the service, though, IS a fault: you lost drives you never asked to lose')

  // A durable dismissal still silences it for good, keyed on the outage's own start.
  eq(kinds(computeNoticeItems({
    downtime: [down()], dismissed: new Set([`gap|${AT_10AM}`]), now: NOW,
  })), [], 'a durable dismissal still silences it for good')
}

// ── the in-app toggle (the SECOND switch every kind now has) ──────────────────────────────────
//
// Until now the bell showed every kind unconditionally: the one switch in Settings gated only the
// OS notification, so turning "Gas stop" off silenced the phone and left the notice in the app.
// `settings` (the native prefs, read over getSettings) is what closes that gap.
{
  const untagged = [drive(daysAgo(1))]
  const gas = [{ earlier_id: 'L1', later_id: 'L2', right_ts: daysAgo(2), gap_min: 9 }]

  // No settings at all — a plain browser, or a shell too old to report the keys. EVERY kind
  // shows. This default is not a nicety: the website has no notification settings UI, so nothing
  // there could have switched a kind off, and defaulting to "hidden" would empty a bell the user
  // has no way to refill.
  ok(kinds(computeNoticeItems({ drives: untagged, merges: gas, settings: null, now: NOW }))
    .includes('tag_prompt'), 'no settings (a browser) → every kind still shows')

  // A key the shell does not report yet reads as ON, for the same reason: the SPA ships inside the
  // APK but can also be ahead of it, and an upgrade must not silently empty the notification centre.
  ok(kinds(computeNoticeItems({ drives: untagged, settings: {}, now: NOW })).includes('tag_prompt'),
    'a settings object missing the key still shows the kind (absent ≠ off)')

  // Explicitly off → gone from the bell. Note tag_prompt is pushed by hand rather than through
  // add(), so it is the one most able to slip past the gate: pin it. (Asserted as an ABSENCE, not
  // an empty feed — switching per-drive prompts off leaves the digest roll-up behind on purpose;
  // see the weekly-digest block below. Turning off the nagging is not turning off the fact.)
  ok(!kinds(computeNoticeItems({
    drives: untagged, settings: { notify_drive_complete_inapp: false }, now: NOW,
  })).includes('tag_prompt'), 'in-app OFF removes the per-drive tag prompt')
  eq(kinds(computeNoticeItems({
    drives: [], merges: gas, settings: { notify_gas_stop_inapp: false }, now: NOW,
  })), [], 'in-app OFF removes the gas-stop suggestion')
  eq(kinds(computeNoticeItems({
    downtime: [down()], settings: { notify_coverage_gap_inapp: false }, now: NOW,
  })), [], 'in-app OFF removes the coverage gap')

  // …and switching one kind off must not take its neighbours with it.
  eq(kinds(computeNoticeItems({
    drives: untagged, merges: gas, settings: { notify_gas_stop_inapp: false }, now: NOW,
  })), ['tag_prompt'], 'one kind off leaves the others alone')
}

// ── the two kinds that had no bell row at all ─────────────────────────────────────────────────
{
  // The digest. In the app it is not a weekly event — it is the backlog the CAPPED prompt list
  // could not show you. So it must stay silent when the prompts already cover everything...
  const two = [drive(daysAgo(1)), drive(daysAgo(2))]
  ok(!kinds(computeNoticeItems({ drives: two, now: NOW })).includes('weekly_digest'),
    'two untagged drives, two prompts → no roll-up saying the same thing again')

  // ...and appear once there are more than the list will show. TAG_PROMPT_CAP is 20, so below
  // that the individual prompts genuinely ARE the in-app digest, and a roll-up would be noise.
  // 25 drives over 13 days (inside TAG_PROMPT_DAYS = 14, or they'd age out before they counted).
  const many = Array.from({ length: 25 }, (_, i) => drive(daysAgo(1) - i * 3600))
  const all = computeNoticeItems({ drives: many, now: NOW })
  eq(byKind(all, 'tag_prompt').length, 20, 'the prompt list is still capped at 20')
  const digest = byKind(all, 'weekly_digest')
  eq(digest.length, 1, 'a backlog past the prompt cap gets one roll-up row')
  eq(digest[0].title, '25 drives still need a tag', 'and it states the whole backlog, not the cap')
  ok(!digest[0].actionable, 'the roll-up never touches the badge — its drives already ask for it')

  // A dismissed prompt is NOT backlog-the-cap-hid: the user said stop asking. It must not come
  // back as a number.
  const gone = new Set(two.map((d) => `tag|${d.start_ts}`))
  eq(kinds(computeNoticeItems({ drives: two, dismissed: gone, now: NOW })), [],
    'dismissing the prompts does not re-raise them as a roll-up')

  // With per-drive prompts switched off, the roll-up is the one row left saying the backlog exists.
  eq(kinds(computeNoticeItems({
    drives: two, settings: { notify_drive_complete_inapp: false }, now: NOW,
  })), ['weekly_digest'], 'prompts off in-app → the backlog is still reported, once')

  // Backup health. Read off the phone's OWN fail streak, not `lastBackupOk` — one manual "Back up
  // now" clears that flag while the SCHEDULE is still broken, which is the false reassurance the
  // notification exists to prevent.
  eq(kinds(computeNoticeItems({ backup: { failStreak: 3, lastBackupAt: nowS }, now: NOW })),
    ['backup_health'], 'three failed scheduled backups raise the notice')
  eq(kinds(computeNoticeItems({ backup: { failStreak: 2 }, now: NOW })), [],
    'below the streak the app stays quiet — the phone has not notified either')
  eq(kinds(computeNoticeItems({ backup: { failStreak: 0, lastBackupOk: false }, now: NOW })), [],
    'a single failure is not a failing schedule')
  eq(kinds(computeNoticeItems({
    backup: { failStreak: 5 }, settings: { notify_backup_health_inapp: false }, now: NOW,
  })), [], 'in-app OFF removes it like any other kind')
}

if (fails.length) {
  console.error('❌ notify:\n' + fails.map((f) => '  - ' + f).join('\n'))
  process.exit(1)
}
console.log('✅ notify: items derive, resolve, cap, dismiss; badge counts decisions only; ' +
  'health notices dismiss per-episode')
