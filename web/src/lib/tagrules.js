// Auto-tagging rules engine (a first-class selling point). A rule maps day/time/vehicle
// conditions to a mileage tag; the engine applies the first matching rule's tag to any
// UNCLASSIFIED drive, automatically, on the device. Manual edits always win (a rule never
// touches a drive a person tagged or excluded — see mileage.py's source guard).
//
// This file has two halves:
//   1. A PURE evaluator (parseConditions / driveFields / driveMatches / firstRuleFor /
//      planAssignments) — no I/O, golden-testable like segment.js (tests/tagrules.test.mjs).
//   2. The store CRUD + the apply flow (loadRules/createRule/updateRule/deleteRule/
//      evaluateAndApply) — offline-first, mirroring markers.js.
//
// Conditions shape (JSON): { days:[0-6], start_min, end_min, vehicle_id?, place? }
//   - days: allowed weekdays, 0=Sunday … 6=Saturday (JS getDay convention). Empty = any day.
//   - start_min/end_min: minute-of-day window [start,end] in LOCAL wall-clock. start>end is an
//     overnight window (e.g. 22:00–06:00). Either null = no time constraint.
//   - vehicle_id: match only this vehicle (Phase 4). The field ships now; until vehicles exist
//     a drive has no vehicle_id, so a rule that sets one simply matches nothing yet.
//   - place: { lat, lon, role } — match drives that touch this coordinate (within SNAP_KM).
//     role: 'start' (origin only), 'end' (destination only), or 'either' (default). Matching is
//     by coordinate, so it works with no server and no `places` row — a rule set on an unnamed
//     derived place just stores its centroid. `label`/`place_id` ride along for display only.
import * as idb from './idb.js'
import { uuid } from './idb.js'
import { api } from './api.js'
import { writeOrQueue, applyOptimistic } from './sync.js'
import { bumpDrives } from './stores.js'
import { pathEnds } from './localmileage.js'
import { haversineKm } from './segment.js'
import { SNAP_KM } from './labels.js'

// ---- pure evaluator -------------------------------------------------------

/** Normalize a rule's `conditions` (a JSON string on disk, or an object in the editor)
 *  into a plain shape with typed fields and no-constraint sentinels (null / []). */
export function parseConditions(conditions) {
  let o = conditions
  if (typeof o === 'string') {
    try { o = JSON.parse(o) } catch (e) { o = {} }
  }
  o = o || {}
  const days = Array.isArray(o.days)
    ? o.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : []
  const toMin = (v) => (v == null || v === '' ? null : Number(v))
  const vid = o.vehicle_id
  return {
    days,
    start_min: toMin(o.start_min),
    end_min: toMin(o.end_min),
    vehicle_id: vid == null || vid === '' ? null : vid,
    place: parsePlace(o.place),
  }
}

/** Normalize a place condition into { lat, lon, role, label, place_id } or null. Only lat/lon/
 *  role drive matching; label/place_id are display-only passthrough (kept null when absent so
 *  the shape is stable). */
export function parsePlace(p) {
  if (!p || typeof p !== 'object') return null
  const lat = Number(p.lat)
  const lon = Number(p.lon)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  const role = p.role === 'start' || p.role === 'end' ? p.role : 'either'
  return { lat, lon, role, label: p.label ?? null, place_id: p.place_id ?? null }
}

/** A drive's two endpoints ([lat,lon] each) sliced from its `path`, or null. Cheap — reuses
 *  pathEnds, which reads only the first & last point without parsing the thousands between. */
export function driveEndpoints(drive) {
  const ends = pathEnds(drive?.path)
  if (!ends.length) return null
  return { start: ends[0] ?? null, end: ends[ends.length - 1] ?? null }
}

/** Does a drive's endpoint(s) satisfy a place condition? role picks which end(s) count; a point
 *  matches when it's within SNAP_KM of the place (the same snap radius labels.js names an
 *  endpoint by). */
function endpointMatchesPlace(endpoints, place) {
  if (!place || !endpoints) return false
  const within = (pt) =>
    !!pt && pt.length >= 2 && haversineKm(pt[0], pt[1], place.lat, place.lon) <= SNAP_KM
  if (place.role === 'start') return within(endpoints.start)
  if (place.role === 'end') return within(endpoints.end)
  return within(endpoints.start) || within(endpoints.end)
}

