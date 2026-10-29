// Gas-stop merge suggestions, computed ON THE DEVICE (NOTIFICATIONS.md P2).
//
// A byte-for-byte port of `backend/detail.py:merge_suggestions`. Until now this was the one
// remaining suggestion the phone had to ASK the server for — a GET that simply returned
// nothing offline, so a standalone install never saw a gas-stop split at all. The rules are
// small and read only a drive's two path endpoints, so there is no reason for them to live
// on a server: this makes them work with no server, and gives the app one code path.
//
// Parity notes, since this must not drift from the Python:
//   - the server reads only `pts[0]` / `pts[-1]`, so `pathEnds()` (which slices the two ends
//     out of the path JSON without parsing the thousands of points between) is EXACT, not an
//     approximation. A one-point path yields [first], and first is then both ends — the same
//     degenerate case Python hits.
//   - drives are walked newest-first in adjacent pairs, exactly like the Python's
//     `zip(rows, rows[1:])` over a `start_ts DESC` query.
//   - a pair is keyed by the LATER leg's start_ts (`right_ts`) — the same stable boundary a
//     merge uses — so a dismissal survives the fixes→trips rebuild even though trip ids don't.
import { haversineKm } from './segment.js'
import { pathEnds } from './localmileage.js'
import { dedupPreferLocal } from './localseg.js'
import * as idb from './idb.js'

/**
 * Adjacent drives that look like one trip split by a quick gas/errand stop.
 *
 * A pair qualifies when the stop is SHORT (min..max minutes), the next leg resumes at the
 * SAME spot the previous one ended (you didn't drive off and come back), and you continued
 * ONWARD (the second leg ends well away from where the first began — not an out-and-back,
 * which is a real visit, not a fuel stop).
 *
 * @param drives    detail_trips rows, ALREADY deduped/unhidden, sorted start_ts DESC.
 * @param dismissed a Set of dismissed `right_ts` values (suggest_dismissed).
 */
export function computeMergeSuggestions(drives, dismissed = new Set(),
  { minGapMin = 4.0, maxGapMin = 15.0, sameKm = 0.5, progressKm = 1.5 } = {}) {
  const out = []
  for (let i = 0; i + 1 < drives.length; i++) {
    const later = drives[i]        // DESC: drives[i] is later than drives[i + 1]
    const earlier = drives[i + 1]
    const ePts = pathEnds(earlier.path)
    const lPts = pathEnds(later.path)
    if (!ePts.length || !lPts.length) continue

    const left_ts = earlier.end_ts
    const right_ts = later.start_ts
    if (dismissed.has(right_ts)) continue

    const gap = (later.start_ts - earlier.end_ts) / 60
    if (gap < minGapMin || gap > maxGapMin) continue

    const aEnd = ePts[ePts.length - 1]
    const bStart = lPts[0]
    const aStart = ePts[0]
    const bEnd = lPts[lPts.length - 1]
    // the stop must be ONE place
    if (haversineKm(aEnd[0], aEnd[1], bStart[0], bStart[1]) > sameKm) continue
    // round trip → a real visit, not gas
    if (haversineKm(aStart[0], aStart[1], bEnd[0], bEnd[1]) < progressKm) continue

    out.push({
      earlier_id: earlier.id, later_id: later.id,
      left_ts, right_ts,
      start_local: earlier.start_local,
      gap_min: Math.round(gap * 10) / 10,
      lat: Math.round(aEnd[0] * 1e5) / 1e5,
      lon: Math.round(aEnd[1] * 1e5) / 1e5,
    })
  }
  return out
}

/** The IDB wrapper: the same answer the server's /api/trips/merge_suggestions gives, read
 *  entirely off disk. Prefers the phone's own drives over server-synced duplicates, drops
 *  hidden drives, newest first — mirroring the Python's `WHERE hidden=0 ORDER BY start_ts
 *  DESC LIMIT ?`. `suggest_dismissed` already replicates to the device, so a dismissal made
 *  on the web client is honoured here without a round trip. */
export async function mergeSuggestionsLocal({ limit = 200 } = {}) {
  const [rows, dismissedRows] = await Promise.all([
    idb.getAll('detail_trips'),
    idb.getAll('suggest_dismissed'),
  ])
  const drives = dedupPreferLocal(rows)
    .filter((d) => !d.hidden)
    .sort((a, b) => b.start_ts - a.start_ts)
    .slice(0, limit)
  return computeMergeSuggestions(drives, new Set(dismissedRows.map((r) => r.right_ts)))
}
