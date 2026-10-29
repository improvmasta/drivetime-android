// Golden parity test for the gas-stop merge-suggestion port (lib/localmerge.js).
//
// The fixture is produced by tests/gen-merge-fixture.py, which runs the REAL
// backend/detail.py `merge_suggestions()` over a set of synthetic drives aimed at every
// branch of the rule (gap too short / too long / both inclusive boundaries, resumed off-spot,
// out-and-back, dismissed, a hidden drive between a valid pair, a pathless drive). If the
// Python's rules move, regenerate and this test tells you the port drifted:
//
//     python3 tests/gen-merge-fixture.py && npm test
//
// No IndexedDB here — this pins the pure function. The IDB wrapper (mergeSuggestionsLocal)
// only does the filter/sort/limit that this test performs inline, mirroring it exactly.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeMergeSuggestions } from '../src/lib/localmerge.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const g = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'merge.synthetic.json'), 'utf8'))

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }
const eq = (a, b, msg) =>
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg}\n      got  ${JSON.stringify(a)}\n      want ${JSON.stringify(b)}`)

// The same preparation mergeSuggestionsLocal() does before calling the pure fn: drop hidden
// drives, newest first (the Python's `WHERE hidden=0 ORDER BY start_ts DESC`).
const drives = g.raw.drives
  .filter((d) => !d.hidden)
  .sort((a, b) => b.start_ts - a.start_ts)
const dismissed = new Set(g.raw.dismissed)

const got = computeMergeSuggestions(drives, dismissed)

// Whole-list parity: same suggestions, same order, same fields.
eq(got, g.expected, 'localmerge matches detail.merge_suggestions on the synthetic set')

// And spell out the branches, so a failure says WHICH rule drifted rather than just
// "the arrays differ".
const keys = new Set(got.map((s) => `${s.earlier_id}->${s.later_id}`))
ok(keys.has('1->2'), 'the archetype pair (6-min stop, same spot, 5.6 km onward) suggests')
ok(keys.has('13->15'), 'a HIDDEN drive between a valid pair is filtered before adjacency')
ok(keys.has('18->19'), 'a gap of exactly 4.0 min qualifies (window is inclusive)')
ok(keys.has('20->21'), 'a gap of exactly 15.0 min qualifies (window is inclusive)')
ok(keys.has('22->23'), 'resuming 445 m away is the same spot (<= 0.5 km)')
ok(keys.has('26->27'), '1.61 km of onward progress qualifies (>= 1.5 km)')
ok(got.length === 6, `exactly 6 suggestions (got ${got.length})`)

// Negatives, named. Each of these is a drive pair that LOOKS adjacent but must not suggest.
const absent = (k, why) => ok(!keys.has(k), `${why} must NOT suggest (${k})`)
absent('3->4', 'a 2-min stop is traffic, not fuel')
absent('5->6', 'a 20-min stop is a visit')
absent('7->8', 'resuming 1.1 km away means you drove off and came back')
absent('9->10', 'ending back where you started is an out-and-back')
absent('11->12', 'a pair the user dismissed')
absent('16->17', 'a pathless drive has nothing to measure')
absent('24->25', 'resuming 556 m away is a different place (> 0.5 km)')
absent('28->29', 'only 1.40 km onward is not progress (< 1.5 km)')

// A dismissal is keyed by the later leg's start_ts — the same stable boundary a merge uses,
// so it survives the fixes->trips rebuild even though the trip ids do not.
const undismissed = computeMergeSuggestions(drives, new Set())
ok(undismissed.length === 7, `clearing the dismissal restores its pair (got ${undismissed.length}, want 7)`)
ok(undismissed.some((s) => `${s.earlier_id}->${s.later_id}` === '11->12'),
  'the dismissed pair is the one that comes back')

if (fails.length) {
  console.error('❌ localmerge:\n' + fails.map((f) => '  - ' + f).join('\n'))
  process.exit(1)
}
console.log(`✅ localmerge: ${got.length} suggestions match detail.merge_suggestions across every branch`)