/** Weekday (0=Sun..6=Sat) and minute-of-day from a drive's LOCAL wall-clock `start_local`
 *  ("YYYY-MM-DDTHH:MM…"). Parsed straight off the string so it's timezone-free and
 *  deterministic (no `new Date(str)` TZ interpretation) — safe for golden tests. */
export function driveFields(startLocal) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(startLocal || '')
  if (!m) return null
  const y = +m[1], mo = +m[2], d = +m[3], hh = +m[4], mm = +m[5]
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay() // TZ-free weekday
  return { dow, minute: hh * 60 + mm }
}

function inWindow(minute, start, end) {
  if (start == null || end == null) return true
  if (start <= end) return minute >= start && minute <= end
  return minute >= start || minute <= end // overnight wraparound
}

/** Does a drive (its `driveFields` + vehicle + endpoints) satisfy a parsed condition set?
 *  `endpoints` (from driveEndpoints) is only consulted when the rule carries a place condition,
 *  so a place-free rule matches exactly as before whether or not endpoints are supplied. */
export function driveMatches(fields, cond, driveVehicleId = null, endpoints = null) {
  if (!fields) return false
  if (cond.days.length && !cond.days.includes(fields.dow)) return false
  if (!inWindow(fields.minute, cond.start_min, cond.end_min)) return false
  if (cond.vehicle_id != null && driveVehicleId !== cond.vehicle_id) return false
  if (cond.place && !endpointMatchesPlace(endpoints, cond.place)) return false
  return true
}

/** Whether a raw rule (unparsed) matches a raw drive row — for the settings-page preview. */
export function ruleMatchesDrive(rule, drive) {
  if (!rule || !rule.tag_id) return false
  return driveMatches(driveFields(drive.start_local), parseConditions(rule.conditions),
    drive.vehicle_id ?? null, driveEndpoints(drive))
}

// Enabled rules, conditions pre-parsed, ordered so the first match wins: ascending sort,
// ties broken by id so the order is a function of the data alone.
function normRules(rules) {
  return (rules || [])
    .filter((r) => r && r.enabled && r.tag_id != null)
    .map((r) => ({ ...r, _cond: parseConditions(r.conditions) }))
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || String(a.id).localeCompare(String(b.id)))
}

/** The first (by sort) enabled rule that matches this drive, or null. */
export function firstRuleFor(fields, normalizedRules, driveVehicleId = null, endpoints = null) {
  for (const r of normalizedRules) {
    if (driveMatches(fields, r._cond, driveVehicleId, endpoints)) return r
  }
  return null
}

/**
 * Plan the auto-tag assignments for a set of drives: for each UNCLASSIFIED drive (no tag,
 * not excluded), the first matching rule's tag. Pure — takes the replica arrays, returns
 * `[{ start_ts, tag_id, rule_id }]`. A classified drive (manual or already auto-tagged)
 * is skipped, so rules never fight each other or a person.
 */
export function planAssignments(drives, purposes, rules) {
  const norm = normRules(rules)
  if (!norm.length) return []
  // Only slice endpoints when a rule actually needs them — a day/time/vehicle-only rule set
  // (the common case) runs the exact same path it always did.
  const needEndpoints = norm.some((r) => r._cond.place)
  const byTs = new Map()
  for (const p of purposes || []) byTs.set(p.start_ts, p)
  const out = []
  for (const d of drives || []) {
    const tp = byTs.get(d.start_ts)
    if (tp && (tp.tag_id != null || tp.excluded)) continue // already classified
    const endpoints = needEndpoints ? driveEndpoints(d) : null
    const rule = firstRuleFor(driveFields(d.start_local), norm, d.vehicle_id ?? null, endpoints)
    if (rule) out.push({ start_ts: d.start_ts, tag_id: rule.tag_id, rule_id: rule.id })
  }
  return out
}

// ---- store CRUD (offline-first, mirrors markers.js) -----------------------

const nowS = () => Math.floor(Date.now() / 1000)

