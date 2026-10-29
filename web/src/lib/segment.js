// On-device drive segmentation — a faithful port of backend/detail.py's fixes→trips
// pipeline so the phone can turn its own raw GPS into drives with NO server
// (GO_TO_MARKET.md #1: phone-primary, server optional). The server stays the source of
// truth when present; this reproduces the SAME detail_trips rows locally so the existing
// replica read-paths (Drives/Mileage) work standalone.
//
// Fidelity is the whole point: a drift here would silently produce different drives than
// the server. `tests/segment.golden.mjs` asserts byte-equivalence against the Python
// pipeline on real fixes. Keep this in lockstep with detail.py — same constants, same
// order of operations, Python-style rounding (half-to-even) and local-time fields.

// ---- constants (mirror detail.py) ----
export const KM_TO_MI = 0.621371
export const L_TO_GAL = 0.264172
const STOP_MPH = 3.0
// The line between "a car made this" and "a body did" (mirrors detail.py, and the same
// number DriveDetector calls VEHICLE_MPS = 4.0 m/s): above a run, below any crawl worth
// calling traffic. Deliberately NOT shared with STOP_MPH — a stop is a pause inside a
// drive, this is the question of whether a drive happened at all.
const VEHICLE_MPH = 9.0
const GAP_SPLIT_S = 240
// A finished drive carries the same highway-speed figures the live dashboard shows
// (lib/live.js). "Highway" has no road class on-device, so it's a plain speed threshold —
// kept in lockstep with live.js HWY_MPH so the drive that was live reads the same finished.
const HWY_MPH = 60
const PARK_END_S = 300
// Dual positional park detection + displacement-aware min-trip filter + inferred
// outage bridges — see the constants block in detail.py for the full rationale.
const PARK_ANCHOR_M = 40.0
const PARK_DRIFT_M = 100.0
const MIN_TRIP_KM = 0.5
const MIN_TRIP_MIN = 2
const MIN_TRIP_NET_M = 150.0
const MIN_HOP_MIN = 0.5
const MIN_ROW_KM = 0.15
const MIN_ROW_MIN = 1.0
const MAX_BRIDGE_S = 900
const BRIDGE_TAIL_MPH = 8.0
const BRIDGE_MIN_MOVE_M = 200
export const SPLIT_SEAM_S = 1800
const SPLIT_EXEMPT_S = 300
const SPEED_SANITY_MPH = 6.0

/**
 * The gate that replaced `Math.min(derived, 100.0)`. A clamp is the wrong instinct for a value you
 * don't believe: it launders an impossible number into a plausible one and destroys the evidence
 * that it was ever wrong. This rejects instead.
 *
 * Deliberately well above any real road speed — the job is to catch fiction, not to cap the fast
 * lane — and deliberately NOT 100, which is a speed a car can actually reach and so could never
 * tell the two apart. That was the whole trouble with the clamp: it chose, as its sentinel for
 * "impossible", a number that looks entirely possible.
 */
const SPEED_MAX_MPH = 120.0
const FUEL_WIN_S = 120
const ACCEL_MAX_MPH_S = 16.0
const SMOOTH_HALF = 2
const STAY_WIN_S = 25.0
const PARK_RADIUS_M = 25.0
const TRAIL_OUTLIER_TOL = 3
const DRIVE_STEP_S = 8.0 // a fix pair this close is the driving cadence — its step speed means
//                          travel; a sparser jump across an idle/park/walk gap is GPS drift
const DRIVE_RUN = 3 //      this many back-to-back dense ≥VEHICLE_MPH steps = sustained travel;
//                          fewer is a lone GPS-multipath spike (a phone wandering a store)

const BANDS = [
  [0, 2, 'stopped'],
  [2, 20, 'local'],
  [20, 40, 'surface'],
  [40, 55, 'arterial'],
  [55, 999, 'highway'],
]

// ---- python-compatible numerics ------------------------------------------------
// Python's round() is round-half-to-even; JS Math.round is half-up. Match Python so
// the derived stats line up with the server's stored rows.
// Match CPython round(x, n) closely. CPython rounds the double's true decimal value to n
// places, half-to-even ONLY on exact ties — which computed floats effectively never hit,
// so nearest-with-half-up reproduces it for real data. We can't cheaply replicate dtoa's
// exact-decimal rounding in JS, so parity is to ±1 ULP of the last kept digit (the golden
// test tolerates that on derived values; drive boundaries/counts match exactly).
export function pyround(x, ndigits = 0) {
  if (x == null || !isFinite(x)) return x
  const m = 10 ** ndigits
  const y = x * m
  const f = Math.floor(y)
  const diff = y - f
  // Exact tie → half to even (rare); otherwise round to nearest.
  const r = diff === 0.5 ? (f % 2 === 0 ? f : f + 1) : Math.floor(y + 0.5)
  return r / m
}

