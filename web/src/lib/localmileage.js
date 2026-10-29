// Local (server-independent) mileage report — a port of backend/mileage.py's report()
// that computes the whole Mileage tab from the IndexedDB replica so it works with no
// server (STANDALONE.md B4). The pure core `computeMileageReport()` takes the raw replica
// rows and mirrors mileage.py's report shape key-for-key (same fields the view reads);
// `mileageReportLocal()` is the thin IDB wrapper used as the offline fallback in
// Mileage.load(). Uses a decimal-safe round (dround) so figures match the Python backend.
//
// No longer degrades: start/dest labels come from `makeLabeler` over the replicated places +
// geo_cache (they used to be dropped to null), and route-default suggestions are computed too
// (B7b). This report is now what the Mileage view renders — the server's own report is not
// fetched for display, because two reports over two id spaces cannot be swapped without
// re-keying and re-sorting the ledger. See Mileage.svelte's `load()`.

import * as idb from './idb.js'
import { KM_TO_MI } from './segment.js'
import { dedupPreferLocal } from './localseg.js'
import { makeLabeler } from './labels.js'

// Decimal round matching Python's round() for all realistic mileage inputs. It rounds the
// true binary value of x (what toFixed does) rather than pyround's `x * 10**n`, whose
// intermediate multiply loses a ULP on values like 9.8×0.725 (Python → 7.11, pyround →
// 7.10) and would drift the money a cent from the server. It differs from Python's
// round-half-to-even ONLY on exact binary ties (e.g. 0.125), which a mileage $ figure
// (miles × an IRS rate) can't land on — so on real data it's exact. Money deserves this
// over pyround's ±1-ULP contract; that's why localmileage doesn't share pyround.
function dround(x, n) {
  if (x == null || !isFinite(x)) return x
  return Number(x.toFixed(n))
}

const parsePath = (p) => {
  try {
    return p ? JSON.parse(p) : []
  } catch (e) {
    return []
  }
}

/**
 * Just a drive's first and last point, sliced straight out of the stored `path` JSON
 * without parsing the thousands of points between them. Everything that names a drive or
 * keys it to a route (endpoint labels, `odKey`, has_path) needs only the two ends, and a
 * drives list holds hundreds of paths at ~30 KB each — parsing them all to read four
 * numbers is most of what made the list slow.
 *
 * Returns `[first, last]` (or `[first]` for a one-point path, `[]` for none). Shape-compatible
 * with a full path for `odKey`, which reads only `path[0]` and `path[path.length - 1]`.
 */
export function pathEnds(p) {
  if (!p) return []
  const s = String(p)
  try {
    const i0 = s.indexOf('[', 1)
    if (i0 < 0) return []
    const j0 = s.indexOf(']', i0)
    if (j0 < 0) return []
    const first = JSON.parse(s.slice(i0, j0 + 1))
    const outer = s.lastIndexOf(']')
    const j1 = s.lastIndexOf(']', outer - 1)
    // One point: the last point's `]` IS the first's. Return a single entry so odKey()
    // yields null for a degenerate path, exactly as mileage.py's _od_key does.
    if (j1 <= j0) return [first]
    const i1 = s.lastIndexOf('[', j1)
    return [first, JSON.parse(s.slice(i1, j1 + 1))]
  } catch (e) {
    const full = parsePath(p)
    return full.length ? [full[0], full[full.length - 1]] : []
  }
}

// B7b: route-default suggestions. Port of mileage.py `_od_key` / `suggestion_map` — group
// drives by a coarse rounded origin→destination cell (~110 m) and remember the tag most
// recently applied on each route, so an unclassified drive can inherit its usual tag
// offline. The key is internal-only (drive-vs-drive within the replica), so a plain
// round-to-3 is enough; it need not string-match the server's key.
const od3 = (v) => Math.round(v * 1000) / 1000
export function odKey(path) {
  if (!path || path.length < 2) return null
  const a = path[0]
  const b = path[path.length - 1]
  if (a?.length < 2 || b?.length < 2) return null
  return `${od3(a[0])},${od3(a[1])}>${od3(b[0])},${od3(b[1])}`
}

