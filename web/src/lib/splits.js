// Where a user split sits, and which drives it made.
//
// A split is stored as one timestamp — the cut (`trip_splits.at_ts`) — never as a reference to
// either half, because the halves are re-derived by the segmenter and their ids don't survive it
// (same rule markers follow: MARKERS.md §1). So "is this drive one half of a split?" is answered
// geometrically, by looking for a cut sitting at one of its ends.
//
// It lives here, in its own module, because THREE places need the same answer and must not drift:
// the drive page (which offers Rejoin), and the Drives + Mileage lists (which mark an edited
// track). A row that shows the split mark has to be a row that offers Rejoin when you open it —
// two copies of this window would eventually disagree about that.

/** How far from a drive's boundary a cut still counts as its seam. The segmenter trims stopped
 *  fixes off both ends of a leg, so the cut and the boundary it produced are near, not equal.
 *  Keep in step with SPLIT_SEAM_S in backend/routers/trips_api.py. */
export const SPLIT_SEAM_S = 1800

/** Does a cut at `at` sit on one of this drive's seams? */
export function atSeam(d, at) {
  if (!d || d.start_ts == null || d.end_ts == null) return false
  return (
    (at >= d.end_ts && at <= d.end_ts + SPLIT_SEAM_S) ||
    (at >= d.start_ts - SPLIT_SEAM_S && at <= d.start_ts)
  )
}

/** Batched form for a whole list: hand it the `trip_splits` rows once, get back a predicate. */
export function splitSeamPredicate(splits = []) {
  const ats = splits.map((s) => s.at_ts).filter((t) => t != null)
  if (!ats.length) return () => false
  return (d) => ats.some((at) => atSeam(d, at))
}