export function median(vals) {
  if (!vals.length) return null
  const s = [...vals].sort((a, b) => a - b)
  const n = s.length
  const mid = n >> 1
  return n % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// null-coalescing field read: undefined OR null → null (Python .get semantics)
const g = (o, k) => (o[k] == null ? null : o[k])

export function haversineKm(lat1, lon1, lat2, lon2) {
  const r = 6371.0
  const p1 = (lat1 * Math.PI) / 180
  const p2 = (lat2 * Math.PI) / 180
  const dp = ((lat2 - lat1) * Math.PI) / 180
  const dl = ((lon2 - lon1) * Math.PI) / 180
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2
  return 2 * r * Math.asin(Math.sqrt(h))
}

// ---- speed helpers -------------------------------------------------------------
/**
 * Did this step's displacement actually happen? A question about the two POSITIONS, deliberately
 * separate from where the speed came from — that separation is the bug fix.
 *
 * The old code conflated them: the accuracy question was only ever reachable on the branch where
 * the Doppler was missing, so a fix that teleported but *did* report a speed banked its fictional
 * distance in full. That is the common case, not the corner: a Doppler tells you how fast the
 * chip thinks you are going and says nothing whatsoever about whether the position is real.
 * (Measured on 3 weeks of one phone's fixes: 170 steps implying >100 mph, and 169 of them carried
 * a valid Doppler — so all 169 quietly kept their fake metres, and only the 1 without one was
 * ever visible as a wrong speed.)
 *
 * The test is plausibility and *only* plausibility: a displacement implying a speed no car
 * reaches ([SPEED_MAX_MPH]) did not happen. That is deliberately narrow, and the narrowness is
 * the point — the temptation is to reuse `DriveDetector.groundMps`'s accuracy gate (displacement
 * must clear a multiple of the fix's own stated `acc_m`), and it does not belong here:
 *
 *  - There, steps are 60 s apart and a real drive's ~670 m dwarfs the error bar, so the test
 *    separates cleanly. Here steps can be 3 s long, where a car crawling in traffic covers less
 *    ground than its own fix error — the gate would throw away its real distance.
 *  - And at the LIGHT tier the gate rejects *everything*: 429 m/min of real travel against ±1 km
 *    of tower error. Which is the honest reading of that data — a coarse drive's distance simply
 *    is not measurable, the error is bigger than the signal — but the answer to unmeasurable data
 *    is to stop collecting it (fix the tier), not to silently zero the odometer.
 */
function stepTrusted(a, b, km, dtH) {
  return !(dtH > 0 && (km / dtH) * KM_TO_MI > SPEED_MAX_MPH)
}

/**
 * Speed for the step a→b, or null when there is nothing to say. Only ever called for a step that
 * [stepTrusted] has already vouched for.
 *
 * The Doppler is a measurement and wins. The derived distance/time is a *guess*, reachable only
 * when the chip reported no speed — which in practice means a wifi/cell fix, i.e. exactly the one
 * whose position is least trustworthy. `Math.min(derived, 100.0)` used to cap that guess at a
 * plausible-looking round number, converting a detectable 3000 mph into an undetectable 100 and
 * putting a 100 mph top speed on drives through town. Reject, never clamp.
 */
function speedBetween(a, b) {
  const dtH = (b.ts - a.ts) / 3600.0
  if (dtH <= 0) return g(b, 'speed_mph') ?? null
  if (g(b, 'speed_mph') != null) return b.speed_mph
  return (haversineKm(a.lat, a.lon, b.lat, b.lon) / dtH) * KM_TO_MI
}

/**
 * Top speed over chronological (mph, dt_s) steps, ignoring GPS-jump spikes.
 *
 * The neighbour test this used to rely on was built on a premise that is simply wrong: it assumed
 * a position jump "reads as a single fix-to-fix step above BOTH its neighbours". But a jump is a
 * bad *fix*, and one bad fix sits *between* two good ones, so it always produces **two** adjacent
 * bad steps — the teleport out and the teleport back. Each is the other's neighbour, so
 * `max(nbrs)` is the other spike, the difference is ~0, and both sail through. The filter could
 * only ever catch a spike that a position jump cannot produce.
 *
 * The fix is to stop asking about neighbours and ask about physics: a step is a lie if reaching
 * its speed from the previous step would take an acceleration no car can produce. That is a
 * property of the step and its predecessor alone, so a second bad step cannot launder the first —
 * the teleport back is measured against the teleport out and is just as impossible.
 */
export function robustMaxMph(steps) {
  let mx = 0.0
  let prev = 0.0
  for (const [mph, dt] of steps) {
    if (mph == null) continue
    // Two gates, because the acceleration one alone has a hole you can drive a bad fix through:
    // its budget scales with the step's own elapsed time, so at the LIGHT tier's 60 s sampling it
    // permits a 960 mph change and can never fire. An absolute bound does not care how long the
    // step was. (A reported Doppler is unbounded too — a chip can hand back nonsense — so this
    // has to sit here and not only on the derived branch.)
    if (mph > SPEED_MAX_MPH) continue
    if (mph - prev > ACCEL_MAX_MPH_S * Math.max(dt, 1)) continue  // no car gets there that fast
    if (mph > mx) mx = mph
    prev = mph
  }
  return mx
}

function settled(samples, head, winS = FUEL_WIN_S) {
  const pts = samples.filter(([, v]) => v != null)
  if (!pts.length) return null
  let win
  if (head) {
    const t0 = pts[0][0]
    win = pts.filter(([t]) => t - t0 <= winS).map(([, v]) => v)
  } else {
    const t1 = pts[pts.length - 1][0]
    win = pts.filter(([t]) => t1 - t <= winS).map(([, v]) => v)
  }
  return pyround(median(win), 1)
}

function fixMph(f) {
  const k = g(f, 'obd_kph')
  if (k != null) return Number(k) * KM_TO_MI
  const s = g(f, 'speed_mph')
  return s != null ? Number(s) : null
}

// ---- trailing-tail trim (displacement-aware) -----------------------------------
function smoothedPositions(s) {
  const out = []
  for (let i = 0; i < s.length; i++) {
    const win = s.slice(Math.max(0, i - SMOOTH_HALF), i + SMOOTH_HALF + 1)
    const lats = win.map((f) => f.lat).sort((a, b) => a - b)
    const lons = win.map((f) => f.lon).sort((a, b) => a - b)
    const m = lats.length >> 1
    out.push([lats[m], lons[m]])
  }
  return out
}

// A drive ends at its last real VEHICLE motion. After the car's final ≥VEHICLE_MPH move it
// rolls to a stop (the arrival); whatever follows is not driving — a sit in the car (under the
// park threshold, so it doesn't split) then the walk to the door, a steady sub-vehicle drift
// away that never climbs back to vehicle speed. The old stationary-only walk-back halted at the
// walk's first step and kept the sit; anchoring on the last vehicle motion trims sit + walk
// together. A drive-thru/lot crawl is untouched (it re-runs to vehicle speed after the slow
// part), and a drive still moving at the very end (data cut mid-trip) keeps every fix. Mirrors
// detail._trailing_keep byte-for-byte — bump localseg.SEG_ALGO_V when this rule changes.
function trailingKeep(s) {
  const n = s.length
  if (n < 3) return n - 1
  const sm = smoothedPositions(s)
  const stationary = (i) => {
    const limit = s[i].ts + STAY_WIN_S
    let j = i + 1
    let seen = 0
    while (j < n && (seen === 0 || s[j].ts <= limit)) {
      if (haversineKm(sm[i][0], sm[i][1], sm[j][0], sm[j][1]) * 1000.0 > PARK_RADIUS_M) return false
      j++
      seen++
    }
    return true
  }
  // The stationary parked tail, walked back to the arrival (skipping isolated GPS outliers).
  let keep = n - 1
  let bad = 0
  for (let i = n - 1; i >= 0; i--) {
    if (stationary(i)) {
      keep = i
      bad = 0
    } else {
      bad++
      if (bad > TRAIL_OUTLIER_TOL) break
    }
  }
  // Walk-off refinement. A step is travel when it's DENSE (driving cadence, not a sparse
  // idle/park/walk sample) and its smoothed-position speed clears VEHICLE_MPH — Doppler-free.
  // The last run of DRIVE_RUN back-to-back such steps is the last genuine vehicle motion (a run
  // rejects a lone GPS-multipath spike; a walk never makes one, a lot crawl re-runs later). The
  // car rests just after — the arrival. If the walk-back kept fixes PAST that arrival, they're
  // a sit in the car and the walk to the door, so end the drive at the arrival. Short of a
  // walk-off, `keep` is left exactly as before.
  const fast = (i) => {
    const dt = s[i].ts - s[i - 1].ts
    if (!(dt > 0 && dt <= DRIVE_STEP_S)) return false
    const smv = (haversineKm(sm[i - 1][0], sm[i - 1][1], sm[i][0], sm[i][1]) / (dt / 3600.0)) * KM_TO_MI
    return smv >= VEHICLE_MPH
  }
  let lastDrive = -1
  let run = 0
  for (let i = 1; i < n; i++) {
    run = fast(i) ? run + 1 : 0
    if (run >= DRIVE_RUN) lastDrive = i
  }
  if (lastDrive >= 0) {
    for (let j = lastDrive; j < n; j++) {
      if (stationary(j)) {
        if (j < keep) return j
        break
      }
    }
  }
  return keep
}

// First index worth keeping on a drive's head — the walk-ON mirror of trailingKeep's
// walk-off. A drive begins at its departure: the car at rest, about to make its first
// real ≥VEHICLE_MPH move. The plain stopped-trim below can't touch what precedes that —
// a walk from the store door is 2-4 mph, right at STOP_MPH with jitter above it, so its
// first over-threshold step halts the trim and the whole walk rides on the head
// (observed: 6-8 min of parking lot + store on real trips). Same anchors as the tail:
// the FIRST run of DRIVE_RUN dense ≥VEHICLE_MPH smoothed steps is the first genuine
// vehicle motion, and walking BACK from it, the first stationary fix is the departure
// rest. No run (coarse tier, pure walk) or no rest before it (segment opens mid-motion)
// returns 0 and changes nothing; the caller keeps whichever of stopped-trim/this trims
// more. Mirrors detail._leading_keep byte-for-byte — bump localseg.SEG_ALGO_V when this
// rule changes.
function leadingKeep(s) {
  const n = s.length
  if (n < 3) return 0
  const sm = smoothedPositions(s)
  const stationary = (i) => {
    const limit = s[i].ts + STAY_WIN_S
    let j = i + 1
    let seen = 0
    while (j < n && (seen === 0 || s[j].ts <= limit)) {
      if (haversineKm(sm[i][0], sm[i][1], sm[j][0], sm[j][1]) * 1000.0 > PARK_RADIUS_M) return false
      j++
      seen++
    }
    return true
  }
  const fast = (i) => {
    const dt = s[i].ts - s[i - 1].ts
    if (!(dt > 0 && dt <= DRIVE_STEP_S)) return false
    const smv = (haversineKm(sm[i - 1][0], sm[i - 1][1], sm[i][0], sm[i][1]) / (dt / 3600.0)) * KM_TO_MI
    return smv >= VEHICLE_MPH
  }
  let firstDrive = -1
  let run = 0
  for (let i = 1; i < n; i++) {
    run = fast(i) ? run + 1 : 0
    if (run >= DRIVE_RUN) {
      firstDrive = i
      break
    }
  }
  if (firstDrive < 0) return 0
  for (let j = firstDrive; j >= 0; j--) {
    if (stationary(j)) return j
  }
  return 0
}

// A drive's LAST internal stop, when it sits this close to where the car finally parked,
// IS the arrival: the gas pump / drive-thru / drop-off in the destination's own lot, with
// only an intra-lot shuffle after it (measured on a real trip: pump -> spot was 92 m, 7 s).
// Deliberately near PARK_DRIFT_M and NOT much larger, or a 2-min red light at the lot
// entrance starts reading as the destination. Mirrors detail.TERMINAL_STOP_M.
const TERMINAL_STOP_M = 150.0

// End a drive where it pulled up to its terminal stop: a stop long enough to be a split
// point (>= minS within radiusM — longestInternalStop's bar) followed by a park within
// TERMINAL_STOP_M is not a stop on the way somewhere, it's the arrival itself — the hop to
// the parking spot is post-arrival shuffling, like the walk-off's sit-and-walk. Cuts at the
// stop's first fix; anything short of the pattern returns the segment untouched. Only ever
// called on a CLOSED segment (see segmentDrives). Mirrors detail._absorb_terminal_stop
// byte-for-byte — bump localseg.SEG_ALGO_V when this rule changes.
function absorbTerminalStop(seg, minS = 120.0, radiusM = 35.0) {
  const n = seg.length
  if (n < 3) return seg
  const sm = smoothedPositions(seg)
  let last = null
  let i = 0
  while (i < n) {
    let j = i
    while (j + 1 < n && haversineKm(sm[i][0], sm[i][1], sm[j + 1][0], sm[j + 1][1]) * 1000.0 <= radiusM) j++
    // j < n-1: the cluster must end before the segment does — a cluster touching the
    // end is the arrival rest itself, not a stop the car drove away from.
    if (seg[j].ts - seg[i].ts >= minS && j < n - 1) last = [i, j]
    i = j + 1
  }
  if (last === null) return seg
  const [li, lj] = last
  const k = (li + lj) >> 1
  if (haversineKm(sm[k][0], sm[k][1], sm[n - 1][0], sm[n - 1][1]) * 1000.0 > TERMINAL_STOP_M) return seg
  return li + 1 >= 3 ? seg.slice(0, li + 1) : seg
}

/**
 * The longest interval a drive sits put *within* its own track — an errand you idled at, long
 * enough to pause but under the 5-min park threshold that would have ended the drive. That
 * stop is where a round trip splits. Returns {mid_ts,start_ts,end_ts,lat,lon,min} or null.
 *
 * Position-based (over the median-smoothed track), so idling GPS jitter doesn't fragment the
 * stop into pieces too short to find. A faithful port of `detail.longest_internal_stop` — the
 * phone must land on the same `at_ts` the server would, because that ts IS the split's durable
 * key in `trip_splits`, and both sides re-segment from it.
 */
export function longestInternalStop(seg, minS = 120.0, radiusM = 35.0) {
  const n = seg.length
  if (n < 3) return null
  const sm = smoothedPositions(seg)
  let best = null
  let i = 0
  while (i < n) {
    let j = i
    while (j + 1 < n && haversineKm(sm[i][0], sm[i][1], sm[j + 1][0], sm[j + 1][1]) * 1000.0 <= radiusM) j++
    const dur = seg[j].ts - seg[i].ts
    if (dur >= minS && (best === null || dur > best[0])) {
      const k = (i + j) >> 1
      best = [dur, {
        mid_ts: (seg[i].ts + seg[j].ts) / 2.0,
        start_ts: seg[i].ts, end_ts: seg[j].ts,
        lat: pyround(seg[k].lat, 5), lon: pyround(seg[k].lon, 5),
        min: pyround(dur / 60.0, 1),
      }]
    }
    i = j + 1
  }
  return best ? best[1] : null
}

// ---- segmentation --------------------------------------------------------------
// A gap the logger vouches for as one continuous drive (a logging outage — app update, OEM
// kill — not a stop): its [from,to] must not cut the drive in two. Recorded by live.js while
// the drive is in progress, keyed to the logger's own drive_started_at.
function bridged(prevTs, curTs, bridges) {
  for (const b of bridges) if (b.from <= prevTs + 1 && b.to >= curTs - 1) return true
  return false
}

// Bridges derived from the data itself (port of detail._infer_bridges): a fix gap whose
// entering fixes were still MOVING and that resumes well away from where it went silent is
// a mid-drive logging outage, never a visit. What carries that inference is MOTION, not a
// heartbeat (the old comment here claimed "the logger keeps a parked heartbeat, so a real stop
// goes stationary, not silent" — it kept no such thing): a car that stops goes quiet WHERE it
// stopped and comes back there, while an outage re-appears down the road.
// Identical on server and phone: nothing to sync.
export function inferBridges(rows) {
  const out = []
  for (let i = 1; i < rows.length; i++) {
    const gap = rows[i].ts - rows[i - 1].ts
    if (!(gap > GAP_SPLIT_S && gap <= MAX_BRIDGE_S)) continue
    if (haversineKm(rows[i - 1].lat, rows[i - 1].lon, rows[i].lat, rows[i].lon) * 1000.0 < BRIDGE_MIN_MOVE_M) continue
    const tail = []
    let j = i - 1
    while (j >= 1 && rows[i - 1].ts - rows[j - 1].ts <= 60) {
      tail.push(speedBetween(rows[j - 1], rows[j]))
      j--
    }
    if (tail.length && median(tail) >= BRIDGE_TAIL_MPH) out.push({ from: rows[i - 1].ts, to: rows[i].ts })
  }
  return out
}

function segmentDrives(rows, splits, bridges = []) {
  splits = [...(splits || [])].sort((a, b) => a - b)
  const sm = smoothedPositions(rows)

  // Does the step into fix i read as stopped by SANITIZED speed? (reported at/below
  // STOP_MPH and the smoothed displacement agrees — a stuck-0 Doppler while the
  // position clearly advances is motion, not a stop)
  const stoppedStep = (i) => {
    const mph = i ? speedBetween(rows[i - 1], rows[i]) : g(rows[i], 'speed_mph') || 0
    if (mph > STOP_MPH) return false
    const dt = i ? rows[i].ts - rows[i - 1].ts : 0
    if (dt > 0) {
      const smv = (haversineKm(sm[i - 1][0], sm[i - 1][1], sm[i][0], sm[i][1]) / (dt / 3600.0)) * KM_TO_MI
      if (smv > SPEED_SANITY_MPH) return false
    }
    return true
  }

  let si = 0
  const segs = [] // [fixes, closed] — closed = ended by split/gap/park, not by the
  //                 data simply running out (the possibly-live tail)
  let seg = []
  // Dual positional park detection (port of detail._segment_drives — see the constants
  // block there): a tight jitter-proof anchor, plus a wider drift anchor that also
  // requires sanitized-stopped speed. Either dwelling PARK_END_S ends the drive.
  let anchor = null // [lat, lon, ts]: smoothed position where the car last came to rest
  let drift = null
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (si < splits.length && r.ts >= splits[si]) {
      if (seg.length) {
        segs.push([seg, true])
        seg = []
        anchor = drift = null
      }
      while (si < splits.length && r.ts >= splits[si]) si++
    }
    const gap = i && seg.length ? r.ts - rows[i - 1].ts : 0
    // A bridged outage is one drive across the gap: don't cut it, and don't let the
    // fixless stretch accumulate toward a park-split either.
    const isBridge = seg.length && gap > 0 && bridges.length && bridged(rows[i - 1].ts, r.ts, bridges)
    if (seg.length && gap > GAP_SPLIT_S && !isBridge) {
      segs.push([seg, true])
      seg = []
      anchor = drift = null
    }
    if (seg.length) {
      if (isBridge) {
        anchor = drift = null // an outage isn't parking; restart the dwell clocks
      } else {
        if (anchor === null || haversineKm(anchor[0], anchor[1], sm[i][0], sm[i][1]) * 1000.0 > PARK_ANCHOR_M) {
          anchor = [sm[i][0], sm[i][1], r.ts]
        }
        if (drift === null || !stoppedStep(i) || haversineKm(drift[0], drift[1], sm[i][0], sm[i][1]) * 1000.0 > PARK_DRIFT_M) {
          drift = [sm[i][0], sm[i][1], r.ts]
        }
        if (r.ts - anchor[2] >= PARK_END_S || r.ts - drift[2] >= PARK_END_S) {
          segs.push([seg, true])
          seg = []
          anchor = drift = null
          continue
        }
      }
    }
    seg.push(r)
  }
  if (seg.length) segs.push([seg, false])

  const trimmed = []
  for (const [sg, closed] of segs) {
    let a = 0
    let b = sg.length - 1
    // Leading trim: a step reads parked when EITHER its reported speed or its smoothed
    // displacement says so — jitter above STOP_MPH while sitting in the lot must not
    // strand a minute of parked fixes on the drive's head.
    const sms = smoothedPositions(sg)
    while (b - a >= 1 && leadStepStopped(sg, sms, a + 1)) a++
    a = Math.max(a, leadingKeep(sg))
    b = Math.min(b, trailingKeep(sg))
    if (b - a + 1 >= 3) {
      let out = sg.slice(a, b + 1)
      // Only a CLOSED segment can absorb its terminal stop: on the live tail the
      // "arrival" is just wherever the data currently ends, and a red light you pulled
      // away from 30 s ago would read as the destination until the next fixes moved it
      // — a flapping boundary. A parked/split/gap end is settled.
      if (closed) out = absorbTerminalStop(out)
      trimmed.push(out)
    }
  }
  return trimmed
}

