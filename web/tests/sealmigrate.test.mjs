// Upgrading a phone that already holds a year of fixes.
//
// Sealing bounds the rebuild window, but the floor is stored in `meta` and an existing phone
// has none. Defaulting it to 0 would make the FIRST rebuild after the upgrade segment the whole
// buffer — the exact multi-second, gigabyte-heap pass sealing exists to prevent, run once on
// every user's phone, on a device that has never survived it. (An ARM WebView would OOM.)
//
// `getFloor()` avoids it: the replica already holds a `_local` row per drive the phone ever
// segmented, so the initial floor is derived from those rows instead of from the fixes.
//
// Run: `node tests/sealmigrate.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { rebuildLocal, computeLocalTrips, getFloor, WINDOW_DAYS, FIX_KEEP_DAYS } from '../src/lib/localseg.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const DAY = 86400
const T0 = 1700000000
const DAYS = 90

function drive(startTs, n = 400) {
  const out = []
  let lat = 40
  let lon = -75
  for (let i = 0; i < n; i++) {
    lat += 0.00014
    lon += 0.00009
    out.push({ ts: startTs + i, lat, lon, speed_mph: 35, source: 'phone' })
  }
  return out
}
const dayStart = (d) => T0 + d * DAY + 8 * 3600
const ALL = Array.from({ length: DAYS }, (_, d) => drive(dayStart(d))).flat()

console.log('seal: upgrading a phone that already has a full fix buffer')

await t('the first rebuild after upgrade seals from the rows, not by re-segmenting everything', async () => {
  // The state the OLD code leaves behind: a full fix buffer, a `_local` row per drive, and no
  // `fixes_floor` in meta (the key did not exist).
  await idb.putMany('fixes', ALL)
  const prior = computeLocalTrips(ALL)
  assert.equal(prior.length, DAYS, 'fixture sanity')
  await idb.replaceLocalDetailTrips(prior)
  assert.equal(await idb.getMeta('fixes_floor', null), null, 'no stored floor, as on an upgrade')

  const floor = await getFloor()
  assert.ok(floor >= dayStart(DAYS - 1 - WINDOW_DAYS),
    `initial floor ${floor} should sit within the last ${WINDOW_DAYS} days, not at 0`)

  // The first rebuild after an upgrade also runs the one-shot seg-algo migration, which
  // re-derives the drives still inside the FIX_KEEP_DAYS retention horizon (so sealed
  // rows pick up new segmentation rules) — but never the whole legacy buffer.
  const n = await rebuildLocal()
  assert.ok(n > 0 && n <= FIX_KEEP_DAYS + 2,
    `first rebuild re-derived ${n} drives; it must not re-segment all ${DAYS}`)

  const rows = (await idb.getAll('detail_trips')).filter((r) => r._local)
  assert.equal(rows.length, DAYS, 'and every previously-segmented drive survived the upgrade')
})

await t('a replica with no local rows (server-only) starts at floor 0', async () => {
  await idb.setMeta('fixes_floor', null)
  for (const r of await idb.getAll('detail_trips')) await idb.del('detail_trips', r.id)
  for (const f of await idb.getAll('fixes')) await idb.del('fixes', f.ts)
  // getMeta returns the stored `null`, which must not be mistaken for "already sealed".
  assert.equal(await getFloor(), 0, 'nothing to seal against → the whole (empty) buffer')
})
