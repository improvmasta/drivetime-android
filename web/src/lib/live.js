// Active-drive ("drive in progress") state for the live stats bar.
//
// The drive belongs to the *logger*, not to this bar. The logger has been running since the
// drive started; the bar only exists from whenever the app was opened, and not at all while
// the phone is locked — which is the entire drive. So `LiveState` (via
// DrivetimeNative.liveState()) is the single source of truth: tier, speed, position, the
// drive's start, its running distance, and its marker count all come over the bridge, and the
// bar reads them. It used to rescan the whole fixes store and re-sum haversine every tick;
// the service already sees every fix, so it keeps the total instead (MARKERS.md §6).
//
// The same numbers drive the notification, which is where you actually see them mid-drive.
// The two must never disagree, and now they can't — there is only one of them.
//
// No bridge (a plain browser) → no active drive, ever.

import { writable } from 'svelte/store'
import * as idb from './idb.js'
import { drainNativeFixes, drainNativeMarkers, syncNow } from './sync.js'
import { rebuildLocal } from './localseg.js'
// Static import is safe here and nowhere else in lib/: nothing under lib/ imports live.js (only
// App.svelte, ActiveDriveBar, Drives and Mileage do), so live.js → stores.js → sync.js is a chain,
// not a cycle. sync.js has to reach bumpDrives by dynamic import for exactly that reason.
import { bumpDrives } from './stores.js'
import { createMarker, markersSince } from './markers.js'
import { accumulate, median, robustMaxMph, localParts, KM_TO_MI, pyround } from './segment.js'
import { makeLabeler } from './labels.js'

// null = no drive in progress. Otherwise the shape set in tick() below: live speed/miles/
// elapsed + a marker list, and (recomputed only while the dashboard is open) avg/max +
// highway avg/median speed + live OBD.
export const activeDrive = writable(null)

// "Highway" has no road-class data on-device, so classify by instantaneous speed. Tunable.
const HWY_MPH = 60
const STOP_MPH = 3
// A fixless stretch longer than this inside a drive is a logging outage (app update, OEM
// kill), never a real stop — the driving tiers sample at most every 20s. Recorded as a
// "bridge" so the segmenter keeps the drive whole instead of splitting it (see segment.js).
const BRIDGE_MIN_S = 120

const bridge = () => (typeof window !== 'undefined' ? window.DrivetimeNative : null)

function readLive() {
  const b = bridge()
  if (!b || typeof b.liveState !== 'function') return null
  try {
    return JSON.parse(b.liveState())
  } catch (e) {
    return null
  }
}

// Great-circle distance (km) between two {lat,lon} fixes.
function haversineKm(a, b) {
  const R = 6371
  const toRad = (d) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLon = toRad(b.lon - a.lon)
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)))
}

// Epoch-seconds start of the drive being shown, plus the fallback mark for a shell too old to
// report one (then the drive can only date from when we first saw it).
let startedTs = null
let seenTs = null
let lastDrain = 0
// The dashboard's heavier stats (avg/max/highway) are recomputed only while it's open, and
// throttled — the per-second smoothness comes from the component's own clock, not from
// rescanning the fix buffer every tick.
let dashboardOpen = false
let lastStats = 0
let lastSpeedStats = null
let lastMarkCount = -1 // marks in the last stats recompute — a new mark re-cuts the rail now
let bridgeScanTs = null // newest fix ts scanned for outage gaps in the current drive
let startPlace = null // resolved label for the current drive's start (expanded HUD header)
let lastPlaceTry = 0

/** The drive's start per the native logger, or our own first sighting if it can't say. */
function driveStart(live, nowS) {
  const native = Number(live.drive_started_at) || 0
  if (native > 0) return native
  if (seenTs == null) seenTs = nowS
  return seenTs
}

// True while finishDrive() below is landing a just-ended drive, so a tick that fires mid-flight
// doesn't yank the in-progress row out from under it.
let finishing = false

