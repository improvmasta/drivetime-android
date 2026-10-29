// A drive ends at the car's last real VEHICLE motion — the arrival — not at the end of the
// walk from the car to the store door. The phone can't tell a slow car creep from a person on
// foot by speed alone, but a sit in the car (under the park threshold) followed by a steady
// sub-vehicle drift that never returns to vehicle speed is a walk-off, and it must not ride on
// the drive and inflate its duration. Mirrors the backend guard
// (test_boundaries.test_walk_off_after_arrival_does_not_extend_the_drive); segment.js's
// trailingKeep is a byte-for-byte port of detail._trailing_keep.
//
// Run: `node tests/walkoff.test.mjs` (part of `npm test`).
import assert from 'node:assert/strict'
import { segmentFixes } from '../src/lib/segment.js'

console.log('walkoff: a drive ends at the arrival, not the walk to the door')

const step = 3
const fixes = []
let t = 1_000_000
let lat = 42.0
const lon = -72.0
for (let i = 0; i < 5; i++) { fixes.push({ ts: t, lat, lon, speed_mph: 0 }); t += step }      // parked head
for (let i = 0; i < 60; i++) { lat += 0.001; fixes.push({ ts: t, lat, lon, speed_mph: 30 }); t += step } // driving
const arriveTs = t - step                                                                       // arrival = last moving fix
const alat = lat
for (let i = 0; i < 50; i++) { fixes.push({ ts: t, lat: alat, lon, speed_mph: 0 }); t += step } // sit ~2.5 min
for (let i = 0; i < 20; i++) { lat += 0.00003; fixes.push({ ts: t, lat, lon, speed_mph: 2.5 }); t += step } // walk off

const trips = segmentFixes(fixes, {})
assert.equal(trips.length, 1, 'one drive')
assert.equal(trips[0].end_ts, arriveTs,
  `drive ends at arrival, not after the sit+walk (${trips[0].end_ts} vs ${arriveTs})`)

console.log("✅ walkoff: the sit in the car and the walk to the door are trimmed off the drive")

// The leading mirror: the walk from the store door to the car (~3.5 mph — OVER the
// stopped threshold, so the plain stopped-trim can't touch it), then a sit in the car
// under the park threshold, then the drive. It must start at the departure rest, not the
// walk. Mirrors detail._leading_keep / test_walk_on_before_departure_does_not_pad_the_drive.
console.log('walkon: a drive starts at the departure, not the walk from the door')

const fixes2 = []
let t2 = 2_000_000
let lat2 = 43.0
for (let i = 0; i < 40; i++) { lat2 += 0.00005; fixes2.push({ ts: t2, lat: lat2, lon, speed_mph: 3.5 }); t2 += step } // walk to the car
const sitStart = t2
for (let i = 0; i < 17; i++) { fixes2.push({ ts: t2, lat: lat2, lon, speed_mph: 0 }); t2 += step }   // sit ~50 s
for (let i = 0; i < 60; i++) { lat2 += 0.001; fixes2.push({ ts: t2, lat: lat2, lon, speed_mph: 30 }); t2 += step } // driving
for (let i = 0; i < 110; i++) { fixes2.push({ ts: t2, lat: lat2, lon, speed_mph: 0 }); t2 += step }  // parked tail

const trips2 = segmentFixes(fixes2, {})
assert.equal(trips2.length, 1, 'one drive')
assert.ok(trips2[0].start_ts >= sitStart,
  `drive starts at the departure rest, not the walk (${trips2[0].start_ts} vs sit ${sitStart})`)

console.log('✅ walkon: the walk across the lot is trimmed off the drive\'s head')

// Terminal-stop absorb: a split-point-grade stop (≥2 min) within 150 m of the final park
// IS the arrival (the gas pump in the destination's own lot); the drive ends at the
// pull-up and the intra-lot hop comes off. Mirrors detail._absorb_terminal_stop /
// test_terminal_stop_absorbs_the_arrival (real case: Costco gas, pump → spot 92 m).
console.log('gasstop: a drive ends when it pulls up to a terminal stop')

const fixes3 = []
let t3 = 3_000_000
let lat3 = 44.0
for (let i = 0; i < 5; i++) { fixes3.push({ ts: t3, lat: lat3, lon, speed_mph: 0 }); t3 += step }
for (let i = 0; i < 60; i++) { lat3 += 0.0004; fixes3.push({ ts: t3, lat: lat3, lon, speed_mph: 30 }); t3 += step } // driving
const pumpTs = t3 - step                                                                          // pulled up to the pump
for (let i = 0; i < 50; i++) { fixes3.push({ ts: t3, lat: lat3, lon, speed_mph: 0 }); t3 += step } // 150 s at the pump
for (let i = 0; i < 4; i++) { lat3 += 0.0002; fixes3.push({ ts: t3, lat: lat3, lon, speed_mph: 14 }); t3 += step } // ~90 m hop
for (let i = 0; i < 110; i++) { fixes3.push({ ts: t3, lat: lat3, lon, speed_mph: 0 }); t3 += step } // parked

const trips3 = segmentFixes(fixes3, {})
assert.equal(trips3.length, 1, 'one drive')
assert.ok(Math.abs(trips3[0].end_ts - pumpTs) <= 2 * step,
  `drive ends at the pump pull-up (${trips3[0].end_ts} vs ${pumpTs})`)

console.log('✅ gasstop: the pump time and the hop to the spot come off the drive')
