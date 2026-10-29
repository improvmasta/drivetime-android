// The active-drive bar's clock belongs to the LOGGER, not to the bar. The logger has been
// running since the drive started; the bar exists only from whenever the app was opened. So
// opening the app 30 minutes into a drive must show 30 minutes and the miles already driven —
// not a fresh zero, which is what it did before `drive_started_at` came over the bridge.
//
// Drives the REAL live.js against a mocked DrivetimeNative + a real IndexedDB.
// Run: `node tests/live.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'

globalThis.window = globalThis

const NOW_S = Math.round(Date.now() / 1000)
const DRIVE_START = NOW_S - 1800 // the drive began 30 minutes ago

// The logger buffered a fix a minute for the whole drive, ~1 mile apart (0.0145° lat ≈ 1 mi).
const BUFFER = []
for (let i = 0; i <= 30; i++) {
  BUFFER.push({ ts: DRIVE_START + i * 60, lat: 40 + i * 0.0145, lon: -83.2, speed_mph: 60 })
}
// Plus an old fix from a drive that ended yesterday — it must not count toward this drive.
BUFFER.unshift({ ts: DRIVE_START - 86400, lat: 30, lon: -90, speed_mph: 55 })

let live = {
  driving: true,
  drive_started_at: DRIVE_START,
  speed_mph: 61,
  lat: 40.435,
  lon: -83.2,
  reason: 'car BT',
}
globalThis.DrivetimeNative = {
  standalone: () => true,
  liveState: () => JSON.stringify(live),
  pullFixes: (since) => JSON.stringify(BUFFER.filter((f) => f.ts > since)),
}

const idb = await import('../src/lib/idb.js')
const { activeDrive, startLive, addMarker, refresh } = await import('../src/lib/live.js')

const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }
const read = () => { let v; activeDrive.subscribe((x) => (v = x))(); return v }
/** Poll the logger now instead of waiting out the 3s interval, then let the store settle. */
const settle = async () => { await refresh(); for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 2)) }

// 1. Open the app mid-drive: the bar reports the WHOLE drive, from the logger's start.
startLive()
await settle()
let d = read()
ok(d != null, 'a drive in progress should produce active-drive state')
ok(d.startedTs === DRIVE_START, `startedTs should be the logger's start, got ${d?.startedTs}`)
ok(Math.abs(d.elapsedS - 1800) < 30, `elapsed should be ~1800s (the real drive), got ${d?.elapsedS}`)
ok(d.miles > 25 && d.miles < 35, `miles should cover the whole drive (~30), got ${d?.miles}`)
ok(d.speedMph === 61, `speed comes straight off the bridge, got ${d?.speedMph}`)
ok(d.markers === 0 && d.sinceMarkerS === null, 'a fresh drive has no markers')
ok(!('rpm' in d), 'rpm is gone from the bar state')

// 2. Marking stamps the phone's current place + time against THIS drive.
ok((await addMarker()) === true, 'addMarker should succeed mid-drive')
await settle()
d = read()
ok(d.markers === 1, `one marker after marking, got ${d?.markers}`)
ok(d.sinceMarkerS != null && d.sinceMarkerS < 30, `time since the marker starts near 0, got ${d?.sinceMarkerS}`)
const marks = await idb.getAll('markers')
ok(marks.length === 1 && marks[0].lat === 40.435, 'the marker holds the live position')
// A marker is a point in TIME, not a foreign key onto a drive (MARKERS.md §1): it carries a
// uuid + a `ts` inside the drive, and never the drive's own start.
ok(typeof marks[0].id === 'string' && marks[0].id.length > 8, 'the marker carries a client uuid')
ok(marks[0].ts >= DRIVE_START && marks[0].ts <= NOW_S + 2, 'the marker sits inside the drive')
ok(Number.isInteger(marks[0].ts), 'ts is whole seconds — the uuid, not ts, carries uniqueness')
ok(!('drive_ts' in marks[0]), 'no drive_ts: the drive that spans the marker owns it')
ok(marks[0].origin === 'live', 'stamped while driving')

// 3. A second marker in the SAME second as the first: the uuid keeps them apart, where the
// old `ts` primary key would have silently overwritten one with the other.
await addMarker()
await settle()
d = read()
ok(d.markers === 2, `two markers now, got ${d?.markers}`)
ok((await idb.getAll('markers')).length === 2, 'two marks in one second are two rows')

// 4. A marker outside the drive's window never leaks into its count.
await idb.put('markers', {
  id: 'old-drive-marker', ts: DRIVE_START - 86400, lat: 30, lon: -90, origin: 'live',
})
await settle()
ok(read().markers === 2, 'markers from a different drive are not counted')

