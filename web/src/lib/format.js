// Formatting helpers — ported from the original inline dashboard helpers.
//
// DURATIONS ARE ROLE-BASED, not user-configurable. There is exactly one format per role, and
// the role is decided by where the number sits — not by a setting:
//
//   durList()  compact "1h 30m" / "12m 39s"  — ONE drive or leg in a dense list row. Exact to
//                                   the second below an hour (see below), minutes above it.
//   durClock() digital "1:30:05"  — hero + live stats (DriveDetail's Time, the HUD clock).
//                                   Reads like a trip odometer; tabular numerals line up.
//
// hm()/hms() remain for relative/AGGREGATE copy ("45m stop", "3m ago", a day's roll-up).
// Do not add a fourth.
import { kmToDisplay, mphToDisplay, miToDisplay, clockOpts } from './units.js'

export const KM2MI = 0.621371

// raw miles — for the TAX/EXPORT path only, which is per-mile by IRS definition and must not
// follow the display-units pref. Anything on screen should use dist()/dist1() instead.
export const mi = (km) => (km || 0) * KM2MI

export function hm(minutes) {
  let m = Math.round(minutes || 0)
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`
}

// like hm but to the second — "44m 48s", "1h 5m", "42s" — for short averages.
export function hms(seconds) {
  if (seconds == null) return '–'
  let s = Math.round(seconds)
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${s}s`
}

// LIST role — a drive's (or leg's) own length in a dense row: "1h 30m", "12m 39s", "48s".
//
// Under the hour it goes to the SECOND. A drive is a specific event with an exact length, and
// "12m" for anything from 11:30 to 12:29 is a rounded-off summary of it — on the short hops
// that make up most of a mileage log, that's most of the number's precision thrown away. Past
// an hour the seconds stop earning their width and it stays minute-granular.
//
// Aggregates (day roll-ups, totals) do NOT use this — they use hm(), which is minute-granular
// by design: nobody reads a day's driving to the second.
export function durList(minutes) {
  const s = Math.round((minutes || 0) * 60)
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${s}s`
}

// HERO/LIVE role — a digital trip clock from MINUTES: "02:50" under an hour, "1:02:50" over it.
// Pair with font-variant-numeric: tabular. This is the INSTRUMENT role: it sits on the live HUD
// and the drive hero, where the reading has to hold still — so the minutes stay zero-padded
// ("02:50", never "2:50") and the seconds never leave. "10m 49s" is prose — you read it, rather
// than glancing at it — and that is durList()'s job in the dense list rows, a different role.
//
// The hour field only appears once there IS an hour. Padding it in unconditionally ("00:02:50")
// was an over-correction of the prose problem: it buys a fixed width by spending a quarter of
// the readout on a field that reads zero for the whole of most drives, and it makes every cell
// that holds one carry an hour's width whether or not the drive has one. A row that has to
// survive the hour arriving sizes its cell for "1:02:50" — that is a layout fix, not a string
// one (see the HUD well's duration cells).
export function durClock(minutes) {
  let s = Math.floor(Math.max(0, minutes || 0) * 60)
  const h = Math.floor(s / 3600); s -= h * 3600
  const m = Math.floor(s / 60); s -= m * 60
  const p = (n) => String(n).padStart(2, '0')
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`
}

export function agoStr(s) {
  if (s == null) return 'never'
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const WD = { weekday: 'short', month: 'short', day: 'numeric' }
// clock options are built per call: clockOpts() carries the user's 12/24h pref, and an empty
// object means "let the locale decide" (what the app did before the pref existed).
const HM = () => ({ hour: '2-digit', minute: '2-digit', ...clockOpts() })

export function fmtWhen(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d)) return iso
  return `${d.toLocaleDateString(undefined, WD)} ${d.toLocaleTimeString([], HM())}`
}

export function dayLabel(iso) {
  const d = new Date(iso)
  if (isNaN(d)) return iso
  const today = new Date()
  const y = new Date(today)
  y.setDate(today.getDate() - 1)
  const same = (a, b) => a.toDateString() === b.toDateString()
  // every divider carries a real date — Today/Yesterday keep the friendly word but
  // still show the month/day so the log never leaves you guessing what "Today" was.
  const md = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (same(d, today)) return `Today · ${md}`
  if (same(d, y)) return `Yesterday · ${md}`
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
}

