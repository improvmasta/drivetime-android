// Manually-added drives (lib/manual.js) — the invariants that, if broken, either lose a drive
// the user typed by hand or quietly corrupt his numbers.
//
// Four things are pinned here, and each of them is a bug we would otherwise ship:
//
//   1. NULLS, NOT ZEROS. The stats engines SKIP a null and AVERAGE IN a zero. A manual drive has
//      no measured speed, so `avg_moving_mph` must be null — write 0 and every hand-entered drive
//      silently drags the user's average speed toward zero.
//   2. DRIVING TIME STILL COUNTS. `moving_min` IS set (start→end is a real duration). So a manual
//      drive adds to the driving-time total while contributing nothing to the speed averages.
//      Those two facts have to hold AT THE SAME TIME, which is the whole trick.
//   3. IT SURVIVES THE REBUILD. `rebuildLocal` rewrites detail_trips from the raw fix buffer, and
//      a manual drive has no fixes. If the sweep can reach it, the drive is gone forever — there
//      is nothing to re-derive it from.
//   4. A ROUND TRIP IS TWO DRIVES, and they must not overlap (an overlap would double-count the
//      miles on a tax return, which is the expensive kind of bug).
//
// Run: `node tests/manual.test.mjs` (part of `npm test`).
import assert from 'node:assert/strict'
import { buildManualRecord, buildManualRow, isManual, manualId, distanceSanity } from '../src/lib/manual.js'
import { computeTotals } from '../src/lib/localmileage.js'
import { KM_TO_MI } from '../src/lib/segment.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

console.log('manual: a typed drive counts its miles, keeps its time, and never fakes a speed')

// A drive typed in: 9:00–9:40am, 20 km, Holyoke → Springfield.
const START = 1751376000 // a fixed epoch — no Date.now() in a test
const draft = {
  start_ts: START,
  end_ts: START + 40 * 60,
  distance_km: 20,
  start: { lat: 42.2043, lon: -72.6162, label: '12 Oak St' },
  end: { lat: 42.1015, lon: -72.5898, label: '88 Main St' },
}
const rec = buildManualRecord(draft)
const row = buildManualRow(rec)

// --- 1. nulls, not zeros ---------------------------------------------------------------------
for (const f of ['avg_moving_mph', 'max_mph', 'stopped_min', 'stop_pct',
                 'band_highway', 'band_local', 'hwy_avg_mph', 'hwy_min']) {
  ok(row[f] === null, `${f} must be null (not 0) — a zero would be averaged in as a measurement`)
}

// --- 2. the distance and the duration ARE known -----------------------------------------------
ok(row.distance_km === 20, 'distance survives')
ok(row.duration_min === 40, 'duration is derived from start→end')
ok(row.moving_min === 40, 'moving_min carries the duration — this is what makes driving time count')
ok(row.origin === 'manual', "origin is 'manual' — the flag every server-side sweep spares")
ok(row.n_fixes === 0, 'no fixes were recorded')

// --- identity ---------------------------------------------------------------------------------
ok(row.id === 'M' + START, 'id is M<start_ts>')
ok(isManual(row), 'isManual(row)')
ok(isManual(manualId(START)), 'isManual(id)')
ok(!isManual({ id: 'L' + START }), 'a phone-segmented L-row is NOT manual')
ok(!isManual({ id: 4711 }), 'a server row is NOT manual')
ok(row._local === 1, '_local, so dedupPreferLocal keeps it over any server copy')

// --- the path is real, so the drive gets a map + endpoint labels + a tag suggestion ------------
ok(JSON.parse(row.path).length === 2, 'a 2-point path is synthesized from the endpoints')
ok(rec.start_label === '12 Oak St' && rec.end_label === '88 Main St', 'endpoint labels are stored')
ok(rec.path_src === 'crow', "no router → path_src is 'crow' (a straight line, and it says so)")