function leadStepStopped(s, sms, j) {
  if (speedBetween(s[j - 1], s[j]) <= STOP_MPH) return true
  const dt = s[j].ts - s[j - 1].ts
  if (dt <= 0) return true
  const smv = (haversineKm(sms[j - 1][0], sms[j - 1][1], sms[j][0], sms[j][1]) / (dt / 3600.0)) * KM_TO_MI
  return smv <= STOP_MPH
}

function applyMerges(segs, merges) {
  const out = []
  let i = 0
  while (i < segs.length) {
    let fixes = [...segs[i]]
    const layovers = []
    while (i + 1 < segs.length) {
      const rightTs = segs[i + 1][0].ts
      if (!merges.has(rightTs)) break
      const last = fixes[fixes.length - 1]
      layovers.push([last.ts, rightTs, last.lat, last.lon])
      fixes = fixes.concat(segs[i + 1])
      i++
    }
    out.push({ fixes, layovers })
    i++
  }
  return out
}

function preciseBounds(seg) {
  const speeds = seg.map(fixMph)
  let i = 0
  while (i < seg.length && (speeds[i] == null || speeds[i] <= STOP_MPH)) i++
  if (i >= seg.length) return [Number(seg[0].ts), Number(seg[seg.length - 1].ts)]
  let moveStart
  if (i === 0) moveStart = Number(seg[0].ts)
  else {
    const v0 = speeds[i - 1] || 0.0
    const v1 = speeds[i]
    const t0 = seg[i - 1].ts
    const t1 = seg[i].ts
    const frac = v1 > v0 ? (STOP_MPH - v0) / (v1 - v0) : 0.0
    moveStart = t0 + Math.min(Math.max(frac, 0.0), 1.0) * (t1 - t0)
  }
  let j = seg.length - 1
  while (j >= 0 && (speeds[j] == null || speeds[j] <= STOP_MPH)) j--
  const moveEnd = j >= 0 ? Number(seg[j].ts) : Number(seg[seg.length - 1].ts)
  return [moveStart, moveEnd]
}

