// Display units + clock preference — the app's two "how do I read a number" knobs.
//
// Deliberately dependency-free plain JS (no runes, no svelte/store import): lib/format.js
// imports this, notify.js imports format.js, and tests/notify.test.mjs runs notify.js under
// plain node. Anything rune-shaped in this import graph breaks that test.
//
// The DATA MODEL never changes: distances stay km, speeds stay mph, thresholds (HWY_MPH,
// FAST_MPH, the segmenter's stop/accel cuts) stay mph. These prefs convert at RENDER only.
//
// Reactivity: formatters are plain functions called from markup, so a template won't repaint
// on its own when the pref flips. `unitsVersion` is a hand-rolled Svelte store (the contract
// is just `{subscribe}`) that App.svelte keys the router on — flipping a pref remounts the
// current view, which re-runs every formatter. Unit changes are a once-at-setup action, so a
// remount is the right trade for not touching ~60 call sites.
import { getPref, setPref } from './prefs.js'

export const IMPERIAL = 'imperial'
export const METRIC = 'metric'

const MI_PER_KM = 0.621371
const KM_PER_MI = 1.609344

let _units = getPref('dt_units', IMPERIAL) === METRIC ? METRIC : IMPERIAL
// 'auto' follows the OS locale (what the app did before this pref existed)
let _clock = ['12', '24'].includes(getPref('dt_clock', 'auto')) ? getPref('dt_clock', 'auto') : 'auto'

const subs = new Set()
let version = 0

export const unitsVersion = {
  subscribe(fn) {
    fn(version)
    subs.add(fn)
    return () => subs.delete(fn)
  },
}

function bump() {
  version++
  for (const fn of subs) fn(version)
}

export const getUnits = () => _units
export const getClock = () => _clock
export const isMetric = () => _units === METRIC

export function setUnits(v) {
  _units = v === METRIC ? METRIC : IMPERIAL
  setPref('dt_units', _units)
  bump()
}

export function setClock(v) {
  _clock = ['12', '24'].includes(v) ? v : 'auto'
  setPref('dt_clock', _clock)
  bump()
}

// Clock options for toLocaleTimeString. An empty object lets the locale decide (the old
// behaviour, and what 'auto' means).
//
// 24h uses `hourCycle: 'h23'`, NOT `hour12: false`. They are not the same thing: with
// `hour12: false` the midnight hour formats as **24** — `new Date(2026,0,1,0,5)` renders as
// "24:05" rather than "00:05". h23 is the 00–23 cycle everyone actually means by "24-hour".
export const clockOpts = () =>
  _clock === 'auto' ? {} : _clock === '12' ? { hour12: true } : { hourCycle: 'h23' }

// ---- conversions (storage unit -> display unit) ----
// distance is stored in km; speed is stored in mph.
export const kmToDisplay = (km) => (_units === METRIC ? (km || 0) : (km || 0) * MI_PER_KM)
export const mphToDisplay = (v) => (_units === METRIC ? v * KM_PER_MI : v)
// the mileage ledger's rows are pre-computed in miles (the tax path's unit) — render them in
// whatever the user reads in, without touching the miles the $/mile rates are calculated from
export const miToDisplay = (miles) => (_units === METRIC ? (miles || 0) * KM_PER_MI : (miles || 0))

export const distUnit = () => (_units === METRIC ? 'km' : 'mi')
export const speedUnit = () => (_units === METRIC ? 'km/h' : 'mph')
