// vehicles.js: resolving the native BT/VIN event stream onto cars.
//
// This is the file that decides WHICH CAR made a drive, and it has one hard job: a car has two
// identities (its Bluetooth, and the VIN its OBD adapter reads) that arrive as SEPARATE events,
// minutes apart, and it must not conclude they are two cars. It used to: pairing a car by
// Bluetooth and then plugging in an OBD reader silently created a duplicate.
//
// The adapter is also a physical object that moves between cars, so the VIN event carries the
// MAC of the reader that produced it — the VIN says which car, the MAC says which reader.
//
// api.js is a static ESM import inside vehicles.js/sync.js, so it's swapped with a loader hook,
// the same trick markers.test.mjs / outbox.test.mjs use.
//
// Run: `node tests/vehicles.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import { register } from 'node:module'

globalThis.__api = new Proxy({}, { get: () => () => Promise.resolve({ ok: true }) })
globalThis.__get = () => Promise.reject(new Error('offline'))
globalThis.__hasServer = () => false
register(
  'data:text/javascript,' +
    encodeURIComponent(`
  export async function resolve(spec, ctx, next){
    const r = await next(spec, ctx);
    if (r.url.endsWith('/lib/api.js')) return { ...r, url:'mock:api', format:'module', shortCircuit:true };
    return r;
  }
  export async function load(url, ctx, next){
    if (url === 'mock:api') return { format:'module', shortCircuit:true,
      source:'export const api = globalThis.__api; export const get = globalThis.__get; export const hasServer = () => globalThis.__hasServer(); export const syncPullEnabled = () => hasServer();' };
    return next(url, ctx);
  }`),
  import.meta.url,
)

// The native shell, faked: a vehicle-event buffer the drain pulls from, inclusive of `since`
// exactly like WebVehicleBuffer.selectSince.
let EVENTS = []
globalThis.window = globalThis
globalThis.DrivetimeNative = {
  pullVehicles: (since) => JSON.stringify(EVENTS.filter((e) => e.ts >= since)),
  getSettings: () => '{}',
}
window.DrivetimeNative = globalThis.DrivetimeNative

const idb = await import('../src/lib/idb.js')
const { drainNativeVehicles, loadVehicles, createVehicle, macList } =
  await import('../src/lib/vehicles.js')

const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }

// Recent, deliberately: an event whose drive never materialises is abandoned once it ages past
// UNRESOLVED_TTL_S, so a fixture pinned to 2023 would exercise the give-up path instead of the
// hold-the-cursor one (scenario 5). "An hour ago" is what a real drain sees.
const T0 = Math.floor(Date.now() / 1000) - 3600
const CAR_BT = 'AA:BB:CC:11:22:33'
const VAN_BT = 'DD:EE:FF:44:55:66'
const DONGLE = '11:22:33:AA:BB:CC'
const VIN_CAR = '1KNDJ23456789ABCD'
const VIN_VAN = '2FTRX18L1XCA9876'

/** A segmented drive spanning [from, to]. */
const drive = (from, to) => ({ id: 'L' + from, start_ts: from, end_ts: to })

/** Reset the replica + event stream to a clean slate between scenarios. */
async function reset(drives = [drive(T0, T0 + 1800)]) {
  for (const store of ['vehicles', 'trip_vehicle', 'detail_trips', 'outbox']) {
    for (const r of await idb.getAll(store)) {
      await idb.del(store, r.id ?? r.start_ts ?? r.ts)
    }
  }
  await idb.setMeta('nativeVehicleTs', 0)
  for (const d of drives) await idb.put('detail_trips', d)
  EVENTS = []
}
const stampOf = async (startTs) => (await idb.get('trip_vehicle', startTs))?.vehicle_id ?? null

// ── 1. THE BUG: a VIN joins the car its Bluetooth already identified ────────────────────────
// The logger stamps the car's BT when the head unit connects, then upgrades the key to the VIN
// when the dongle answers. Two events, ONE car.
{
  await reset()
  const kia = await createVehicle({ name: 'Kia', bt_macs: [CAR_BT] })
  EVENTS = [
    { ts: T0 + 10, kind: 'vehicle', key: CAR_BT },
    { ts: T0 + 90, kind: 'vehicle', key: VIN_CAR },
  ]
  await drainNativeVehicles()

  const list = await loadVehicles()
  ok(list.length === 1, `BT+VIN in one drive must stay ONE car, got ${list.length}`)
  ok(list[0]?.id === kia.id, 'the surviving car is the one the user named, not a new row')
  ok(list[0]?.vin === VIN_CAR, `the Bluetooth-matched car learns the VIN, got ${list[0]?.vin}`)
  ok((await stampOf(T0)) === kia.id, 'the drive is stamped with that car')
}

// ── 2. A VIN with no Bluetooth-identified car to join registers a new one ───────────────────
{
  await reset()
  EVENTS = [{ ts: T0 + 90, kind: 'vehicle', key: VIN_VAN }]
  await drainNativeVehicles()

  const list = await loadVehicles()
  ok(list.length === 1, 'an unseen VIN with nothing to join registers a car')
  ok(list[0]?.vin === VIN_VAN, 'registered under its VIN')
  ok((await stampOf(T0)) === list[0]?.id, 'and the drive is stamped with it')
}