/** {odKey: tag_id} — most-recently-applied tag per route (updated_ts desc, then start_ts). */
export function buildSuggestionMap(drives, purposes) {
  const purposeByTs = new Map(purposes.map((p) => [p.start_ts, p]))
  const tagged = []
  for (const d of drives) {
    const tp = purposeByTs.get(d.start_ts)
    if (tp && tp.tag_id != null)
      tagged.push({ path: pathEnds(d.path), tag_id: tp.tag_id, updated_ts: tp.updated_ts || 0, start_ts: d.start_ts })
  }
  tagged.sort((a, b) => b.updated_ts - a.updated_ts || b.start_ts - a.start_ts)
  const out = new Map()
  for (const r of tagged) {
    const k = odKey(r.path)
    if (k && !out.has(k)) out.set(k, r.tag_id) // first seen = most recent
  }
  return out
}

/** mileage_tags row → the API's tag shape (matches mileage.py `_tag_row`). */
function tagRow(t) {
  return {
    id: t.id,
    name: t.name,
    rate: dround(t.rate || 0, 4),
    deductible: !!t.deductible,
    color: t.color || '#8b98a8',
    sort: t.sort != null ? t.sort : 0,
  }
}

/**
 * Pure port of mileage.py `report()`. Inputs are the raw replica arrays; returns the
 * exact report dict the Mileage view consumes. `dedupPreferLocal` collapses a drive that
 * exists both device-segmented and server-synced (the phone's row wins) so nothing is
 * double-counted.
 */
