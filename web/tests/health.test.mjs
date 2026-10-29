// Unit tests for the tracker's liveness ledger (lib/health.js) — the pure half: reconstructing
// the windows the tracker was blind, and deciding what explains a hole in the GPS.
//
// The whole feature is a correction of one mistake, so that mistake is what these pin down: the
// app used to read silence in the fix stream as proof the tracker had died. It isn't proof of
// anything. A parked car writes exactly as many fixes as a corpse — zero — so the ONLY honest
// answer to "why is there no data here" comes from what the tracker recorded about itself.
import { blindSpans, explainGap, gapCause, NOTABLE_DOWN_S, outageKey } from '../src/lib/health.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }
const eq = (a, b, msg) =>
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`)

const NOW = 10_000
const cond = (ts, o = {}) => ({ kind: 'cond', ts, loc_on: true, perms: true, saver: false, ...o })
const down = (from, to, o = {}) => ({ kind: 'down', from, to, reason: 'killed', fault: true, ...o })
// compare on VALUES, not on the order the implementation happens to spread its keys in
const spanList = (spans) => spans.map((s) => [s.from, s.to, s.reason])

// ---- blindSpans: cond rows are TRANSITIONS, not samples ---------------------------------
{
  eq(blindSpans([], NOW), [], 'no transitions, nothing to say')
  eq(blindSpans([cond(100)], NOW), [], 'everything healthy → no blind span')

  // Location switched off at 200, back on at 500.
  const spans = blindSpans([cond(100), cond(200, { loc_on: false }), cond(500)], NOW)
  eq(spanList(spans), [[200, 500, 'location_off']],
    'a span opens on the row that reports trouble and closes on the one that clears it')

  // Still off: the span runs to now, because it is still TRUE. A transition-based log has no row
  // for "and it is still like this", so a reader that waited for a closing row would report
  // nothing at all about a tracker that is blind right this second.
  eq(spanList(blindSpans([cond(100), cond(200, { loc_on: false })], NOW)),
    [[200, NOW, 'location_off']],
    'a span still open at the end runs to now')

  eq(spanList(blindSpans([cond(200, { perms: false }), cond(400)], NOW)),
    [[200, 400, 'permission']],
    'a revoked permission is its own cause — the user needs to hear which one')

  // Two separate episodes, not one long one.
  eq(blindSpans([
    cond(100, { loc_on: false }), cond(200), cond(300, { loc_on: false }), cond(400),
  ], NOW).length, 2, 'off → on → off → on is two episodes')
}

// ---- explainGap: the null is a FINDING, not a shrug --------------------------------------
{
  const gap = { from: 1000, to: 2000 }

  ok(explainGap(gap, [], []) === null,
    'THE RULE: an unexplained gap means the tracker was ALIVE through it and had nothing to ' +
    'record. That is a parked car. It is not evidence of a failure and must never be rendered ' +
    'as one — this null is the entire bug fix.')

  eq(explainGap(gap, [down(900, 2100)], []),
    { kind: 'down', reason: 'killed', fault: true, from: 900, to: 2100 },
    'a recorded outage overlapping the gap explains it')

  ok(explainGap(gap, [down(3000, 4000)], []) === null,
    'an outage that does NOT overlap explains nothing — no borrowing another day\'s excuse')

  eq(explainGap(gap, [], [{ from: 500, to: 2500, reason: 'location_off' }]),
    { kind: 'blind', reason: 'location_off', fault: false, from: 500, to: 2500 },
    'a tracker that was up but blind explains the gap too — and it is nobody\'s fault but the ' +
    'switch that got flipped')

  // Downtime wins: if the process was dead it was also, trivially, blind. The dead process is
  // the more specific and more actionable fact.
  eq(explainGap(gap, [down(900, 2100)], [{ from: 500, to: 2500, reason: 'location_off' }]).kind,
    'down', 'a recorded outage outranks a blind span — being dead is the stronger claim')

  // Touching, not overlapping: a gap that starts exactly where an outage ended is a different
  // window, and the outage does not reach into it.
  ok(explainGap({ from: 2100, to: 3000 }, [down(900, 2100)], []) === null,
    'an outage that ends exactly where the gap starts does not explain it')
}

// ---- gapCause: every reason the ledger can carry has words ------------------------------
{
  for (const r of ['killed', 'system', 'stop', 'reboot', 'location_off', 'permission']) {
    ok(gapCause({ reason: r }).length > 0, `'${r}' has a plain-English cause`)
  }
  eq(gapCause(null), '', 'no cause, no words (never throws)')
  eq(gapCause({ reason: 'nonsense' }), '', 'an unknown reason says nothing rather than guessing')
  ok(NOTABLE_DOWN_S === 1800, 'the notable threshold is 30 minutes')
}

// ---- outageKey: dismissal identity must survive a ledger re-drain -----------------------
{
  // A dismissal is stored against this key and matched against it again after drainNativeHealth
  // rewrites the row. `from` and `reason` never move across a re-drain, so the key must be built
  // from exactly those and nothing volatile (an array index, the `to`, an object identity).
  const o = { from: 1700, to: 2400, reason: 'reboot', fault: false }
  eq(outageKey(o), 'reboot|1700', 'the key is reason|from — the two fields a re-drain preserves')
  // The same outage delivered again (new object, same facts) keys identically, so the dismissal
  // still matches. A blind span and a down at the same instant are different causes → different keys.
  eq(outageKey({ ...o }), outageKey(o), 're-delivery of the same outage keys the same')
  ok(outageKey({ from: 1700, reason: 'location_off' }) !== outageKey(o),
    'different causes at the same instant are different facts')
}

if (fails.length) {
  console.error('❌ health:\n' + fails.map((f) => '  - ' + f).join('\n'))
  process.exit(1)
}
console.log('✅ health')
