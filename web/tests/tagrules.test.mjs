// Golden/unit tests for the auto-tagging evaluator (lib/tagrules.js) — the pure half only,
// so no IndexedDB is needed. Same self-contained harness as localseg.test.mjs.
import {
  parseConditions, parsePlace, driveFields, driveMatches, driveEndpoints,
  firstRuleFor, planAssignments, ruleMatchesDrive,
} from '../src/lib/tagrules.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`)

// A rule helper (conditions may be an object or JSON string).
const rule = (id, tag_id, conditions, extra = {}) =>
  ({ id, tag_id, enabled: 1, sort: 0, conditions, ...extra })
const drive = (start_ts, start_local, extra = {}) => ({ start_ts, start_local, ...extra })

// ---- driveFields: TZ-free weekday + minute-of-day ----
eq(driveFields('2026-07-12T08:14:00'), { dow: 0, minute: 494 }, 'driveFields Sunday 08:14')
eq(driveFields('2026-07-13T00:00'), { dow: 1, minute: 0 }, 'driveFields Monday midnight')
eq(driveFields('2026-07-17T23:59:59'), { dow: 5, minute: 23 * 60 + 59 }, 'driveFields Friday 23:59')
ok(driveFields('') === null, 'driveFields empty → null')
ok(driveFields('garbage') === null, 'driveFields unparseable → null')

// ---- parseConditions: string + object, filtering, sentinels ----
eq(parseConditions('{"days":[1,2],"start_min":480,"end_min":1020}'),
  { days: [1, 2], start_min: 480, end_min: 1020, vehicle_id: null, place: null }, 'parseConditions JSON string')
eq(parseConditions({ days: [0, 7, 3, -1], start_min: '', end_min: null }),
  { days: [0, 3], start_min: null, end_min: null, vehicle_id: null, place: null }, 'parseConditions filters bad days + blank times')
eq(parseConditions(null), { days: [], start_min: null, end_min: null, vehicle_id: null, place: null }, 'parseConditions null → all-any')
eq(parseConditions('not json'), { days: [], start_min: null, end_min: null, vehicle_id: null, place: null }, 'parseConditions bad JSON → all-any')

// ---- parsePlace: normalize / reject ----
eq(parsePlace({ lat: 42.1, lon: -72.6 }), { lat: 42.1, lon: -72.6, role: 'either', label: null, place_id: null }, 'parsePlace defaults role either')
eq(parsePlace({ lat: 42.1, lon: -72.6, role: 'start', label: 'Office', place_id: 3 }),
  { lat: 42.1, lon: -72.6, role: 'start', label: 'Office', place_id: 3 }, 'parsePlace keeps role + display fields')
eq(parsePlace({ lat: 42.1, lon: -72.6, role: 'bogus' }), { lat: 42.1, lon: -72.6, role: 'either', label: null, place_id: null }, 'parsePlace bad role → either')
ok(parsePlace(null) === null, 'parsePlace null → null')
ok(parsePlace({ lat: 'x', lon: 1 }) === null, 'parsePlace non-numeric → null')
eq(parseConditions({ place: { lat: 42.1, lon: -72.6 } }).place,
  { lat: 42.1, lon: -72.6, role: 'either', label: null, place_id: null }, 'parseConditions parses place')

// ---- driveMatches: days, time window, overnight wrap, vehicle ----
const F = (s) => driveFields(s)
ok(driveMatches(F('2026-07-13T09:00'), parseConditions({ days: [1], start_min: 480, end_min: 1020 })), 'Mon 9am in Mon 8-17 window')
ok(!driveMatches(F('2026-07-12T09:00'), parseConditions({ days: [1], start_min: 480, end_min: 1020 })), 'Sun rejected by Mon-only rule')
ok(!driveMatches(F('2026-07-13T07:00'), parseConditions({ days: [1], start_min: 480, end_min: 1020 })), 'Mon 7am before window')
ok(driveMatches(F('2026-07-13T05:00'), parseConditions({ start_min: 1320, end_min: 360 })), 'overnight window matches 5am')
ok(driveMatches(F('2026-07-13T23:00'), parseConditions({ start_min: 1320, end_min: 360 })), 'overnight window matches 11pm')
ok(!driveMatches(F('2026-07-13T12:00'), parseConditions({ start_min: 1320, end_min: 360 })), 'overnight window rejects noon')
ok(driveMatches(F('2026-07-13T12:00'), parseConditions({})), 'empty conditions match any drive')
// vehicle: a rule that names a vehicle matches nothing until a drive carries that vehicle
ok(!driveMatches(F('2026-07-13T12:00'), parseConditions({ vehicle_id: 'v1' }), null), 'vehicle rule no-match when drive has none')
ok(driveMatches(F('2026-07-13T12:00'), parseConditions({ vehicle_id: 'v1' }), 'v1'), 'vehicle rule matches its vehicle')

// ---- firstRuleFor: ascending sort wins ----
const norm = (rules) => rules // planAssignments normalizes internally; firstRuleFor takes pre-normalized
// Build normalized rules the way planAssignments would (enabled, _cond, sorted):
function normalized(rules) {
  return rules.filter((r) => r.enabled && r.tag_id != null)
    .map((r) => ({ ...r, _cond: parseConditions(r.conditions) }))
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || String(a.id).localeCompare(String(b.id)))
}
{
  const rules = normalized([
    rule('b', 20, { days: [1] }, { sort: 2 }),
    rule('a', 10, { days: [1] }, { sort: 1 }),
  ])
  const hit = firstRuleFor(F('2026-07-13T09:00'), rules)
  eq(hit && hit.tag_id, 10, 'firstRuleFor: lower sort wins')
  ok(firstRuleFor(F('2026-07-14T09:00'), rules) === null, 'firstRuleFor: no match → null (Tue vs Mon rules)')
}