/**
 * The drive just ended. Hand the live row off to the real one, in this order — the order IS the
 * feature:
 *
 *   drain the logger's last fixes → segment them into the replica → tell the lists → drop the pill
 *
 * Get it wrong and you get the bug this fixes: `activeDrive` used to be cleared the instant the
 * logger said "not driving", which dropped the synthesized in-progress row from the list — while
 * the real segmented row was written to the replica with *nothing telling the open list to read
 * it*. So the drive you had just finished disappeared, and only came back if some later, unrelated
 * thing happened to invalidate the list. Bumping BEFORE clearing means the real row is already on
 * screen when the pill drops; Drives' `feed` pills whichever real row IS the live drive, so the
 * handoff renders as the pill simply going away, with no gap and no duplicate.
 *
 * All of this is local (bridge + IndexedDB) and takes tens of ms. The server round-trip is fired
 * afterwards and never awaited — a drive must land in the list at exactly the same speed whether
 * or not a server is configured, reachable, or slow (STANDALONE.md).
 */
async function finishDrive() {
  try {
    await drainNativeFixes()
    await drainNativeMarkers()
    await rebuildLocal()
  } catch (e) {
    console.warn('[live] drive-end rebuild failed', e)
  }
  try {
    bumpDrives() // the finished drive is in the replica → the open list reads it in…
  } finally {
    // …and only now does the in-progress pill go. Unless a NEW drive began while we were
    // segmenting the old one (a fuel stop the detector called a park), in which case the tick
    // that started it owns `activeDrive` and we must not clear it.
    const now = readLive()
    if (!now || !now.driving) activeDrive.set(null)
  }
  syncNow() // background: push the drive to the server, if there is one. Never awaited.
}

async function tick() {
  const live = readLive()
  if (!live || !live.driving) {
    // The driving→parked edge: `startedTs` is the drive we were showing.
    const ended = startedTs != null
    startedTs = null
    seenTs = null
    if (ended && !finishing) {
      finishing = true
      finishDrive().finally(() => { finishing = false })
    } else if (!finishing) {
      activeDrive.set(null)
    }
    return
  }
  const nowS = Date.now() / 1000
  const start = driveStart(live, nowS)
  // A drive we haven't seen before — the app was opened mid-drive, or one drive ended and the
  // next began between ticks. Pull the logger's buffered fixes right now instead of waiting
  // out the drain interval, or the bar reads 0.0 mi for a drive that's already an hour old.
  const isNewDrive = start !== startedTs
  startedTs = start
  if (isNewDrive) bridgeScanTs = null // rescan gaps for the new drive
  if (isNewDrive) { startPlace = null; lastPlaceTry = 0 } // re-resolve the start place

  // Drain fast (~1s) while the dashboard is open so the marker list and miles keep up; the
  // slow 8s cadence is plenty for the collapsed bar. A brand-new drive always drains now.
  const drainMs = dashboardOpen ? 1000 : 8000
  if (isNewDrive || Date.now() - lastDrain > drainMs) {
    lastDrain = Date.now()
    try { await drainNativeFixes() } catch (e) {}
    // Adopt anything marked from the notification / Android Auto while we weren't looking.
    try { await drainNativeMarkers() } catch (e) {}
    // Catch a logging outage inside this drive (e.g. the app was updated mid-drive) and record
    // it so the segmenter doesn't split the drive in two at the gap.
    try { await detectBridges(startedTs) } catch (e) {}
  }

  const distKm = await driveDistanceKm(live, startedTs)
  // Markers are resolved to a drive by time, not by a stored drive key (MARKERS.md §1) —
  // the drive in progress is everything stamped since it began. Counted from the replica,
  // not from LiveState: the replica is the set the Legs tab will read, and in a plain
  // browser there is no LiveState at all.
  const marks = await driveMarkers(startedTs)
  const lastMark = marks.length ? marks[marks.length - 1].ts : null
  const miles = distKm * KM_TO_MI

  // Heavy per-drive speed stats: only while the dashboard is open, throttled to ~5s (or on a
  // new drive). Cached between recomputes so the 1s tick stays cheap.
  //
  // A CHANGED MARK COUNT recomputes immediately, off-throttle. The marks the rail draws come out
  // of here (`legs`), so on the throttle alone a tap on Mark left the rail showing the previous
  // set of stretches for up to five seconds — with the count in the card's own bar already
  // incremented beside it. The recompute is one pass over the drive's buffered fixes and a mark
  // is a deliberate, occasional tap; it is not a cadence.
  const marksChanged = marks.length !== lastMarkCount
  if (dashboardOpen &&
      (isNewDrive || marksChanged || lastSpeedStats == null || Date.now() - lastStats > 5000)) {
    lastStats = Date.now()
    lastMarkCount = marks.length
    lastSpeedStats = await driveSpeedStats(startedTs, nowS, marks)
  } else if (!dashboardOpen) {
    lastSpeedStats = null
    lastMarkCount = -1
  }
  const stats = lastSpeedStats

  // The drive's start place — nearest known place, else the reverse-geocode cache's name /
  // short address at the first fix (labels.js, no geocode). Shown only in the expanded HUD
  // header, so resolve just while the dashboard is open; retried every ~5s until it names,
  // since a settled start's label never changes once known.
  if (dashboardOpen) {
    if (startPlace == null && Date.now() - lastPlaceTry > 5000) {
      lastPlaceTry = Date.now()
      startPlace = await resolveStartPlace(startedTs)
    }
  } else {
    startPlace = null
  }

  activeDrive.set({
    driving: true,
    // The drive's signal light. `driving` = a drive is in progress (it survives a red light and
    // a gas pump); `moving` = the wheels are actually turning; `stoppedSince` = when the current
    // stop began (epoch s, null while moving), so the HUD counts the stop up live.
    moving: live.moving !== false,
    stoppedSince: Number(live.stopped_since) || null,
    reason: live.reason || null,
    startPlace,
    startedTs,
    speedMph: live.speed_mph ?? null,
    elapsedS: Math.max(0, nowS - startedTs),
    distanceKm: distKm,
    miles: Math.round(miles * 10) / 10,
    markers: marks.length,
    lastMarkerTs: lastMark,
    sinceMarkerS: lastMark == null ? null : Math.max(0, nowS - lastMark),
    markerList: marks.map((m, i) => ({
      id: m.id,
      ts: m.ts,
      label: m.label || null,
      n: i + 1,
      sinceS: Math.max(0, nowS - m.ts),
    })),
    avgMph: stats ? stats.avgMph : null,
    maxMph: stats ? stats.maxMph : null,
    hwyAvgMph: stats ? stats.hwyAvgMph : null,
    hwyMedianMph: stats ? stats.hwyMedianMph : null,
    hwySharePct: stats ? stats.hwySharePct : null,
    // Moving vs stopped: the pair the HUD's well reads. Measured, not inferred from `elapsed −
    // moving` — a logging outage inside the drive is neither, and subtracting would silently
    // book it as time spent sitting at a light.
    movingS: stats ? stats.movingS : null,
    stoppedS: stats ? stats.stoppedS : null,
    legs: stats ? stats.legs : [],
    obd: live.obd_connected
      ? { connected: true, rpm: live.rpm ?? null, throttle: live.throttle ?? null }
      : null,
  })
}

