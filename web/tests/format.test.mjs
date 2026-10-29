// durClock(): the INSTRUMENT duration role (format.js). One format, two surfaces — the live HUD
// and the drive page's Time hero both wear it, so this is what "one instrument format" means in
// practice and there is exactly one place to break it.
//
// The rule, and why each half of it is a rule:
//   1. NO HOUR FIELD UNTIL THERE IS AN HOUR. "00:02:50" spends a quarter of the readout saying
//      the drive is not an hour old, which is true of most drives for most of their length.
//   2. THE MINUTES STAY ZERO-PADDED. "02:50", never "2:50" — the padding is what makes it an
//      instrument rather than prose, and it is the half that survived from the previous round.
//   3. THE SECONDS NEVER LEAVE, at any length. A trip clock that stops counting seconds after an
//      hour has stopped being a clock. (durList() is the role that goes minute-granular; it is a
//      different role, for the dense list rows, and it is not this.)
//
// Run: `node tests/format.test.mjs` (part of `npm test`).
import assert from 'node:assert/strict'
import { durClock } from '../src/lib/format.js'

const M = (s) => s / 60 // the input is MINUTES; the interesting cases are all in seconds

console.log('durClock: an hour field only when there is an hour, seconds always, minutes padded')

// ── under the hour: MM:SS, zero-padded ──────────────────────────────────────────────────────
assert.equal(durClock(M(0)), '00:00', 'a drive at zero reads 00:00, not 0:00 and not 00:00:00')
assert.equal(durClock(M(9)), '00:09', 'single-digit seconds pad')
assert.equal(durClock(M(170)), '02:50', 'the round\'s own example: 2m50s is 02:50')
assert.equal(durClock(M(164)), '02:44', 'the cell that used to wrap at 00:02:44')
assert.equal(durClock(M(599)), '09:59', 'single-digit minutes pad')
assert.equal(durClock(M(600)), '10:00', 'two-digit minutes are unchanged by the padding')
assert.equal(durClock(M(3599)), '59:59', 'the last second before the hour is still MM:SS')

// ── the hour lands ──────────────────────────────────────────────────────────────────────────
assert.equal(durClock(M(3600)), '1:00:00', 'the hour arrives exactly at 3600s')
assert.equal(durClock(M(3770)), '1:02:50', 'the round\'s own example: 1h2m50s is 1:02:50')
assert.equal(durClock(M(3661)), '1:01:01', 'minutes and seconds both pad against the hour')
assert.equal(durClock(M(36000)), '10:00:00', 'a two-digit hour is not padded either — 10, not 010')

// The hour is NOT zero-padded: it is the field that only exists when it has a value, so a
// leading zero on it would be the very thing this format removed.
assert.ok(!durClock(M(3600)).startsWith('0'), 'the hour field never pads to two digits')

// Seconds survive the hour — the reading is a stopwatch at every length, never "1h 2m".
for (const s of [3601, 7325, 86_399]) {
  assert.match(durClock(M(s)), /^\d+:[0-5]\d:[0-5]\d$/, `${s}s keeps H:MM:SS`)
}

// ── the widest reading a cell must hold ─────────────────────────────────────────────────────
// The HUD well sizes its duration cells for this string (.mg.t). If this ever gets wider than
// 7 characters for a plausible drive, the cells are wrong before the format is.
assert.equal(durClock(M(3770)).length, 7, 'the wide form is 7 chars — what .mg.t is sized for')
assert.equal(durClock(M(170)).length, 5, 'the common form is 5')

// ── floor, never round; never negative ──────────────────────────────────────────────────────
// A stopwatch shows the second it has COMPLETED. Rounding makes the live clock skip and repeat
// (the bug the HUD's 200ms quantised sampler exists to avoid) — the formatter must not undo it.
assert.equal(durClock(M(170.9)), '02:50', 'a part-second is floored, not rounded up')
assert.equal(durClock(M(3599.99)), '59:59', 'and it cannot round its way into an hour early')
assert.equal(durClock(-5), '00:00', 'a negative clock is clamped, not rendered with a minus')
assert.equal(durClock(null), '00:00', 'null reads as zero, not NaN')
assert.equal(durClock(undefined), '00:00', 'undefined reads as zero, not NaN')

console.log('✅ format: durClock holds the instrument rule at every length')