// --- 3. THE BIG ONE: it must not poison the averages -------------------------------------------
//
// One real GPS drive at 60 mph, one manual drive with no speeds. The period average MUST still be
// 60 — the manual drive contributes its miles and its time, but no speed at all.
const gps = {
  id: 'L1', _local: 1, start_ts: START + 86400, end_ts: START + 86400 + 3600,
  distance_km: 96.5, duration_min: 60, moving_min: 60, avg_moving_mph: 60, max_mph: 72,
}
const totals = computeTotals([gps, row], null, 0, START + 200000)

ok(totals.trips === 2, 'a manual drive counts as a trip')
ok(Math.abs(totals.km - 116.5) < 0.01, "its miles are in the total (96.5 + 20)")
// 60 + 40 = 100 min = 1.67 h, which computeTotals rounds to one decimal.
ok(totals.moving_h === 1.7, `its 40 min IS in the driving-time total (got ${totals.moving_h}h, want 1.7h)`)
ok(totals.avg_mph === 60, `avg speed is untouched by the manual drive (got ${totals.avg_mph}, want 60)`)
ok(totals.median_mph === 60, `median speed is untouched (got ${totals.median_mph}, want 60)`)
ok(totals.top_mph === 72, 'top speed is the GPS drive\'s — the manual drive claims none')

// The counter-test: this is what a ZEROED manual drive would have done to the same numbers.
const zeroed = { ...row, avg_moving_mph: 0, max_mph: 0 }
const bad = computeTotals([gps, zeroed], null, 0, START + 200000)
ok(bad.avg_mph < 60, 'sanity: zeros WOULD have dragged the average down — which is why we use null')

// --- 4. a round trip is two non-overlapping drives ---------------------------------------------
// (mirrors what DriveFormModal.save builds: the return leg departs when the outbound arrived)
const outbound = row
const back = buildManualRow(buildManualRecord({
  ...draft,
  start_ts: draft.end_ts,
  end_ts: draft.end_ts + (draft.end_ts - draft.start_ts),
  start: draft.end,
  end: draft.start,
}))
ok(back.start_ts >= outbound.end_ts, 'the return leg cannot overlap the outbound (would double-count)')
ok(back.id !== outbound.id, 'two distinct drives, each with its own identity')
ok(back.distance_km === outbound.distance_km, 'the way back is the same distance')
const rt = computeTotals([outbound, back], null, 0, START + 200000)
ok(rt.trips === 2 && Math.abs(rt.km - 40) < 0.01, 'a round trip logs 2 drives and 40 km, once')

// --- the distance sanity floor -------------------------------------------------------------
// A road can never be shorter than the straight line. Catching that is the difference between a
// typo and a wrong number on a tax return.
// (Holyoke→Springfield is ~11.7 mi as the crow flies.)
ok(distanceSanity({ start: draft.start, end: draft.end, distance_km: 20 }) === null,
   '20 km over an ~11.7 mi straight line is plausible — no warning')
ok(distanceSanity({ start: draft.start, end: draft.end, distance_km: 2 }) !== null,
   '2 km between two places 11.7 mi apart is impossible — warn')
ok(distanceSanity({ start: draft.start, end: draft.end, distance_km: null }) === null,
   'no distance yet → nothing to warn about')

// --- a manual drive with no endpoints at all still logs its miles ------------------------------
// (the driver who just wants "yesterday, 14 miles, business" and has no addresses to give)
const bare = buildManualRow(buildManualRecord({
  start_ts: START, end_ts: START + 1800, distance_km: 14,
}))
ok(JSON.parse(bare.path).length === 0, 'no endpoints → no path (and so no map), which is fine')
ok(bare.distance_km === 14 && bare.moving_min === 30, 'its miles and time still count')
const bareTotals = computeTotals([bare], null, 0, START + 200000)
ok(bareTotals.km === 14 && bareTotals.avg_mph === null,
   'miles counted; no speed invented from thin air')

if (fails.length) {
  console.error('\n✗ manual: ' + fails.length + ' failure(s)')
  for (const f of fails) console.error('  - ' + f)
  process.exit(1)
}
console.log('✓ manual: ' + 'all assertions passed')