// ── 3. The dongle MOVES to another registered car ───────────────────────────────────────────
// Unplugged from the Kia, plugged into the van. The van's Bluetooth identifies the drive; the
// VIN that comes back is the van's. The adapter must follow the dongle, not stay on the Kia.
{
  await reset()
  const kia = await createVehicle({
    name: 'Kia', bt_macs: [CAR_BT], vin: VIN_CAR, obd_mac: DONGLE, obd_name: 'OBDII',
  })
  const van = await createVehicle({ name: 'Van', bt_macs: [VAN_BT] })
  EVENTS = [
    { ts: T0 + 10, kind: 'vehicle', key: VAN_BT },
    { ts: T0 + 90, kind: 'vehicle', key: VIN_VAN, obd: DONGLE },
  ]
  await drainNativeVehicles()

  const list = await loadVehicles()
  const k = list.find((v) => v.id === kia.id)
  const v = list.find((v) => v.id === van.id)
  ok(list.length === 2, `moving the dongle must not invent a car, got ${list.length}`)
  ok(v?.vin === VIN_VAN, 'the van learns its VIN')
  ok(v?.obd_mac === DONGLE, 'the adapter is now on the van')
  ok(v?.obd_name === 'OBDII', "and keeps the adapter's name — that name is the reader's, not the car's")
  ok(!k?.obd_mac, 'the Kia no longer claims an adapter it does not have')
  ok(k?.vin === VIN_CAR, "the Kia keeps its own VIN")
  ok((await stampOf(T0)) === van.id, 'the drive is stamped with the van')
}

// ── 4. The dongle moves into an UNREGISTERED car ────────────────────────────────────────────
// Nothing identifies the new car but the VIN the reader hands back — a different VIN means a
// different car, so register it, and the adapter goes with it.
{
  await reset()
  const kia = await createVehicle({
    name: 'Kia', bt_macs: [CAR_BT], vin: VIN_CAR, obd_mac: DONGLE, obd_name: 'OBDII',
  })
  EVENTS = [{ ts: T0 + 90, kind: 'vehicle', key: VIN_VAN, obd: DONGLE }]
  await drainNativeVehicles()

  const list = await loadVehicles()
  const fresh = list.find((v) => v.id !== kia.id)
  const k = list.find((v) => v.id === kia.id)
  ok(list.length === 2, `a different VIN is a different car, got ${list.length}`)
  ok(fresh?.vin === VIN_VAN, 'the new car is registered under the VIN that was read')
  ok(fresh?.obd_mac === DONGLE, 'the adapter moved to it')
  ok(!k?.obd_mac, 'and off the Kia')
  ok((await stampOf(T0)) === fresh?.id, 'the drive is stamped with the new car')
}

// ── 5. An event whose drive is not segmented yet is NOT dropped ─────────────────────────────
// pullVehicles(since) is inclusive, so the cursor is "the oldest event still owed a home". It
// used to jump to the newest event seen, which threw away any event that arrived before its
// drive existed — including, on a fresh drive, the BT MAC the VIN needed in order to find its
// car. That is the bug in scenario 1, one tick earlier.
{
  await reset([]) // no drives segmented yet
  const kia = await createVehicle({ name: 'Kia', bt_macs: [CAR_BT] })
  EVENTS = [
    { ts: T0 + 10, kind: 'vehicle', key: CAR_BT },
    { ts: T0 + 90, kind: 'vehicle', key: VIN_CAR },
  ]
  ok((await drainNativeVehicles()) === 0, 'nothing to stamp before the drive exists')
  ok((await idb.getMeta('nativeVehicleTs', 0)) <= T0 + 10,
    'the cursor holds at the oldest unplaced event instead of consuming the stream')

  // …the drive segments, and the next tick finds both events still there.
  await idb.put('detail_trips', drive(T0, T0 + 1800))
  await drainNativeVehicles()

  const list = await loadVehicles()
  ok(list.length === 1, `the held BT event still pairs the VIN to its car, got ${list.length}`)
  ok(list[0]?.vin === VIN_CAR, 'the car learns the VIN on the later tick')
  ok((await stampOf(T0)) === kia.id, 'and the drive is stamped')
}

// ── 6. Re-draining is idempotent ────────────────────────────────────────────────────────────
{
  await reset()
  await createVehicle({ name: 'Kia', bt_macs: [CAR_BT] })
  EVENTS = [
    { ts: T0 + 10, kind: 'vehicle', key: CAR_BT },
    { ts: T0 + 90, kind: 'vehicle', key: VIN_CAR },
  ]
  await drainNativeVehicles()
  const again = await drainNativeVehicles()
  const list = await loadVehicles()
  ok(again === 0, 're-draining the same events stamps nothing new')
  ok(list.length === 1, 'and does not clone the car')
  ok(macList(list[0]).length === 1, 'nor duplicate its Bluetooth')
}

if (fails.length) {
  console.error('❌ vehicles\n' + fails.map((f) => '  - ' + f).join('\n'))
  process.exit(1)
}
console.log('✅ vehicles: a VIN joins the car its Bluetooth identified (never clones it), a moved dongle follows the car it is in, an unplaced event holds the cursor')