// ---- planAssignments: only unclassified, first match, guards ----
{
  const rules = [rule('r1', 10, { days: [1] }), rule('r2', 20, { days: [6] })]
  const drives = [
    drive(100, '2026-07-13T09:00'),                 // Mon → r1 (unclassified)
    drive(200, '2026-07-18T09:00'),                 // Sat → r2
    drive(300, '2026-07-13T09:00'),                 // Mon but already tagged → skip
    drive(400, '2026-07-13T09:00'),                 // Mon but excluded → skip
    drive(500, '2026-07-14T09:00'),                 // Tue → no rule
  ]
  const purposes = [
    { start_ts: 300, tag_id: 99 },                  // manual tag
    { start_ts: 400, excluded: 1 },                 // excluded
  ]
  const plan = planAssignments(drives, purposes, rules)
  eq(plan, [
    { start_ts: 100, tag_id: 10, rule_id: 'r1' },
    { start_ts: 200, tag_id: 20, rule_id: 'r2' },
  ], 'planAssignments: unclassified matches only, classified skipped')
}
eq(planAssignments([drive(1, '2026-07-13T09:00')], [], []), [], 'planAssignments: no rules → []')
eq(planAssignments([drive(1, '2026-07-13T09:00')], [], [rule('x', 10, {}, { enabled: 0 })]), [], 'planAssignments: disabled rule ignored')
eq(planAssignments([drive(1, '2026-07-13T09:00')], [], [rule('x', null, {})]), [], 'planAssignments: rule without a tag ignored')

// ---- ruleMatchesDrive (preview helper) ----
ok(ruleMatchesDrive(rule('r', 10, { days: [1] }), drive(1, '2026-07-13T09:00')), 'ruleMatchesDrive true on Monday')
ok(!ruleMatchesDrive(rule('r', 10, { days: [1] }), drive(1, '2026-07-14T09:00')), 'ruleMatchesDrive false on Tuesday')
ok(!ruleMatchesDrive(rule('r', null, {}), drive(1, '2026-07-13T09:00')), 'ruleMatchesDrive false without a tag')

// ---- place conditions: coordinate match by role, endpoints threaded through ----
{
  const OFFICE = { lat: 42.100, lon: -72.600 } // the tagged place
  // path: starts AT the office, ends ~44 km north
  const toHome = (extra = {}) => drive(1, '2026-07-13T09:00', { path: '[[42.100,-72.600],[42.500,-72.600]]', ...extra })
  const fromHome = (extra = {}) => drive(2, '2026-07-13T17:00', { path: '[[42.500,-72.600],[42.100,-72.600]]', ...extra })
  const neither = (extra = {}) => drive(3, '2026-07-13T12:00', { path: '[[42.500,-72.600],[42.400,-72.600]]', ...extra })

  eq(driveEndpoints(toHome()), { start: [42.1, -72.6], end: [42.5, -72.6] }, 'driveEndpoints slices path ends')
  ok(driveEndpoints({ path: '' }) === null, 'driveEndpoints empty path → null')

  const condEither = parseConditions({ place: OFFICE })
  const condStart = parseConditions({ place: { ...OFFICE, role: 'start' } })
  const condEnd = parseConditions({ place: { ...OFFICE, role: 'end' } })
  const F9 = F('2026-07-13T09:00')
  ok(driveMatches(F9, condEither, null, driveEndpoints(toHome())), 'either matches when start is the place')
  ok(driveMatches(F9, condEither, null, driveEndpoints(fromHome())), 'either matches when end is the place')
  ok(!driveMatches(F9, condEither, null, driveEndpoints(neither())), 'either rejects when neither end is the place')
  ok(driveMatches(F9, condStart, null, driveEndpoints(toHome())), 'start-role matches origin at the place')
  ok(!driveMatches(F9, condStart, null, driveEndpoints(fromHome())), 'start-role rejects when only the destination is the place')
  ok(driveMatches(F9, condEnd, null, driveEndpoints(fromHome())), 'end-role matches destination at the place')
  ok(!driveMatches(F9, condEnd, null, driveEndpoints(toHome())), 'end-role rejects when only the origin is the place')
  // a place rule with no endpoints supplied can't match (guards planAssignments' lazy slice)
  ok(!driveMatches(F9, condEither, null, null), 'place rule with no endpoints → no match')
  // a place rule ALSO honours day/time — an origin match on the wrong day still fails
  ok(!driveMatches(F('2026-07-14T09:00'), parseConditions({ place: OFFICE, days: [1] }), null, driveEndpoints(toHome())),
    'place + day: Tuesday drive rejected by a Monday place rule')

  // planAssignments computes endpoints itself and applies a place rule
  const plan = planAssignments([toHome(), neither()], [], [rule('office', 7, { place: OFFICE })])
  eq(plan, [{ start_ts: 1, tag_id: 7, rule_id: 'office' }], 'planAssignments applies a place rule to the touching drive only')

  // ruleMatchesDrive (preview) reads the drive's own path
  ok(ruleMatchesDrive(rule('office', 7, { place: OFFICE }), toHome()), 'ruleMatchesDrive true when the drive touches the place')
  ok(!ruleMatchesDrive(rule('office', 7, { place: OFFICE }), neither()), 'ruleMatchesDrive false when it does not')
}

if (fails.length) {
  console.error('❌ tagrules:\n' + fails.map((f) => '  - ' + f).join('\n'))
  process.exit(1)
}
console.log('✅ tagrules: evaluator matches across ' +
  'driveFields/parseConditions/driveMatches/firstRuleFor/planAssignments')