/**
 * Avg / max / highway speed stats + moving-vs-stopped time + the mark rail's legs, over the
 * current drive's buffered fixes. Reuses the same `accumulate()` the segmenter and Legs tab
 * use, so these match the drive's eventual detail-page numbers exactly. "Highway" is a plain
 * speed threshold (no road-class on device).
 *
 * One fix read serves all of it. That matters: this runs on a 5s throttle while the dashboard
 * is open, and the buffer it walks is the drive so far — reading it once per recompute and
 * deriving everything is the difference between a cheap panel and a hot one.
 */
async function driveSpeedStats(startTs, nowS, marks = []) {
  const empty = {
    avgMph: null, maxMph: null, hwyAvgMph: null, hwyMedianMph: null, hwySharePct: null,
    movingS: null, stoppedS: null, legs: [],
  }
  try {
    const fixes = (await idb.getAllRange('fixes', startTs - 2, nowS + 2))
      .filter((f) => f.lat != null && f.lon != null)
      .sort((a, b) => a.ts - b.ts)
    if (fixes.length < 2) return empty
    const { movingSpeedTime, movingTime, steps, movingS, stoppedS } = accumulate(fixes)
    const avgMph = movingTime ? pyround(movingSpeedTime / movingTime, 1) : 0
    const maxMph = pyround(robustMaxMph(steps), 1)
    let moveTime = 0
    let hwyTime = 0
    let hwySpeedTime = 0
    const hwySpeeds = []
    for (const [mph, dt] of steps) {
      if (mph > STOP_MPH) moveTime += dt
      if (mph >= HWY_MPH) {
        hwyTime += dt
        hwySpeedTime += mph * dt
        hwySpeeds.push(mph)
      }
    }
    return {
      avgMph,
      maxMph,
      hwyAvgMph: hwyTime ? pyround(hwySpeedTime / hwyTime, 1) : null,
      hwyMedianMph: hwySpeeds.length ? pyround(median(hwySpeeds), 1) : null,
      hwySharePct: moveTime ? Math.round((100 * hwyTime) / moveTime) : 0,
      movingS: pyround(movingS, 0),
      stoppedS: pyround(stoppedS, 0),
      legs: driveLegs(fixes, startTs, nowS, marks),
    }
  } catch (e) {
    return empty
  }
}