// Local-time fields (a drive's "date"/"depart" are in the device's local timezone,
// matching Python datetime.fromtimestamp). Python weekday(): Mon=0; JS getDay(): Sun=0.
export function localParts(ts) {
  const d = new Date(ts * 1000)
  const p2 = (x) => String(x).padStart(2, '0')
  const iso =
    `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` +
    `T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
  return {
    start_local: iso,
    date: iso.slice(0, 10),
    dow: (d.getDay() + 6) % 7,
    depart_minute: d.getHours() * 60 + d.getMinutes(),
  }
}

const avg = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null)

/**
 * Sum distance, time, speed bands and fuel across the intervals BETWEEN consecutive fixes,
 * skipping any interval the caller marked as a layover (not driving). The one place those
 * quantities are defined: `computeTrip` runs it over a whole drive, `legs.js` runs it over a
 * marker-to-marker slice of the same fix series, and neither reimplements the arithmetic.
 *
 * `layovers` are `[start_ts, end_ts]` pairs naming an interval whose endpoints are adjacent
 * fixes (extra tuple members are ignored). Because every interval belongs to exactly one
 * slice, running this over a partition of the fixes reproduces the whole-drive totals.
 */
export function accumulate(seg, layovers = []) {
  const loSet = new Set(layovers.map(([l, r]) => `${l},${r}`))
  const sm = smoothedPositions(seg)
  const bandS = {}
  for (const [, , name] of BANDS) bandS[name] = 0.0
  let movingS = 0
  let stoppedS = 0
  let layoverS = 0
  let movingSpeedTime = 0
  let movingTime = 0
  let dist = 0
  let fuelL = 0.0
  const steps = []

  for (let i = 0; i < seg.length - 1; i++) {
    const dt = seg[i + 1].ts - seg[i].ts
    if (dt <= 0) continue
    if (loSet.has(`${seg[i].ts},${seg[i + 1].ts}`)) {
      layoverS += dt
      continue
    }
    const stepKm = haversineKm(seg[i].lat, seg[i].lon, seg[i + 1].lat, seg[i + 1].lon)
    if (dt > GAP_SPLIT_S) { dist += stepKm; continue }
    // A step whose displacement isn't real has no distance AND no speed — they are one
    // measurement. This is where a teleport used to enter the odometer: `dist` accrued from the
    // raw positions unconditionally, so a fix that jumped to a wifi anchor and back added its
    // fictional round trip to the miles. On a mileage log that is not a cosmetic bug.
    if (!stepTrusted(seg[i], seg[i + 1], stepKm, dt / 3600.0)) continue
    dist += stepKm
    let mph = speedBetween(seg[i], seg[i + 1])
    // A reported speed stuck at "stopped" while the (median-smoothed, jitter-proof)
    // position clearly advances is a Doppler dropout, not a stop — without this, a
    // dropout stretch reads as stopped time while distance still accrues.
    if (mph != null && mph <= STOP_MPH) {
      const smv = (haversineKm(sm[i][0], sm[i][1], sm[i + 1][0], sm[i + 1][1]) / (dt / 3600.0)) * KM_TO_MI
      if (smv > SPEED_SANITY_MPH && smv <= SPEED_MAX_MPH) mph = smv
    }
    if (mph == null) continue
    steps.push([mph, dt])
    for (const [lo, hi, name] of BANDS) {
      if (lo <= mph && mph < hi) {
        bandS[name] += dt
        break
      }
    }
    if (mph <= STOP_MPH) stoppedS += dt
    else {
      movingS += dt
      movingSpeedTime += mph * dt
      movingTime += dt
    }
    const flph = g(seg[i], 'fuel_lph')
    if (flph != null) fuelL += (Number(flph) * dt) / 3600.0
  }
  return { bandS, movingS, stoppedS, layoverS, movingSpeedTime, movingTime, dist, fuelL, steps }
}

export function computeTrip(item, minFilter = true) {
  const seg = item.fixes
  const layovers = item.layovers
  if (seg.length < 3) return null

  const { bandS, movingS, stoppedS, layoverS, movingSpeedTime, movingTime, dist, fuelL, steps } =
    accumulate(seg, layovers)
  const rpms = []
  const loads = []
  const coolants = []
  const volts = []
  const fuels = []

  const maxMph = robustMaxMph(steps)
  // Highway-speed stats over the same per-interval steps (no second pass): time-weighted
  // avg + median of the intervals at/above HWY_MPH, and the share of moving time spent there.
  // Identical arithmetic to live.js `driveSpeedStats`, so a drive's live and finished
  // highway numbers agree. Older/server-segmented rows lack these fields; readers degrade.
  let hwyTime = 0, hwySpeedTime = 0
  const hwySpeeds = []
  // `steps` now carries only steps with an honest speed, so the highway band can no longer be
  // fed by a fabricated one. It used to have no guard at all — the outlier test was applied to
  // max_mph alone, on the reasoning that "avg + speed bands time-weight a 1 s blip into noise".
  // That holds at 1 s sampling and fails completely at the LIGHT tier's 60 s, where one bogus
  // step contributes a full minute of phantom highway.
  for (const [mph, dt] of steps) {
    if (mph >= HWY_MPH) { hwyTime += dt; hwySpeedTime += mph * dt; hwySpeeds.push(mph) }
  }
  for (const f of seg) {
    if (g(f, 'rpm') != null) rpms.push(f.rpm)
    if (g(f, 'engine_load') != null) loads.push(f.engine_load)
    if (g(f, 'coolant_c') != null) coolants.push(f.coolant_c)
    if (g(f, 'voltage') != null) volts.push(f.voltage)
    if (g(f, 'fuel_level') != null) fuels.push(f.fuel_level)
  }
  const fuelPts = seg.map((f) => [f.ts, g(f, 'fuel_level')])

  const durMin = (seg[seg.length - 1].ts - seg[0].ts) / 60.0
  // Too small to be a trip? Net displacement decides between a real short hop (keep,
  // visible), a jitter loop that went nowhere (keep, born-hidden so Unhide can recover
  // it), and sub-noise (no row). Mirrors detail._compute_trip.
  let autoHidden = 0
  if (minFilter && (dist < MIN_TRIP_KM || durMin < MIN_TRIP_MIN)) {
    const netM = haversineKm(seg[0].lat, seg[0].lon, seg[seg.length - 1].lat, seg[seg.length - 1].lon) * 1000.0
    if (netM < MIN_TRIP_NET_M || durMin < MIN_HOP_MIN) {
      if (dist < MIN_ROW_KM || durMin < MIN_ROW_MIN) return null
      autoHidden = 1
    }
  }
  // Never went car-fast? Then a car didn't make it. The light tier logs a fix a minute all
  // day so the detector can notice a drive start — the tracker's doorbell, not its diary —
  // and this segmenter reads that stream with no predicate at all. So a walk that clears
  // the size gate above (0.6 mi over 11 min, topping out at 3.9 mph) lands as a fully
  // visible drive, and in the mileage ledger. Nothing else here ever asks whether a
  // vehicle was involved; this is the only place that does.
  //
  // Born-hidden, not dropped: the one thing this can be wrong about is a real drive that
  // never broke VEHICLE_MPH (a gridlocked crawl), and Unhide recovers it — a `hidden_trips`
  // override beats auto_hidden in both directions. Deliberately no OBD term: has_obd would
  // catch the crawl case, but it's an accessory most installs won't have, so a core rule
  // that leans on it silently gives the phone-only majority the untested branch.
  //
  // Known soft edge: robustMaxMph's outlier test scales by sample spacing, so at the light
  // tier's 60 s it barely bites and a single GPS spike reads as a drive. That failure is
  // the status quo (a visible walk you can hide by hand), not a regression.
  if (minFilter && maxMph < VEHICLE_MPH) autoHidden = 1
  const [moveStart, moveEnd] = preciseBounds(seg)
  const total = movingS + stoppedS || 1
  const fuelGal = fuelL > 0 ? fuelL * L_TO_GAL : null
  const stops = layovers.map(([l, r, la, lo]) => ({
    lat: pyround(la, 5),
    lon: pyround(lo, 5),
    start_ts: l,
    end_ts: r,
    min: pyround((r - l) / 60, 1),
  }))
  const lp = localParts(seg[0].ts)

  return {
    start_ts: seg[0].ts,
    end_ts: seg[seg.length - 1].ts,
    start_local: lp.start_local,
    date: lp.date,
    dow: lp.dow,
    depart_minute: lp.depart_minute,
    n_fixes: seg.length,
    distance_km: pyround(dist, 3),
    duration_min: pyround(durMin, 4),
    moving_min: pyround(movingS / 60, 4),
    stopped_min: pyround(stoppedS / 60, 4),
    stop_pct: pyround((100 * stoppedS) / total, 1),
    max_mph: pyround(maxMph, 1),
    avg_moving_mph: movingTime ? pyround(movingSpeedTime / movingTime, 1) : 0,
    band_stopped: pyround(bandS.stopped / 60, 1),
    band_local: pyround(bandS.local / 60, 1),
    band_surface: pyround(bandS.surface / 60, 1),
    band_arterial: pyround(bandS.arterial / 60, 1),
    band_highway: pyround(bandS.highway / 60, 1),
    hwy_min: pyround(hwyTime / 60, 1),
    hwy_avg_mph: hwyTime ? pyround(hwySpeedTime / hwyTime, 1) : null,
    hwy_median_mph: hwySpeeds.length ? pyround(median(hwySpeeds), 1) : null,
    hwy_share_pct: movingTime ? Math.round((100 * hwyTime) / movingTime) : 0,
    path: seg.map((p) => [pyround(p.lat, 5), pyround(p.lon, 5)]),
    avg_rpm: rpms.length ? pyround(avg(rpms)) : null,
    max_rpm: rpms.length ? Math.max(...rpms) : null,
    avg_load: loads.length ? pyround(avg(loads), 1) : null,
    max_coolant_c: coolants.length ? Math.max(...coolants) : null,
    min_voltage: volts.length ? Math.min(...volts) : null,
    fuel_gal: fuelGal ? pyround(fuelGal, 3) : null,
    mpg: fuelGal ? pyround((dist * KM_TO_MI) / fuelGal, 1) : null,
    start_fuel_pct: fuels.length ? settled(fuelPts, true) : null,
    end_fuel_pct: fuels.length ? settled(fuelPts, false) : null,
    has_obd: rpms.length || coolants.length || volts.length || fuels.length || fuelGal ? 1 : 0,
    layover_min: layoverS ? pyround(layoverS / 60, 4) : 0.0,
    stops,
    move_start_ts: pyround(moveStart, 2),
    move_end_ts: pyround(moveEnd, 2),
    moving_span_min: pyround((moveEnd - moveStart) / 60.0, 2),
    // not a stored column: segmentFixes projects it into `hidden` unless the user's
    // own hidden override says otherwise
    auto_hidden: autoHidden,
  }
}

// ---- tracking-coverage gaps: REMOVED, deliberately -------------------------------
// `coverageGaps(fixes)` returned the stretches where no fix landed, and it was documented as
// meaning the logger wasn't running ("it heartbeats every ~60s even parked, so a silence means
// the service died"). That was never true of this codebase. The only thing that ever writes a
// fix is the FusedLocationProvider callback, so a parked car produces exactly the same silence
// as a dead tracker — and every feature built on this told the user their tracker had failed
// each time they sat in a driveway for an hour.
//
// Nothing computes gaps from the fix stream any more. The tracker records its own outages
// instead (drivetime-android `Health.kt` → lib/health.js), so "the logger was down" is a fact it
// states rather than an inference from its own absence. If you find yourself wanting this
// function back, you are about to rebuild the bug: read `downtimeFor()` instead.

// ---- speed/engine series (mirror detail.series_from_fixes) ----------------------
// Downsample a drive's fixes to ~`points` plot points for the drive-detail speed chart +
// map heatmap. The PHONE computes this from its own fixes (phone-primary: it never needs
// the server to render its own drive's chart). Same shape /api/trips/{id}/series returns,
// minus DEM elevation (a network lookup). Pure.
export function seriesFromFixes(fixes, points = 150) {
  if (!fixes.length) return []
  const t0 = fixes[0].ts
  const out = fixes.map((f, i) => {
    let mph = g(f, 'speed_mph')
    if (mph == null && i > 0) mph = speedBetween(fixes[i - 1], f)
    return {
      t: pyround((f.ts - t0) / 60, 2),
      mph: mph != null ? pyround(mph, 1) : null,
      rpm: g(f, 'rpm'), coolant: g(f, 'coolant_c'),
      load: g(f, 'engine_load') != null ? pyround(f.engine_load, 1) : null,
      throttle: g(f, 'throttle') != null ? pyround(f.throttle, 1) : null,
      fuel_lph: g(f, 'fuel_lph') != null ? pyround(f.fuel_lph, 1) : null,
      fuel_level: g(f, 'fuel_level'), volt: g(f, 'voltage'),
      lat: pyround(f.lat, 5), lon: pyround(f.lon, 5),
    }
  })
  if (out.length > points) {
    const step = (out.length - 1) / (points - 1)
    return Array.from({ length: points }, (_, k) => out[Math.min(out.length - 1, Math.round(k * step))])
  }
  return out
}

// Is this segment a half the user explicitly cut? (Its edge sits by a recorded split
// ts.) Such a half is a trip because the user said so — the min-size gate must not
// silently discard it. Mirrors detail._near_split.
function nearSplit(seg, splits) {
  const a = seg[0].ts
  const b = seg[seg.length - 1].ts
  for (const s of splits) {
    if ((s - b >= 0 && s - b <= SPLIT_EXEMPT_S) || (a - s >= 0 && a - s <= SPLIT_EXEMPT_S)) return true
  }
  return false
}

// ---- public API ----------------------------------------------------------------
// segmentFixes(fixes, {splits, merges, hidden, bridges}) → detail_trips rows (same shape
// the server stores). `fixes` are {ts,lat,lon,speed_mph, ...obd} sorted by ts. merges is
// a set/array of merge right_ts; splits a list of user split ts; bridges the logger's own
// recorded outages (inferred ones are added here). `hidden` is the user's hide/unhide
// OVERRIDE overlay: entries of {start_ts, state} (state 1=hidden, 0=visible — a bare ts
// still reads as state 1); a drive with no override keeps its own auto_hidden default.
// Mirrors detail.rebuild_detail_trips minus the SQL.
export function segmentFixes(fixes, { splits = [], merges = [], hidden = [], bridges = [] } = {}) {
  const mergeSet = merges instanceof Set ? merges : new Set(merges)
  const hiddenMap = new Map(
    [...hidden].map((h) => (typeof h === 'object' ? [h.start_ts, h.state ?? 1] : [h, 1])))
  const allBridges = [...inferBridges(fixes), ...(bridges || [])]
  const items = applyMerges(segmentDrives(fixes, splits, allBridges), mergeSet)
  const trips = []
  for (const item of items) {
    const row = computeTrip(item, !nearSplit(item.fixes, splits))
    if (row == null) continue
    const auto = row.auto_hidden
    delete row.auto_hidden
    row.hidden = hiddenMap.has(item.fixes[0].ts) ? hiddenMap.get(item.fixes[0].ts) : auto
    trips.push(row)
  }
  return trips
}
