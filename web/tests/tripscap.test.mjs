// recentTripsLocal's cap must never be able to lie about how many drives you have.
//
// The bug this locks out: the Drives list asked for `limit: 300` and rendered the answer as the
// whole period. On "All time" with 800 drives that meant the list showed 300, said nothing, and
// silently disagreed with the totals strip above it — which was computed over all 800. The cap
// wasn't even buying anything: recentTripsLocal reads EVERY drive out of the replica before it
// slices, so the read costs the same with or without it. Only the rendering is expensive, so the
// cap belongs in the view (which can say "showing 300 of 812" and offer to lift it), not here.
//
// Run: `node tests/tripscap.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { recentTripsLocal } from '../src/lib/sync.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const DAY = 86400
// Anchored to NOW, not to a fixed epoch: recentTripsLocal's `days` window is measured against
// Date.now(), so a hardcoded BASE would drift out of the 7-day window below and fail the test on
// a calendar date rather than on a code change.
const BASE = Math.floor(Date.now() / 1000)

// 420 drives, one every 6 hours (≈105 days back), newest first — past the old 300 cap.
const N = 420
for (let i = 0; i < N; i++) {
  const start_ts = BASE - i * 6 * 3600
  await idb.put('detail_trips', {
    id: 1000 + i,
    start_ts,
    end_ts: start_ts + 1800,
    start_local: new Date(start_ts * 1000).toISOString().slice(0, 19),
    date: new Date(start_ts * 1000).toISOString().slice(0, 10),
    distance_km: 30,
    duration_min: 30,
    hidden: 0,
  })
}

console.log('tripscap: the drive list can always know how many drives it is not showing')

await t('the default cap still applies (every other caller depends on it)', async () => {
  const rows = await recentTripsLocal({})
  assert.equal(rows.length, 300, 'default limit is unchanged at 300')
})

await t('limit: null returns every drive — the view can now state the true total', async () => {
  const rows = await recentTripsLocal({ limit: null })
  assert.equal(rows.length, N, 'all 420 drives, not the newest 300')
  assert.ok(rows[0].start_ts > rows[rows.length - 1].start_ts, 'still newest-first')
})

await t('limit: 0 means "no cap", not "no drives"', async () => {
  // The nullish-coalescing version of this guard (`limit ?? Infinity`) hands 0 straight through
  // to .slice(0, 0) and returns an EMPTY list — a blank Drives page, from a falsy limit.
  const rows = await recentTripsLocal({ limit: 0 })
  assert.equal(rows.length, N, 'a falsy limit is not a zero-length list')
})

await t('a window still narrows the list, capped or not', async () => {
  const days = 7
  const rows = await recentTripsLocal({ limit: null, days })
  assert.ok(rows.length > 0 && rows.length < N, 'the 7-day window is a real subset')
  const cutoff = Date.now() / 1000 - days * DAY
  assert.ok(rows.every((r) => r.start_ts >= cutoff), 'and holds nothing older than the window')
})