/**
 * The drive-in-progress as a rail of stretches: start → mark → mark → *here*.
 *
 * Not `legs.js`, deliberately, and the reason is that the two are answering different
 * questions. `computeLegs` is for a *finished* drive: it absorbs marks into natural boundaries,
 * threads layovers a merge left behind, and rescales the legs so they sum to the drive's stored
 * `distance_km` — none of which exists yet for a drive that has no end, no layovers and no
 * stored distance. What it and this share is the measurement itself, `accumulate()`, which is
 * the part that must never be reimplemented (MARKERS.md §3): the miles between two marks come
 * out the same here as they will on the Legs tab once the drive settles.
 *
 * The last leg is `live: true` — it runs to *now* and has no closing mark yet, so the component
 * counts its clock up itself rather than waiting on this 5s recompute.
 */
function driveLegs(fixes, startTs, nowS, marks) {
  const points = [
    { kind: 'start', ts: startTs },
    ...marks.map((m, i) => ({ kind: 'mark', ts: m.ts, label: m.label || null, n: i + 1 })),
    { kind: 'now', ts: nowS },
  ]
  const out = []
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]
    const to = points[i]
    if (to.ts - from.ts <= 0) continue
    const seg = fixes.filter((f) => f.ts >= from.ts && f.ts <= to.ts)
    const a = seg.length >= 2 ? accumulate(seg) : null
    out.push({
      from,
      to,
      live: to.kind === 'now',
      durS: Math.max(0, to.ts - from.ts),
      miles: a ? pyround(a.dist * KM_TO_MI, 1) : 0,
      avgMph: a && a.movingTime ? pyround(a.movingSpeedTime / a.movingTime, 0) : 0,
    })
  }
  return out
}

/**
 * The drive's start place, named on-device with no geocode: the nearest known place, else the
 * reverse-geocode cache's business name / short address at the drive's first fix (labels.js —
 * the same read path the Drives list uses for `start_label`). null until a fix is buffered, or
 * when nothing local names the spot yet.
 */
async function resolveStartPlace(startTs) {
  try {
    const fixes = (await idb.getAllRange('fixes', startTs - 2, startTs + 900))
      .filter((f) => f.lat != null && f.lon != null)
      .sort((a, b) => a.ts - b.ts)
    const first = fixes[0]
    if (!first) return null
    const [places, placeMeta, geoCache] = await Promise.all([
      idb.getAll('places'),
      idb.getAll('place_meta'),
      idb.getAll('geo_cache'),
    ])
    return makeLabeler({ places, placeMeta, geoCache }).endpointLabel(first.lat, first.lon)
  } catch (e) {
    return null
  }
}

/**
 * The drive's distance so far. The logger keeps a running sum as each fix arrives — correct
 * even while the WebView was dead, and the same number the notification shows.
 *
 * The fallback re-sums the buffered fixes, which is what this file used to do every tick. It
 * survives for a shell too old to report `drive_meters`: the web bundle ships ahead of the
 * APK, so for one release cycle the phone runs a new SPA against an old logger.
 */
async function driveDistanceKm(live, startTs) {
  const m = Number(live.drive_meters)
  if (Number.isFinite(m) && m >= 0) return m / 1000
  let distKm = 0
  try {
    // Keyed by `ts`, so the drive's own fixes are a key range. This ran every tick over the
    // WHOLE buffer — a year of GPS deserialized to re-sum the last twenty minutes of it.
    const fixes = (await idb.getAllFrom('fixes', startTs - 2))
      .filter((f) => f.lat != null && f.lon != null)
      .sort((a, b) => a.ts - b.ts)
    for (let i = 1; i < fixes.length; i++) distKm += haversineKm(fixes[i - 1], fixes[i])
  } catch (e) {}
  return distKm
}