// Conditions live as a JSON string in the replica row (matching the server column), so a
// down-synced row and a locally-written one have the same type. parseConditions reads both.
function condJson(c) {
  if (c == null) return null
  return typeof c === 'string' ? c : JSON.stringify(c)
}

/** Every rule, ordered for display (by sort). */
export async function loadRules() {
  const rows = await idb.getAll('tag_rules')
  return rows.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || String(a.id).localeCompare(String(b.id)))
}

export async function createRule({ name, tag_id, conditions, enabled = true, sort } = {}) {
  const rows = await idb.getAll('tag_rules')
  const nextSort = sort != null ? sort : rows.reduce((m, r) => Math.max(m, r.sort ?? 0), -1) + 1
  const now = nowS()
  const row = {
    id: uuid(),
    name: (name || '').trim() || 'New rule',
    enabled: enabled ? 1 : 0,
    sort: nextSort,
    conditions: condJson(conditions),
    tag_id: tag_id ?? null,
    created_ts: now,
    updated_ts: now,
  }
  await idb.put('tag_rules', row)
  await writeOrQueue(() => api.createTagRule(row), 'tagRuleCreate', { body: row })
  return row
}

export async function updateRule(id, patch) {
  const cur = await idb.get('tag_rules', id)
  if (!cur) return null
  const next = { ...cur, ...patch }
  if ('conditions' in patch) next.conditions = condJson(patch.conditions)
  if ('enabled' in patch) next.enabled = patch.enabled ? 1 : 0
  if ('tag_id' in patch) next.tag_id = patch.tag_id ?? null
  next.updated_ts = nowS()
  await idb.put('tag_rules', next)
  await writeOrQueue(() => api.updateTagRule(id, next), 'tagRuleUpdate', { body: next })
  return next
}

export async function deleteRule(id) {
  await idb.del('tag_rules', id)
  await writeOrQueue(() => api.deleteTagRule(id), 'tagRuleDelete', { id })
}

/** Persist a new manual order (bulk sort rewrite from the settings list's reorder). */
export async function reorderRules(idsInOrder) {
  for (let i = 0; i < idsInOrder.length; i++) {
    const cur = await idb.get('tag_rules', idsInOrder[i])
    if (cur && (cur.sort ?? 0) !== i) await updateRule(idsInOrder[i], { sort: i })
  }
}

// ---- evaluation + apply ---------------------------------------------------

let applying = false

/**
 * Evaluate the enabled rules over the replica and apply each winning tag through the normal
 * purpose path with `source='rule:<id>'` (so the server refuses to clobber a manual choice
 * and the "auto" provenance rides along). Called after every rebuild/down-sync tick.
 * Returns the number of drives auto-tagged. A re-entrancy guard keeps overlapping ticks
 * from double-applying.
 */
export async function evaluateAndApply() {
  if (applying) return 0
  const rules = await idb.getAll('tag_rules')
  if (!rules.some((r) => r.enabled && r.tag_id != null)) return 0
  const [drives, purposes] = await Promise.all([
    idb.getAll('detail_trips'),
    idb.getAll('trip_purpose'),
  ])
  const plan = planAssignments(drives, purposes, rules)
  if (!plan.length) return 0
  applying = true
  try {
    // One purpose write per (rule, tag) group — a batch of start_ts keys, not N writes.
    const groups = new Map()
    for (const a of plan) {
      const key = a.rule_id + '|' + a.tag_id
      if (!groups.has(key)) groups.set(key, { tag_id: a.tag_id, rule_id: a.rule_id, tss: [] })
      groups.get(key).tss.push(a.start_ts)
    }
    for (const g of groups.values()) {
      const payload = {
        ids: [], startTss: g.tss, tagId: g.tag_id, note: '',
        source: 'rule:' + g.rule_id, editedTs: Date.now(),
      }
      // Update the replica immediately (online or offline), then push to the server/outbox.
      await applyOptimistic('purpose', payload)
      await writeOrQueue(
        () => api.setPurpose(payload.ids, payload.tagId, '', payload.startTss, payload.editedTs, payload.source),
        'purpose', payload)
    }
    // Refresh open lists so the newly auto-tagged drives show their tag right away.
    bumpDrives()
    return plan.length
  } finally {
    applying = false
  }
}