// NOTE: this report is a key-for-key mirror of mileage.py's (golden-tested against a fixture
// dumped from it), so nothing gets added to a ledger row that the server's report doesn't also
// send. The track-edit marks the Mileage list draws are therefore NOT here — they're a display
// concern, layered on in the view from `sync.trackEditsByTs()`. Adding them to the row was the
// obvious move and it silently broke parity with the backend; don't.
export function computeMileageReport(
  { drives = [], purposes = [], tags = [], places = [], placeMeta = [], geoCache = [], tripVehicles = [] },
  frm = null, to = null, tagId = null
) {
  const tagsList = tags.map(tagRow).sort((a, b) => a.sort - b.sort || a.id - b.id)
  const tagsById = new Map(tagsList.map((t) => [t.id, t]))
  const deduped = dedupPreferLocal(drives)
  const purposeByTs = new Map(purposes.map((p) => [p.start_ts, p]))
  // vehicle overlay (keyed by the drive's stable start_ts) → each ledger row carries a
  // vehicle_id, so the list can chip it and the CSV can name a Vehicle column.
  const vehByTs = new Map(tripVehicles.map((t) => [t.start_ts, t.vehicle_id]))
  // route-default map is built over ALL tagged drives (not just the window), like the server
  const sug = buildSuggestionMap(deduped, purposes)
  // Endpoint names for the ledger + the IRS CSV's From/To columns (mileage.py _row_labels).
  const labeler = makeLabeler({ places, placeMeta, geoCache })

  // ledger: drives in the [frm,to] local-date window, newest first (mirrors _ledger's
  // `d.hidden = 0` + date filter + ORDER BY d.start_ts DESC).
  const rows = []
  const ledger = deduped
    .filter((d) => !d.hidden)
    .filter((d) => (frm == null || (d.date && d.date >= frm)) && (to == null || (d.date && d.date <= to)))
    .sort((a, b) => b.start_ts - a.start_ts)
  for (const d of ledger) {
    const tp = purposeByTs.get(d.start_ts)
    const tid = tp?.tag_id ?? null
    const excluded = !!(tp && tp.excluded)
    if (tagId && tid !== tagId) continue // single-tag filter (parity with _ledger)
    const miles = dround((d.distance_km || 0) * KM_TO_MI, 1)
    const rate = tid ? tagsById.get(tid)?.rate ?? 0 : 0
    // One slice of the path JSON serves both the route key and the two endpoint labels.
    const ends = pathEnds(d.path)
    const a = ends[0]
    const b = ends[ends.length - 1]
    // a drive's usual tag for its route — only surfaced while it's still unclassified
    const suggested = !tid && !excluded ? sug.get(odKey(ends)) ?? null : null
    rows.push({
      id: d.id,
      // start_ts is the stable identity (ids are re-minted by the fixes→trips rebuild):
      // it keys the durable purpose writes and breaks the ledger's sort ties.
      start_ts: d.start_ts,
      date: d.date,
      start_local: d.start_local,
      start_label: a ? labeler.endpointLabel(a[0], a[1]) : null,
      dest_label: b ? labeler.endpointLabel(b[0], b[1]) : null,
      miles,
      tag_id: tid,
      note: tp?.note ?? null,
      excluded,
      // provenance: 'rule:<id>' when the auto-tagging engine applied it → the row shows an
      // "auto" glyph. NULL/'user' = a person set it (or legacy). Only meaningful when tagged.
      source: tid ? tp?.source ?? null : null,
      suggested_tag_id: suggested,
      rate: dround(rate, 4),
      amount: dround(miles * rate, 2),
    })
    // attach the vehicle only when one is on record, so the parity golden (which passes no
    // vehicle overlay) stays byte-for-byte with mileage.py — it has no vehicle column.
    const vid = vehByTs.get(d.start_ts)
    if (vid != null) rows[rows.length - 1].vehicle_id = vid
    // Same reason, same trick: only a MANUAL drive carries an origin here. A GPS drive's row keeps
    // the exact shape mileage.py produces, so the parity golden stays byte-for-byte — and the CSV's
    // Entry column reads a missing origin as 'GPS', which is what it is.
    if (d.origin === 'manual') rows[rows.length - 1].origin = 'manual'
  }

  // aggregate into per-tag buckets + unclassified / excluded tallies (mirrors report())
  const buckets = new Map()
  const unclassified = { trips: 0, miles: 0, suggested: 0 }
  const excluded = { trips: 0, miles: 0 }
  for (const row of rows) {
    const tid = row.tag_id
    if (!tid) {
      if (row.excluded) {
        excluded.trips += 1
        excluded.miles += row.miles
      } else {
        unclassified.trips += 1
        unclassified.miles += row.miles
        if (row.suggested_tag_id) unclassified.suggested += 1
      }
      continue
    }
    const t = tagsById.get(tid) || {}
    let b = buckets.get(tid)
    if (!b) {
      b = {
        tag_id: tid,
        label: t.name ?? '?',
        color: t.color ?? '#8b98a8',
        deductible: t.deductible ?? false,
        rate: t.rate ?? 0,
        trips: 0,
        miles: 0,
        amount: 0,
      }
      buckets.set(tid, b)
    }
    b.trips += 1
    b.miles += row.miles
    b.amount += row.amount
  }

  // emit buckets in tag sort order (list_tags order), rounding once at the end
  const totals = []
  for (const t of tagsList) {
    if (buckets.has(t.id)) {
      const b = buckets.get(t.id)
      b.miles = dround(b.miles, 1)
      b.amount = dround(b.amount, 2)
      totals.push(b)
    }
  }
  const grand = {
    trips: totals.reduce((s, b) => s + b.trips, 0),
    miles: dround(totals.reduce((s, b) => s + b.miles, 0), 1),
    amount: dround(totals.reduce((s, b) => s + b.amount, 0), 2),
    deductible_amount: dround(totals.filter((b) => b.deductible).reduce((s, b) => s + b.amount, 0), 2),
    deductible_miles: dround(totals.filter((b) => b.deductible).reduce((s, b) => s + b.miles, 0), 1),
  }
  unclassified.miles = dround(unclassified.miles, 1)
  excluded.miles = dround(excluded.miles, 1)

  return { from: frm, to: to, tag_id: tagId, tags: tagsList, totals, grand, unclassified, excluded, rows }
}