/**
 * Detect logging outages inside the drive in progress and record them as segmentation
 * "bridges" so an app-update / OEM-kill gap doesn't split one drive into two. The logger
 * vouches for [startTs, now] as one continuous drive (its own `drive_started_at`), so any
 * fixless stretch longer than BRIDGE_MIN_S within it is an outage, not a stop.
 *
 * Incremental: only pairs at/after the last-scanned fix are checked, except the first pass of
 * a drive (or after an app reload), which scans the whole slice to catch a gap that opened
 * while this module wasn't alive — exactly the app-update case.
 */
async function detectBridges(startTs) {
  const from = bridgeScanTs == null ? startTs - 2 : bridgeScanTs - 1
  const fixes = (await idb.getAllFrom('fixes', from))
    .filter((f) => f.ts != null)
    .sort((a, b) => a.ts - b.ts)
  if (!fixes.length) return
  const found = []
  for (let i = 1; i < fixes.length; i++) {
    const prev = fixes[i - 1].ts
    const cur = fixes[i].ts
    if (cur - prev > BRIDGE_MIN_S && prev >= startTs - 2) found.push({ from: prev, to: cur })
  }
  bridgeScanTs = fixes[fixes.length - 1].ts
  if (found.length) await addBridges(found)
}

async function addBridges(spans) {
  const cur = (await idb.getMeta('drive_bridges', [])) || []
  const key = (b) => `${Math.round(b.from)}-${Math.round(b.to)}`
  const seen = new Set(cur.map(key))
  let changed = false
  for (const s of spans) {
    if (!seen.has(key(s))) { cur.push(s); seen.add(key(s)); changed = true }
  }
  if (!changed) return
  // Bound growth to the fix-retain window — a bridge for trimmed fixes can never fire again.
  const floor = Date.now() / 1000 - 14 * 86400
  await idb.setMeta('drive_bridges', cur.filter((b) => b.to >= floor))
  // Re-segment now so the split heals immediately instead of on the next minute tick.
  try {
    const { rebuildLocal } = await import('./localseg.js')
    await rebuildLocal({ force: true })
  } catch (e) {}
}

/** Markers stamped during the drive that began at [startTs], oldest first. The drive has no
 *  end yet, so its markers are simply everything from its start onwards. */
async function driveMarkers(startTs) {
  try {
    // The segmenter trims the leading stopped fixes, so a drive's eventual `start_ts` can be
    // a minute or two later than the logger's `drive_started_at` we anchor on here. Both are
    // inside the same idle period, and no earlier drive can reach into it.
    return await markersSince(startTs)
  } catch (e) {
    return []
  }
}

/**
 * Stamp a marker at the phone's current time and place. Markers are the driver's own
 * waypoints inside a drive ("this is where the job started"); legs.js measures the stretches
 * between them. False when there's no drive, or no position to stamp yet.
 *
 * On the phone this goes through the NATIVE mark path — the same one the notification button
 * and Android Auto use. One writer, so the notification's "since #N" and this bar's can never
 * disagree. The marker comes back to us through the buffer, named on arrival (MARKERS.md §6).
 * In a browser (no bridge) we write it ourselves.
 */
export async function addMarker() {
  const live = readLive()
  if (!live || !live.driving || startedTs == null) return false

  const b = bridge()
  if (typeof b?.mark === 'function') {
    if (!b.mark()) return false
    // The service appends asynchronously; poll briefly so the bar updates on this tap rather
    // than on the next 3s tick.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 60))
      if (await drainNativeMarkers()) break
    }
    await refresh()
    return true
  }

  let lat = live.lat
  let lon = live.lon
  if (lat == null || lon == null) {
    // The logger hasn't reported a position yet (first fix still pending) — the newest
    // buffered fix is the best available answer, and mid-drive it's seconds old. Only the
    // buffer's tail can hold it, so read the tail, not the buffer.
    const newest = await idb.maxKey('fixes')
    if (newest == null) return false
    const recent = await idb.getAllFrom('fixes', newest - 300)
    const last = recent.filter((f) => f.lat != null && f.lon != null).sort((a, b) => a.ts - b.ts).pop()
    if (!last) return false
    lat = last.lat
    lon = last.lon
  }
  await createMarker({ ts: Date.now() / 1000, lat, lon, origin: 'live' })
  await refresh() // show it in the bar now, not up to 3s from now
  return true
}