// Coarsening date buckets for a long ledger. The Mileage list can span a whole year, so a
// per-day header on every drive would be hundreds of dividers. Recent drives keep their own
// day; older ones fold into Last week → Earlier this month → Last month → a "May 2026" month
// header. Returns { key, label } — key groups contiguous drives, label is the shown header.
// Priority is by recency (first match wins), so week/month buckets never double-count a drive.
export function periodBucket(iso) {
  const d = new Date(iso)
  if (isNaN(d)) return { key: 'unknown', label: 'Undated' }
  const midnight = (x) => { const c = new Date(x); c.setHours(0, 0, 0, 0); return c }
  const now = new Date()
  const daysAgo = Math.round((midnight(now) - midnight(d)) / 86400000)
  const md = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (daysAgo <= 0) return { key: 't0', label: `Today · ${md}` }
  if (daysAgo === 1) return { key: 't1', label: `Yesterday · ${md}` }
  // the past week keeps individual day headers
  if (daysAgo <= 6)
    return { key: 'd' + midnight(d).getTime(), label: d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }) }
  if (daysAgo <= 13) return { key: 'lw', label: 'Last week' }
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth())
    return { key: 'tm', label: 'Earlier this month' }
  const lm = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  if (d.getFullYear() === lm.getFullYear() && d.getMonth() === lm.getMonth())
    return { key: 'lm', label: 'Last month' }
  return { key: 'm' + d.getFullYear() + '-' + d.getMonth(), label: d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) }
}

export const timeLabel = (iso) => {
  const d = new Date(iso)
  return isNaN(d) ? '' : d.toLocaleTimeString([], HM())
}

// Local clock time to the minute (e.g. "8:14 AM") from epoch seconds — for the
// drive's Started/Arrived stat cells (compact, no seconds).
export const clockHM = (ts) =>
  ts == null ? '' : new Date(ts * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...clockOpts() })

// hour is 'numeric', not '2-digit' — "8:14:07 AM", never "08:14:07" (the midnight hour
// keeps its honest 0 in 24h locales; nothing else gets a leading zero)
const HMS = () => ({ hour: 'numeric', minute: '2-digit', second: '2-digit', ...clockOpts() })

// Local clock time to the second (e.g. "4:22:07 PM") from an ISO string OR an
// epoch-seconds number — for the precise move-onset/offset boundaries.
export function clockS(when) {
  if (when == null) return ''
  const d = typeof when === 'number' ? new Date(when * 1000) : new Date(when)
  return isNaN(d) ? '' : d.toLocaleTimeString([], HMS())
}

// A drive's route as "start → destination" (labeled places), falling back to the
// road corridor when neither endpoint is known. Shared by list rows + detail titles.
export function routeLabel(t) {
  if (t.start_label || t.dest_label) return `${t.start_label || '—'} → ${t.dest_label || '—'}`
  return t.corridor || 'Drive'
}

export const num = (n) => (n || 0).toLocaleString()
export const miles1 = (km) => mi(km).toFixed(1)

// ---- DISPLAY formatters — these follow the user's units pref; use them in markup ----
// Distance in: km (storage). Speed in: mph (storage). Out: whatever the user reads in.
export { distUnit, speedUnit } from './units.js'

export const dist = (km) => kmToDisplay(km)
export const dist1 = (km) => kmToDisplay(km).toFixed(1)
export const dist0 = (km) => Math.round(kmToDisplay(km))

// The mileage ledger's rows arrive pre-computed in MILES (localmileage.js builds them for the
// tax path, where per-mile is the unit the IRS rate is defined in). These render those rows in
// whatever the user reads in, without disturbing the miles the CSV export and the $/mile rates
// are calculated from — the money must not move when the display unit does.
export const distMi1 = (miles) => miToDisplay(miles).toFixed(1)
export const distMi0 = (miles) => Math.round(miToDisplay(miles))
// a speed for display: rounds, converts, and shows an em-dash when there's nothing to show
export const spd = (v) => (v == null ? '–' : Math.round(mphToDisplay(v)))

// legacy alias: raw mph, no conversion. Only for internal comparisons against mph thresholds.
export const mph = (v) => (v == null ? '–' : Math.round(v))