// ---- B5: local period totals (Drives roll-up) ------------------------------------------
//
// Port of /api/totals for the fields the Drives strip reads: km, moving_h, top_mph (exact
// from the replica's per-drive rows) + avg_mph / median_mph (APPROXIMATE — the server reads
// per-second `fixes`, which the replica doesn't hold). Since detail.py sets each drive's
// avg_moving_mph = Σ(speed·dt)/Σdt over its moving fixes (i.e. that drive's per-fix mean),
// the period's per-fix mean is reconstructed as the moving-time-weighted mean of the
// per-drive averages — much closer than a distance-weighted miles/hours ratio, which biases
// high. median is the median drive's own avg speed (a rollup proxy). Miles/time/top match
// the server exactly; the two speeds are within tolerance, per STANDALONE.md B5.

const MEDIAN = (xs) => {
  const s = xs.filter((v) => v != null).sort((a, b) => a - b)
  if (!s.length) return null
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** A drive's embedded per-second speed samples above the server's moving cutoff (fixes with
 *  speed > 1 mph — red lights don't drag the average down). Empty for a drive without an
 *  embedded series (server-synced pre-app history, manual drives). */
function movingSpeeds(d) {
  let s = d.series
  if (typeof s === 'string') {
    try { s = JSON.parse(s) } catch (e) { return [] }
  }
  if (!Array.isArray(s)) return []
  const out = []
  for (const p of s) if (p && p.mph != null && p.mph > 1) out.push(p.mph)
  return out
}

/**
 * Pure period roll-up from replica detail_trips. `days` is the window length; `offset`
 * shifts it back that many windows (offset=1 → the prior same-length period, for the Drives
 * delta), matching /api/totals' start_ts window. `nowSec` is injected for testability.
 * Note: like the server, this does NOT exclude hidden drives.
 */
export function computeTotals(drivesRaw, days = null, offset = 0, nowSec = Date.now() / 1000) {
  let drives = dedupPreferLocal(drivesRaw)
  if (days) {
    const start = nowSec - days * (offset + 1) * 86400
    const end = nowSec - days * offset * 86400
    drives = drives.filter((d) => d.start_ts >= start && d.start_ts < end)
  }
  // Empty window → the server's SUM/MAX/mean are all NULL; mirror that (avoids a bogus
  // 0-vs-value delta on the Drives prior-period comparison).
  if (!drives.length) {
    return { trips: 0, km: null, moving_h: null, top_mph: null, avg_mph: null, median_mph: null, hwy_h: null, hwy_mph: null, _approx_speed: true }
  }
  const sumKm = drives.reduce((s, d) => s + (d.distance_km || 0), 0)
  const movingMin = drives.reduce((s, d) => s + (d.moving_min || 0), 0)
  const topMph = drives.reduce((m, d) => (d.max_mph != null && d.max_mph > m ? d.max_mph : m), -Infinity)
  // Exact per-fix speeds where the phone holds a drive's own embedded per-second series
  // (every phone-tracked drive does). When the whole window is covered, avg/median are the
  // per-sample figures the server used to compute over `fixes` — no approximation, no `~`.
  // A window containing series-less history (server-synced pre-app drives) falls back to
  // the per-drive approximation below, honestly marked approximate.
  const samples = []
  let allHaveSeries = true
  for (const d of drives) {
    if (!d.moving_min) continue // nothing moving to sample (manual drives, zero-length)
    const sp = movingSpeeds(d)
    if (sp.length) samples.push(...sp)
    else allHaveSeries = false
  }
  // moving-time-weighted mean of per-drive average speeds ≈ the server's per-fix mean
  let wSpeed = 0
  let wTime = 0
  // Highway roll-up: highway-time-weighted mean of the per-drive highway avg speeds, and the
  // total highway driving time. Only drives segmented since hwy_* was added carry it (server
  // rows and old sealed drives don't), so this fills in going forward — mirrors how the live
  // dashboard already frames highway speed. Absent → the strip shows a dash, not a zero.
  let hwySpeed = 0
  let hwyTime = 0
  for (const d of drives) {
    if (d.avg_moving_mph != null && d.moving_min) {
      wSpeed += d.avg_moving_mph * d.moving_min
      wTime += d.moving_min
    }
    if (d.hwy_avg_mph != null && d.hwy_min) {
      hwySpeed += d.hwy_avg_mph * d.hwy_min
      hwyTime += d.hwy_min
    }
  }
  const exact = allHaveSeries && samples.length > 0
  return {
    trips: drives.length,
    km: dround(sumKm, 1),
    moving_h: dround(movingMin / 60, 1),
    top_mph: topMph === -Infinity ? null : dround(topMph, 1),
    avg_mph: exact
      ? dround(samples.reduce((s, v) => s + v, 0) / samples.length, 1)
      : wTime > 0 ? dround(wSpeed / wTime, 1) : null, // ≈ per-fix mean (approx)
    median_mph: exact
      ? dround(MEDIAN(samples), 1)
      : dround(MEDIAN(drives.map((d) => d.avg_moving_mph)), 1), // median drive avg (approx)
    hwy_h: hwyTime > 0 ? dround(hwyTime / 60, 1) : null,
    hwy_mph: hwyTime > 0 ? dround(hwySpeed / hwyTime, 1) : null,
    // avg/median are exact per-sample figures when every drive in the window carries its own
    // series; otherwise replica approximations, shown with a `~`.
    _approx_speed: !exact,
  }
}

// ---- B6: client-side CSV export --------------------------------------------------------
//
// Byte-faithful port of mileage.py `report_csv()` — builds the IRS-style mileage-log CSV
// from a report dict (the same one the view holds), so Export works offline (no 404) and
// never depends on a server round-trip. Python's csv.writer uses \r\n line terminators and
// QUOTE_MINIMAL; both are reproduced so online/offline exports are identical.

/** CSV field with QUOTE_MINIMAL semantics (quote only if it holds a comma, quote, CR or LF). */
function csvField(v) {
  const s = v == null ? '' : String(v)
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}
const csvRow = (cells) => cells.map(csvField).join(',') + '\r\n'

// The drive `date` is a local YYYY-MM-DD; format it without new Date(str) (which parses
// as UTC and can shift a day in a negative-offset zone). 'iso' is the untouched default.
function fmtCsvDate(dateStr, fmt) {
  if (!fmt || fmt === 'iso') return dateStr || ''
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr || '')
  if (!m) return dateStr || ''
  const [, y, mo, d] = m
  if (fmt === 'us') return `${mo}/${d}/${y}`
  if (fmt === 'long') {
    const dt = new Date(Number(y), Number(mo) - 1, Number(d))
    return isNaN(dt) ? dateStr : dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  }
  return dateStr || ''
}

// The full set of CSV columns, in their default order. Each has a header + a cell fn
// (ctx carries the date format, the tag/vehicle name maps, and a mutable running-total
// accumulator). `EXPORT_COLUMNS` (below) is the ordered key list the UI renders as a
// reorderable toggle list; `EXPORT_COL_LABELS` names them for that UI.
const CSV_COLS = {
  date: { head: 'Date', cell: (r, c) => fmtCsvDate(r.date, c.dateFmt) },
  time: { head: 'Time', cell: (r) => (r.start_local && r.start_local.includes('T') ? r.start_local.split('T', 2)[1].slice(0, 5) : '') },
  from: { head: 'From', cell: (r) => r.start_label || '' },
  to: { head: 'To', cell: (r) => r.dest_label || '' },
  miles: { head: 'Miles', cell: (r) => r.miles.toFixed(1) },
  runtotal: { head: 'Running total (mi)', cell: (r, c) => { c.run += r.miles || 0; return c.run.toFixed(1) } },
  tag: { head: 'Tag', cell: (r, c) => (r.tag_id ? c.names.get(r.tag_id) || '?' : r.excluded ? 'Excluded' : 'Untagged') },
  vehicle: { head: 'Vehicle', cell: (r, c) => (r.vehicle_id != null ? c.vehicles.get(r.vehicle_id) || '' : '') },
  notes: { head: 'Notes', cell: (r) => r.note || '' },
  rate: { head: 'Rate ($/mi)', cell: (r) => (r.tag_id ? r.rate.toFixed(3) : '') },
  amount: { head: 'Amount ($)', cell: (r) => (r.tag_id ? r.amount.toFixed(2) : '') },
  // How the drive got here: measured by the tracker, or typed in afterwards (manual.js). A log
  // that silently mixes the two is a log that is hard to defend, so the distinction is offered as
  // a real column. Off by default — it is the driver's call whether to disclose it, and most
  // won't need to — but it costs him nothing to have it available when it matters.
  entry: { head: 'Entry', cell: (r) => (r.origin === 'manual' ? 'Manual' : 'GPS') },
}
// Default order + default on-state. The extras (Running total, Vehicle, Entry) default OFF so a
// plain call stays the historic IRS layout.
export const EXPORT_COLUMNS = ['date', 'time', 'from', 'to', 'miles', 'runtotal', 'tag', 'vehicle', 'notes', 'entry', 'rate', 'amount']
export const EXPORT_COL_LABELS = {
  date: 'Date', time: 'Time', from: 'From', to: 'To', miles: 'Miles',
  runtotal: 'Running total', tag: 'Tag', vehicle: 'Vehicle', notes: 'Notes',
  entry: 'Entry (GPS/manual)', rate: 'Rate/mi', amount: 'Amount',
}
export const EXPORT_COL_DEFAULTS = { date: true, time: true, from: true, to: true, miles: true, runtotal: false, tag: true, vehicle: false, notes: true, entry: false, rate: true, amount: true }

/**
 * IRS-style mileage-log CSV string for a report dict (classified rows + totals block).
 *
 * `opts` (all optional, defaulting to the historic full output so a plain call is
 * byte-identical to mileage.py `report_csv()`):
 *   - dateFmt: 'iso' | 'us' | 'long' — the Date column's format.
 *   - columns: a per-key on/off map over EXPORT_COLUMNS (missing keys fall back to
 *     EXPORT_COL_DEFAULTS). The legacy { time, notes, rate } shape still works.
 *   - order: an array of column keys giving the output order (defaults to EXPORT_COLUMNS).
 *   - vehicles: id→name map, for the Vehicle column.
 *   - includeUntagged: when true, unclassified drives are written too (Tag = "Untagged",
 *     blank Rate/Amount) and roll into an "Untagged total" footer line + the grand miles.
 *     Default false keeps the classified-only IRS export byte-identical to the old output.
 *   - includeExcluded: when true, deliberately-excluded drives are written too (Tag =
 *     "Excluded") with their own footer line. They stay OUT of the grand total — the point
 *     of excluding a drive is that it isn't part of the claim; this only lets you show the
 *     work of having reviewed it.
 */

/**
 * A ledger row is in exactly one of three classes. An excluded drive also carries no
 * `tag_id`, so "has no tag" does NOT mean untagged — check `excluded` first, or an export
 * that includes untagged drives silently sweeps up the ones you threw out.
 */
export function rowClass(r) {
  if (r.excluded) return 'excluded'
  return r.tag_id ? 'tagged' : 'untagged'
}
/** The rows an export actually contains, given its include flags. The single gate the CSV
 *  builder AND the preview both run through, so the file can never disagree with the
 *  picture of the file. */
export function exportRows(rep, opts = {}) {
  return (rep.rows || []).filter((r) => {
    const c = rowClass(r)
    if (c === 'tagged') return true
    if (c === 'untagged') return !!opts.includeUntagged
    return !!opts.includeExcluded
  })
}

// The enabled columns, in the requested order (defaults to EXPORT_COLUMNS), dropping any
// unknown or toggled-off key. Shared by the CSV builder and the preview.
export function mileageColumns(opts = {}) {
  const on = { ...EXPORT_COL_DEFAULTS, ...(opts.columns || {}) }
  return (opts.order && opts.order.length ? opts.order : EXPORT_COLUMNS)
    .filter((k) => CSV_COLS[k] && on[k])
}
function csvCtx(rep, opts) {
  return {
    dateFmt: opts.dateFmt || 'iso',
    names: new Map((rep.tags || []).map((t) => [t.id, t.name])),
    vehicles: opts.vehicles instanceof Map ? opts.vehicles
      : new Map(Object.entries(opts.vehicles || {}).map(([k, v]) => [Number(k), v])),
    run: 0,
  }
}

/**
 * A small preview of the rows the export will contain: { headers, keys, rows, total }.
 * `rows` is capped at `limit` (array-of-string-arrays); `total` is the full count; `keys`
 * is the column key behind each header, so a UI can let you edit the file by editing the
 * preview. Same column engine as buildMileageCsv, so the preview never disagrees with it.
 */
export function mileageCsvPreview(rep, opts = {}, limit = 5) {
  const ctx = csvCtx(rep, opts)
  const order = mileageColumns(opts)
  const keep = exportRows(rep, opts)
  return {
    headers: order.map((k) => CSV_COLS[k].head),
    keys: order,
    rows: keep.slice(0, limit).map((r) => order.map((k) => CSV_COLS[k].cell(r, ctx))),
    total: keep.length,
  }
}

export function buildMileageCsv(rep, opts = {}) {
  const ctx = csvCtx(rep, opts)
  const order = mileageColumns(opts)
  // footer cells: the label rides the first present text column (To → From → Date → first),
  // the miles/amount totals ride their own columns; every other column stays blank.
  const labelCol = ['to', 'from', 'date'].find((k) => order.includes(k)) || order[0]
  const footRow = (label, miles, amount) =>
    csvRow(order.map((k) => (k === labelCol ? label : k === 'miles' ? miles : k === 'amount' ? amount : '')))

  let out = csvRow(order.map((k) => CSV_COLS[k].head))
  for (const r of exportRows(rep, opts)) out += csvRow(order.map((k) => CSV_COLS[k].cell(r, ctx)))
  out += csvRow([])
  for (const b of rep.totals || []) {
    // the untagged pseudo-bucket (tag_id null) carries miles but no dollar amount
    out += footRow(`${b.label} total`, b.miles.toFixed(1), b.tag_id == null ? '' : b.amount.toFixed(2))
  }
  const g = rep.grand
  out += footRow('GRAND TOTAL', g.miles.toFixed(1), g.amount.toFixed(2))
  out += footRow('Deductible/reimbursable', g.deductible_miles.toFixed(1), g.deductible_amount.toFixed(2))
  return out
}

/** The Drives totals strip — reads the replica and rolls up the period. The one producer:
 *  the old server `/api/totals` revalidate is deleted (LOCAL_FIRST.md). */
export async function totalsLocal(days = null, offset = 0) {
  const drives = await idb.getAll('detail_trips')
  return computeTotals(drives, days, offset)
}

// The ledger's period presets. They live here rather than in Mileage.svelte because the
// Export pop-up carries the screen's period in and can change it — two copies of "this
// quarter" would eventually disagree about which quarter, and the file would silently be
// for a different window than the screen you exported it from.
//
// Computed in the browser's LOCAL time so "This month" lines up with a drive's `date` (a
// local YYYY-MM-DD). (toISOString is UTC — in the evening in a negative-offset zone it
// would name tomorrow.)
export const MILEAGE_RANGES = [
  { value: 'month', label: 'This month' },
  { value: 'quarter', label: 'This quarter' },
  { value: 'year', label: 'This year' },
  { value: 'all', label: 'All / custom' },
]
const isoDay = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
export function rangeFor(preset, now = new Date()) {
  const y = now.getFullYear()
  if (preset === 'month') return [isoDay(new Date(y, now.getMonth(), 1)), isoDay(now)]
  if (preset === 'quarter') {
    const q = Math.floor(now.getMonth() / 3) * 3
    return [isoDay(new Date(y, q, 1)), isoDay(now)]
  }
  if (preset === 'year') return [isoDay(new Date(y, 0, 1)), isoDay(now)]
  return [null, null]
}

/** The mileage ledger, computed entirely on the device — the "get paid" core, which used to
 *  need a server for its From/To columns. Reads the replica; touches no network. */
export async function mileageReportLocal(frm = null, to = null, tagId = null) {
  const [drives, purposes, tags, places, placeMeta, geoCache, tripVehicles] = await Promise.all([
    idb.getAll('detail_trips'),
    idb.getAll('trip_purpose'),
    idb.getAll('mileage_tags'),
    idb.getAll('places'),
    idb.getAll('place_meta'),
    idb.getAll('geo_cache'),
    idb.getAll('trip_vehicle'),
  ])
  return computeMileageReport({ drives, purposes, tags, places, placeMeta, geoCache, tripVehicles }, frm, to, tagId)
}

/**
 * Assemble a report-shaped object (rows + tags + per-tag totals + grand) from an
 * arbitrary subset of ledger rows, so buildMileageCsv renders a subset export exactly
 * like a full server report (correct per-tag + grand footer).
 *
 * `opts.includeUntagged` folds the subset's unclassified drives into their own miles-only
 * "Untagged" total line and the grand miles, matching buildMileageCsv's untagged mode.
 */
export function reportFromRows(subset, tags, opts = {}) {
  const withUntagged = !!opts.includeUntagged
  const withExcluded = !!opts.includeExcluded
  const byId = new Map(tags.map((t) => [t.id, t]))
  const byTag = new Map()
  let gMiles = 0, gAmt = 0, dMiles = 0, dAmt = 0, trips = 0
  let unMiles = 0, unTrips = 0
  let exMiles = 0, exTrips = 0
  for (const r of subset) {
    // An excluded drive has no tag_id either, so it must be caught BEFORE the untagged
    // branch — otherwise "include untagged" quietly exports the drives you threw out.
    if (r.excluded) {
      if (withExcluded) { exMiles += r.miles; exTrips++ } // deliberately out of the grand total
      continue
    }
    if (!r.tag_id) {
      if (withUntagged) { unMiles += r.miles; unTrips++; gMiles += r.miles; trips++ }
      continue
    }
    trips++
    gMiles += r.miles
    gAmt += r.amount || 0
    const tag = byId.get(r.tag_id)
    const ded = !!tag?.deductible
    if (ded) { dMiles += r.miles; dAmt += r.amount || 0 }
    const cur = byTag.get(r.tag_id) ||
      { tag_id: r.tag_id, label: tag?.name || '?', color: tag?.color, deductible: ded, miles: 0, amount: 0, trips: 0 }
    cur.miles += r.miles
    cur.amount += r.amount || 0
    cur.trips++
    byTag.set(r.tag_id, cur)
  }
  const totals = [...byTag.values()]
  if (withUntagged && unTrips)
    totals.push({ tag_id: null, label: 'Untagged', color: '#8b98a8', deductible: false, miles: unMiles, amount: 0, trips: unTrips })
  if (withExcluded && exTrips)
    totals.push({ tag_id: null, label: 'Excluded', color: '#8b98a8', deductible: false, miles: exMiles, amount: 0, trips: exTrips })
  return {
    rows: subset,
    tags,
    totals,
    grand: { miles: gMiles, amount: gAmt, deductible_miles: dMiles, deductible_amount: dAmt, trips },
  }
}