/** Recompute the bar from the logger's current state, off-cadence (after a marker; tests). */
export async function refresh() {
  return tick()
}

let started = false
let liveTimer = null

function schedule(ms) {
  if (liveTimer) clearInterval(liveTimer)
  liveTimer = setInterval(tick, ms)
}

/** Poll faster while the live dashboard is open (0.5s vs 3s) and force an immediate refresh so
 *  it fills instantly on open. Also asks the native logger to boost the GPS + OBD sample rate
 *  while open (a short, screen-on, user-attended window) so the gauges are truly ~1s-live, and
 *  drops it again on close so an ordinary drive keeps its battery-saving cadence. */
export function setDashboardOpen(open) {
  dashboardOpen = open
  const b = bridge()
  if (typeof b?.setDashboardActive === 'function') {
    try { b.setDashboardActive(open) } catch (e) {}
  }
  if (!started || !b?.liveState) return
  schedule(open ? 500 : 3000)
  tick()
}

/** Start polling the live state (idempotent). No-op without the native bridge. */
export function startLive() {
  if (started) return
  started = true
  if (!bridge()?.liveState) return // plain browser — nothing to poll
  tick()
  schedule(3000)
  // The native logger keeps buffering while we're backgrounded, so pause the poll entirely
  // when hidden (nothing is lost) and resume — at the right cadence — when visible again.
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (liveTimer) { clearInterval(liveTimer); liveTimer = null }
      } else {
        schedule(dashboardOpen ? 500 : 3000)
        tick()
      }
    })
  }
}

// ── In-progress drive as a list row ────────────────────────────────────────────────────────
// So the drive shows in Drives/Mileage from its first second (before the segmenter's 0.5 km /
// 2 min gate) with an "In progress" pill, then hands off to the real row once it materialises.

export const IN_PROGRESS_ID = '__live__'
const OVERLAP_TOL = 180 // s — a row within this of the live start is the same drive

/** Is this finished/partial list row the same physical drive as the one in progress?
 *
 *  OVERLAP, not start-proximity. The old test matched only rows STARTING within
 *  OVERLAP_TOL of the logger's start — but a segmented copy of the live drive can start
 *  minutes earlier than the logger's motion-onset (a server row cut under older rules
 *  with a walk head; a partial the server persisted mid-drive past its live-tail guard)
 *  while still being this very drive. Such a row failed the match and rendered as a
 *  second, slowly-updating drive with the same stats next to the live pill. Any row that
 *  REACHES INTO the live window is the drive in progress; a row that both started and
 *  ended before it is a previous drive. (A row can't end before it starts, so the single
 *  end-side test also admits every row the start-side test used to.) */
export function isLiveRow(row, live, nowS = Date.now() / 1000) {
  if (!live || !row) return false
  return row.start_ts <= nowS && (row.end_ts ?? row.start_ts) >= live.startedTs - OVERLAP_TOL
}

/** A `recentTripsLocal`-shaped row for the drive in progress, so both list views render it
 *  with no template change beyond the pill. Untagged + not excluded, so it never inflates any
 *  reimbursable total. */
export function synthLiveRow(live, nowS = Date.now() / 1000) {
  const lp = localParts(live.startedTs)
  const km = live.distanceKm ?? (live.miles || 0) / KM_TO_MI
  return {
    id: IN_PROGRESS_ID,
    start_ts: live.startedTs,
    end_ts: null,
    start_local: lp.start_local,
    date: lp.date,
    distance_km: km,
    miles: Math.round(km * KM_TO_MI * 10) / 10,
    duration_min: Math.max(0, (nowS - live.startedTs) / 60),
    avg_moving_mph: live.avgMph ?? null,
    max_mph: live.maxMph ?? null,
    tag_id: null,
    excluded: 0,
    hidden: 0,
    note: null,
    layover_min: 0,
    suggested_tag_id: null,
    reimbursement: 0,
    start_label: null,
    dest_label: null,
    corridor: 'Drive in progress',
    _local: true,
    _inProgress: true,
  }
}