// 5. The drive ends → no bar, and marking is refused.
live = { driving: false, drive_started_at: 0 }
await settle()
ok(read() === null, 'no drive → no active-drive state')
ok((await addMarker()) === false, 'you cannot mark when no drive is in progress')

// 6. An OLD shell (no drive_started_at) still works: the drive dates from first sighting.
live = { driving: true, speed_mph: 40, lat: 40, lon: -83 }
await settle()
d = read()
ok(d != null && d.elapsedS < 30, `legacy bridge falls back to first-sighting, got ${d?.elapsedS}`)

// Everything above ran WITHOUT a native mark path — i.e. a browser, or a shell older than the
// APK that carries it. Marking still worked, straight into IndexedDB. That fallback matters:
// the web bundle ships ahead of the APK, so for one release the new SPA runs on the old logger.

// ---- 7. A shell WITH the native mark path (MARKERS.md §6) ----
// The notification, Android Auto and the bar must all be one writer, or "since #N" disagrees
// between the two surfaces the driver checks against each other. So the bar's Mark button
// dispatches into the service and the marker comes back through the buffer.
// A clean slate: the marks above belong to the earlier drive, and this one's window spans them.
for (const m of await idb.getAll('markers')) await idb.del('markers', m.id)
const NATIVE_BUF = []
const D2 = NOW_S - 60
globalThis.DrivetimeNative.mark = () => {
  NATIVE_BUF.push({ id: 'nat-1', ts: NOW_S - 5, lat: 40.9, lon: -83.9, origin: 'live' })
  return true
}
globalThis.DrivetimeNative.pullMarkers = (since) =>
  JSON.stringify(NATIVE_BUF.filter((m) => m.ts >= since))
// The logger also reports the drive's running distance now — the bar reads it instead of
// re-summing haversine over the whole fix buffer every tick.
live = { driving: true, drive_started_at: D2, speed_mph: 50, lat: 40.9, lon: -83.9, drive_meters: 8046.72 }
await settle()
d = read()
ok(Math.abs(d.miles - 5.0) < 0.05, `miles come straight off LiveState (5.0), got ${d?.miles}`)
ok(d.markers === 0, 'the new drive starts with no markers')

ok((await addMarker()) === true, 'the native mark path reports success')
await settle()
const nat = (await idb.getAll('markers')).find((m) => m.id === 'nat-1')
ok(nat != null, "the native marker is adopted under NATIVE's uuid, not a fresh one")
ok(nat?.lat === 40.9 && nat?.ts === NOW_S - 5, 'with native\'s place and time')
ok(read().markers === 1, 'and the bar counts it')

// The crash-between-append-and-drain case: re-pulling must re-deliver, never duplicate.
// (The buffer's cursor is at-or-after, because two marks can share a second.)
await idb.setMeta('nativeMarkerTs', 0)
const { drainNativeMarkers } = await import('../src/lib/sync.js')
ok((await drainNativeMarkers()) === 0, 'a re-pull adopts nothing new')
ok((await idb.getAll('markers')).filter((m) => m.id === 'nat-1').length === 1,
  'the marker exists exactly once — the pull is idempotent on native\'s id')

// A shell whose logger is not driving refuses the mark rather than writing it into no drive.
globalThis.DrivetimeNative.mark = () => false
ok((await addMarker()) === false, 'a refused native mark is reported as a failure, not faked')

// ── isLiveRow: OVERLAP with the live window, not start-proximity ───────────────────────────
// A segmented copy of the live drive can START minutes before the logger's motion-onset (a
// server row with a walk head, a mid-drive partial) — it must fold into the live pill, not
// render as a second slowly-updating drive with the same stats.
{
  const { isLiveRow } = await import('../src/lib/live.js')
  const lv = { startedTs: NOW_S - 600 } // live drive began 10 min ago
  ok(isLiveRow({ start_ts: NOW_S - 550, end_ts: NOW_S - 60 }, lv, NOW_S),
    'a row starting inside the live window is the live drive (old behavior kept)')
  ok(isLiveRow({ start_ts: NOW_S - 1000, end_ts: NOW_S - 120 }, lv, NOW_S),
    'a row starting BEFORE the logger start but reaching into the live window is the live drive')
  ok(!isLiveRow({ start_ts: NOW_S - 3000, end_ts: NOW_S - 1500 }, lv, NOW_S),
    'a drive that started and ended before the live window is a previous drive')
  ok(!isLiveRow({ start_ts: NOW_S + 60, end_ts: null }, lv, NOW_S),
    'a row from the future is not the live drive')
}

if (fails.length) {
  console.error('❌ live active-drive failures:')
  for (const f of fails) console.error('   ' + f)
  process.exit(1)
}
console.log('✅ live: the bar anchors to the logger\'s drive start (open mid-drive → whole drive), markers stamp place+time and resolve to the drive spanning them')
process.exit(0)
