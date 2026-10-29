// The app has to feel live: a drive that ends, a delta that lands, a tag whose rate you just
// edited must all reach a mounted Drives/Mileage without the user pulling to refresh.
//
// Every one of those repaints is driven by ONE signal — `bumpDrives()` — and the whole design
// rests on two contracts that nothing else enforces. Both are tested here, because breaking
// either is silent and expensive:
//
//   1. CHANGE DETECTION IS HONEST. sync.js bumps at the end of a tick only when the tick actually
//      changed something a list renders, and it learns that from two return values: what
//      `applyDelta` wrote, and whether `rebuildLocal` re-segmented (`-1` = skipped, nothing moved).
//      Both used to be discarded. If either starts reporting "changed" unconditionally, the app
//      does NOT merely repaint too often — the views' bump handler re-reads, and a tick that always
//      claims change plus a repaint that re-syncs is an infinite sync loop. The guard is that
//      `changed` is derived from CONTENT, so a quiet tick is provably quiet.
//
//   2. BUMPS COALESCE. One user action legitimately bumps several times (`resetDrives` is two
//      writes; an undo restores each prior-state group separately). Each bump costs a mounted
//      Drives *and* Mileage a full replica re-read, so an un-coalesced undo is four of those.
//
// Run: `node tests/liveness.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { rebuildLocal, appendFixes } from '../src/lib/localseg.js'
import { drivesRev, bumpDrives } from '../src/lib/stores.js'

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

const read = (store) => new Promise((res) => { const u = store.subscribe(res); u() })
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms))

console.log('liveness: the lists learn that the data moved — without a pull-to-refresh')

// ── 1. applyDelta reports what it wrote ───────────────────────────────────────────────────────
// It returned void, so a pull that landed another device's drives told sync.js nothing and the
// open list stayed on its snapshot.
await t('applyDelta returns the tables it wrote, so a pull can say whether a list must repaint', async () => {
  const wrote = await idb.applyDelta({
    detail_trips: [{ id: 1, start_ts: 1000, end_ts: 2000, distance_km: 5 }],
    mileage_tags: [{ id: 7, name: 'Business', rate: 0.67 }],
  })
  assert.ok(wrote.includes('detail_trips'), 'a drive landed and applyDelta did not say so')
  assert.ok(wrote.includes('mileage_tags'), 'a tag landed and applyDelta did not say so')
})

await t('an empty delta reports NOTHING written — the tick stays quiet and the loop cannot start', async () => {
  const wrote = await idb.applyDelta({})
  assert.deepEqual(wrote, [], 'an empty pull must not claim it changed something')
  // The realistic quiet tick: the server answers with the tables, all empty.
  const wrote2 = await idb.applyDelta({ detail_trips: [], trip_purpose: [] })
  assert.deepEqual(wrote2, [], 'a delta of empty tables must not claim it changed something')
})

// ── 2. rebuildLocal's `-1` is the other half of the guard ─────────────────────────────────────
// sync.js reads `n !== -1` as "the drive list moved". If a no-op rebuild ever stopped returning
// -1, every tick would bump, every bump would repaint, and (before the views were split into
// repaint-vs-fetch) every repaint would sync again.
await t("a rebuild with no new fixes returns -1 — 'nothing moved', the signal that stops the loop", async () => {
  const fixes = []
  for (let ts = 10_000; ts <= 11_200; ts += 10) fixes.push({ ts, lat: 42 + ts / 1e6, lon: -72, speed_mph: 45 })
  await appendFixes(fixes)

  const first = await rebuildLocal()
  assert.notEqual(first, -1, 'a rebuild over brand-new fixes must actually segment them')

  // Same fixes, nothing touched: the content fingerprint is unchanged, so the rebuild is skipped.
  const second = await rebuildLocal()
  assert.equal(second, -1, 'a rebuild that changed nothing must report -1, or every tick bumps forever')
})

// ── 3. bumps coalesce ─────────────────────────────────────────────────────────────────────────
await t('a burst of bumps repaints the lists ONCE (an undo is several writes, not several repaints)', async () => {
  const before = await read(drivesRev)
  bumpDrives(); bumpDrives(); bumpDrives(); bumpDrives()
  await settle()
  const after = await read(drivesRev)
  assert.equal(after, before + 1, `4 bumps in one action must coalesce to 1 repaint, got ${after - before}`)
})

await t('a later, separate change still repaints — coalescing must not swallow it', async () => {
  const before = await read(drivesRev)
  bumpDrives()
  await settle()
  bumpDrives()
  await settle()
  const after = await read(drivesRev)
  assert.equal(after, before + 2, 'two distinct changes must produce two repaints')
})

await settle()
console.log('✅ liveness: change detection is content-derived (no sync loop) and bumps coalesce')
