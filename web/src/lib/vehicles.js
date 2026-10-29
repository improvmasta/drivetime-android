// Multi-vehicle registry + the per-drive vehicle overlay (Phase 4). A vehicle is a car the
// user drives; it is identified in the field by any of its paired Bluetooth MACs and, once
// OBD connects, its VIN. The native logger stamps a `{ts, kind:'vehicle', key}` event when a
// car's BT connects (key = MAC, upgraded to VIN when OBD reads it); the SPA drains those
// events, resolves each to the drive that spans its `ts` and to a registry vehicle by `key`,
// and writes the `trip_vehicle` overlay (start_ts → vehicle_id) — never a foreign key, so a
// merge/split/rebuild can't orphan the stamp (same discipline as markers/purpose).
//
// Two halves, mirroring markers.js / tagrules.js:
//   1. Store CRUD (loadVehicles/createVehicle/updateVehicle/deleteVehicle) — offline-first,
//      client-minted uuid, two-way synced via the outbox.
//   2. The apply flow (setVehicleForDrive + drainNativeVehicles) — resolve native events and
//      stamp the overlay through the outbox so it syncs up like any other drive edit.
import * as idb from './idb.js'
import { uuid } from './idb.js'
import { api } from './api.js'
import { writeOrQueue, applyOptimistic } from './sync.js'
import { bumpDrives } from './stores.js'
import { vehicles as vehiclesStore } from './stores.js'

const nowS = () => Math.floor(Date.now() / 1000)

// bt_macs / bt_names live as JSON strings in the replica row (matching the server columns), so
// a down-synced row and a locally-written one have the same type. Readers use `macList`/`btNames`.
function jsonCol(v) {
  if (v == null) return null
  return typeof v === 'string' ? v : JSON.stringify(v)
}

/** A vehicle's BT MACs as an array, whatever the stored shape (JSON string, array, null). */
export function macList(v) {
  const raw = v?.bt_macs
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try { const a = JSON.parse(raw); return Array.isArray(a) ? a : [] } catch (e) { return [] }
  }
  return []
}

/** A vehicle's MAC→friendly-name map, whatever the stored shape (JSON string, object, null).
 *  Display only — the MAC stays the identity the logger matches on. */
export function btNames(v) {
  const raw = v?.bt_names
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try { const o = JSON.parse(raw); return o && typeof o === 'object' && !Array.isArray(o) ? o : {} }
    catch (e) { return {} }
  }
  return {}
}

/** The friendly name paired with a car-Bluetooth MAC, falling back to the MAC itself (a device
 *  paired before names were captured has no name — showing the MAC is better than nothing). */
export function btLabel(v, mac) {
  const name = (btNames(v)[String(mac || '').toUpperCase()] || '').trim()
  return name || mac
}

// ---- store CRUD (offline-first, mirrors tagrules.js) ----------------------

/** Every vehicle, ordered for display (by name, then id). */
export async function loadVehicles() {
  const rows = await idb.getAll('vehicles')
  return rows.sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id)))
}

/** Push the vehicle registry's device bindings to the native logger. Two pushes, because the
 *  logger uses them for different jobs:
 *
 *    setVehicleBtMacs — the UNION of every vehicle's car Bluetooth MACs, so its btReceiver
 *      treats any registered car's BT as a driving signal + can stamp which car connected.
 *    setVehicleObd    — each vehicle's OBD adapter, keyed by that vehicle's car BT MACs, so a
 *      two-car household dials the RIGHT dongle: the logger picks the adapter belonging to the
 *      car whose Bluetooth is connected, falling back to the only one configured.
 *
 *  The registry is the single authority for both — the old standalone "Car Bluetooth" and
 *  "OBD-II Adapter" settings are gone from the UI, and these pushes overwrite what they left
 *  behind. No-op in a plain browser (no bridge) or on a shell too old to have the method.
 *  Idempotent — safe to call on every CRUD and every sync tick. */
export async function syncVehiclesToNative(list) {
  const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
  if (!bridge) return
  const vehicles = list || (await loadVehicles())
  if (typeof bridge.setVehicleBtMacs === 'function') {
    const macs = [...new Set(vehicles.flatMap((v) => macList(v).map((m) => String(m).toUpperCase())))]
    try { bridge.setVehicleBtMacs(JSON.stringify(macs)) } catch (e) { /* bridge gone */ }
  }
  if (typeof bridge.setVehicleObd === 'function') {
    // EVERY vehicle, including the ones with no adapter — "the car I'm in has no dongle" is
    // exactly what stops the logger from endlessly redialling the other car's adapter.
    const obd = vehicles.map((v) => ({
      obd: (v.obd_mac || '').toUpperCase(),
      name: v.obd_name || '',
      bt: macList(v).map((m) => String(m).toUpperCase()),
    }))
    try { bridge.setVehicleObd(JSON.stringify(obd)) } catch (e) { /* bridge gone */ }
  }
}

/** Refresh the shared `vehicles` store from the replica (call after any CRUD). */
export async function refreshVehicles() {
  const list = await loadVehicles()
  vehiclesStore.set(list)
  await syncVehiclesToNative(list)
}

const cleanMac = (m) => (m || '').trim().toUpperCase() || null

export async function createVehicle({ name, color, vin, bt_macs, bt_names, obd_mac, obd_name } = {}) {
  const now = nowS()
  const row = {
    id: uuid(),
    name: (name || '').trim() || 'New vehicle',
    color: color || null,
    vin: (vin || '').trim() || null,
    bt_macs: jsonCol(bt_macs || []),
    bt_names: jsonCol(bt_names || {}),
    obd_mac: cleanMac(obd_mac),
    obd_name: (obd_name || '').trim() || null,
    created_ts: now,
    updated_ts: now,
  }
  await idb.put('vehicles', row)
  await writeOrQueue(() => api.createVehicle(row), 'vehicleCreate', { body: row })
  await refreshVehicles()
  return row
}

export async function updateVehicle(id, patch) {
  const cur = await idb.get('vehicles', id)
  if (!cur) return null
  const next = { ...cur, ...patch }
  if ('bt_macs' in patch) next.bt_macs = jsonCol(patch.bt_macs)
  if ('bt_names' in patch) next.bt_names = jsonCol(patch.bt_names)
  if ('vin' in patch) next.vin = (patch.vin || '').trim() || null
  if ('obd_mac' in patch) next.obd_mac = cleanMac(patch.obd_mac)
  if ('obd_name' in patch) next.obd_name = (patch.obd_name || '').trim() || null
  next.updated_ts = nowS()
  await idb.put('vehicles', next)
  await writeOrQueue(() => api.updateVehicle(id, next), 'vehicleUpdate', { body: next })
  await refreshVehicles()
  bumpDrives() // a rename/recolour changes the vehicle chip on every drive this car drove
  return next
}

export async function deleteVehicle(id) {
  await idb.del('vehicles', id)
  await writeOrQueue(() => api.deleteVehicle(id), 'vehicleDelete', { id })
  await refreshVehicles()
  // Every drive stamped with this vehicle now carries a dangling `vehicle_id`, and the Drives
  // vehicle filter's options came from the list that just lost it. The chips read the `vehicles`
  // store and so fix themselves; the drive ROWS don't — they were read before the delete.
  bumpDrives()
}

// ---- the per-drive overlay ------------------------------------------------

/** Stamp (or clear, with vehicleId null/'') which vehicle drove a drive. Optimistic +
 *  queued, keyed by the drive's stable start_ts so it replays even if the server lacks it. */
export async function setVehicleForDrive(startTs, vehicleId) {
  const payload = { ids: [], startTss: [startTs], vehicleId: vehicleId || null, editedTs: Date.now() }
  await applyOptimistic('tripVehicle', payload)
  await writeOrQueue(
    () => api.setTripVehicle(payload.ids, payload.vehicleId, payload.startTss, payload.editedTs),
    'tripVehicle', payload)
  bumpDrives()
}

// ---- adopting a pre-registry install's devices -----------------------------

/**
 * Move a pre-registry install's standalone car Bluetooth + OBD adapter onto a real vehicle,
 * once. Before the registry, both were global settings with their own Settings cards; those
 * cards are gone, so an install that configured them that way would keep using both devices
 * invisibly — working, but unshown and un-editable, which is its own kind of broken.
 *
 * Idempotent and flag-guarded: it adopts into the car that already owns the legacy Bluetooth
 * (the same physical car the adapter is plugged into), or the only car there is, and otherwise
 * registers one. Devices the registry already knows about are left alone.
 */
export async function adoptLegacyDevices() {
  const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
  if (!bridge || typeof bridge.getSettings !== 'function') return false
  if (await idb.getMeta('legacyDevicesAdopted', 0)) return false

  let snap = null
  try { snap = JSON.parse(bridge.getSettings()) } catch (e) { return false }
  const carMac = (snap?.carBtMac || '').trim().toUpperCase()
  const obdMac = (snap?.obdMac || '').trim().toUpperCase()
  const done = () => idb.setMeta('legacyDevicesAdopted', 1)
  if (!carMac && !obdMac) { await done(); return false } // nothing to adopt; never look again

  const list = await loadVehicles()
  const ownsCar = (v) => macList(v).some((m) => String(m).toUpperCase() === carMac)
  const ownsObd = (v) => (v.obd_mac || '').toUpperCase() === obdMac
  const carKnown = !carMac || list.some(ownsCar)
  const obdKnown = !obdMac || list.some(ownsObd)
  if (carKnown && obdKnown) { await done(); return false }

  // The car holding the legacy Bluetooth is the car the legacy dongle is plugged into.
  const target = list.find(ownsCar) || (list.length === 1 ? list[0] : null)
  if (target) {
    const patch = {}
    if (carMac && !ownsCar(target)) patch.bt_macs = [...macList(target), carMac]
    if (obdMac && !obdKnown) { patch.obd_mac = obdMac; patch.obd_name = snap.obdName || '' }
    if (Object.keys(patch).length) await updateVehicle(target.id, patch)
  } else {
    await createVehicle({
      name: snap.carBtName || 'My Car',
      bt_macs: carMac ? [carMac] : [],
      obd_mac: obdMac,
      obd_name: snap.obdName || '',
    })
  }
  await done()
  await refreshVehicles()
  return true
}

// ---- native event resolution ----------------------------------------------

// A native event key is a BT MAC ("AA:BB:CC:DD:EE:FF") or a VIN (17 alphanumerics, no colon).
function keyIsMac(key) {
  return typeof key === 'string' && key.includes(':')
}

/** The registry vehicle whose VIN or bt_macs matches this event key, or null. Case-insensitive
 *  on the MAC (Android reports uppercase; a user could type either). */
export function vehicleForKey(key, vehicles) {
  if (!key) return null
  if (keyIsMac(key)) {
    const k = key.toUpperCase()
    return vehicles.find((v) => macList(v).some((m) => String(m).toUpperCase() === k)) || null
  }
  return vehicles.find((v) => v.vin && v.vin.toUpperCase() === key.toUpperCase()) || null
}

/** The drive in `drives` whose [start_ts,end_ts] span contains `ts` (seconds), or null. */
function driveSpanning(ts, drives) {
  for (const d of drives) {
    if (d.start_ts != null && d.end_ts != null && ts >= d.start_ts && ts <= d.end_ts) return d
  }
  return null
}

let _draining = false

// How long we keep re-trying an event we couldn't place in a drive (see the cursor rule below)
// before giving up on it. Long enough for a drive to finish and segment; short enough that a BT
// connect that never became a drive (sat in the car, didn't go anywhere) stops being re-scanned.
const UNRESOLVED_TTL_S = 12 * 3600

/**
 * The dongle moved. An OBD adapter is a physical object that gets unplugged from the truck and
 * plugged into the van, and when it does, the registry has to follow it: the adapter now belongs
 * to `vehicle`, and to nobody else. Native sends the adapter's MAC alongside every VIN it reads
 * (`ev.obd`), which is what makes this knowable — the VIN says which car, the MAC says which
 * reader, and together they say "this reader is in that car now".
 *
 * Takes the old holder's `obd_name` with it, since that's the name of the adapter, not the car.
 * Returns true if anything changed.
 */
async function rebindObd(obdMac, vehicle, vehicles) {
  const mac = String(obdMac).toUpperCase()
  if (!mac || !vehicle) return false
  const holders = vehicles.filter((v) => (v.obd_mac || '').toUpperCase() === mac)
  if (holders.length === 1 && holders[0].id === vehicle.id) return false // already right
  const name = holders.find((v) => v.obd_name)?.obd_name || vehicle.obd_name || ''
  for (const h of holders) {
    if (h.id !== vehicle.id) await updateVehicle(h.id, { obd_mac: '', obd_name: '' })
  }
  await updateVehicle(vehicle.id, { obd_mac: mac, obd_name: name })
  return true
}

/**
 * Drain the vehicle events the NATIVE logger stamped (car BT connected, or OBD read a VIN)
 * into the `trip_vehicle` overlay. For each event: resolve the drive it sits in by time, and
 * the registry vehicle by key. Idempotent: a drive already stamped with the same vehicle is
 * skipped, so re-draining a cursor overlap is a no-op. Returns the number of drives newly
 * stamped.
 *
 * **A VIN joins the car it's driving, it does not found a new one.** The logger stamps the car's
 * BT MAC when the head unit connects, then *upgrades* the key to the VIN a minute later when the
 * OBD dongle answers — two events, one car. So an unmatched VIN first tries to adopt into the
 * vehicle this drive is already stamped with (i.e. the one its Bluetooth matched): that vehicle
 * learns the VIN. Only a VIN arriving with no Bluetooth-identified car to join — or one landing
 * on a car that already holds a *different* VIN — registers a new vehicle. Without this, pairing
 * a car by Bluetooth and then plugging in an OBD reader silently created a duplicate car.
 *
 * **The cursor only advances past events we actually placed.** `pullVehicles(since)` is
 * inclusive, so the cursor is "the oldest event still owed a home": an event whose drive hasn't
 * been segmented yet holds it, and everything newer is simply re-delivered next tick (harmless —
 * every write here is idempotent). It used to advance to the newest event seen, which dropped
 * any event that arrived before its drive existed — including, on a fresh drive, the BT MAC that
 * the VIN needed to find its car.
 */
export async function drainNativeVehicles() {
  if (_draining) return 0
  _draining = true
  try {
    const bridge = typeof window !== 'undefined' ? window.DrivetimeNative : null
    if (!bridge || typeof bridge.pullVehicles !== 'function') return 0
    const since = (await idb.getMeta('nativeVehicleTs', 0)) || 0
    let events
    try {
      events = JSON.parse(bridge.pullVehicles(since))
    } catch (e) {
      return 0
    }
    if (!Array.isArray(events) || !events.length) return 0

    const [drives, existing] = await Promise.all([
      idb.getAll('detail_trips'),
      idb.getAll('trip_vehicle'),
    ])
    let vehicles = await loadVehicles()
    const byId = () => new Map(vehicles.map((v) => [v.id, v]))
    let vehById = byId()
    const stampedByTs = new Map(existing.map((r) => [r.start_ts, r.vehicle_id]))
    const cutoff = nowS() - UNRESOLVED_TTL_S
    let maxTs = since
    let oldestUnresolved = null
    let stamped = 0
    let registered = false

    for (const ev of events) {
      if (!ev || ev.ts == null || !ev.key) continue
      if (ev.ts > maxTs) maxTs = ev.ts
      const drive = driveSpanning(ev.ts, drives)
      if (!drive) {
        // Not segmented yet. Hold the cursor here so a later tick sees this event again —
        // unless it's old enough that no drive is ever coming for it.
        if (ev.ts >= cutoff && (oldestUnresolved == null || ev.ts < oldestUnresolved)) {
          oldestUnresolved = ev.ts
        }
        continue
      }
      let vehicle = vehicleForKey(ev.key, vehicles)
      if (!vehicle && !keyIsMac(ev.key)) {
        // An unmatched VIN. The car whose Bluetooth already stamped THIS drive is the same
        // physical car the dongle is plugged into — teach it the VIN rather than cloning it.
        const held = vehById.get(stampedByTs.get(drive.start_ts))
        if (held && !held.vin) {
          vehicle = await updateVehicle(held.id, { vin: ev.key })
        } else {
          // Nothing to join (no Bluetooth-identified car), or the car we'd join already holds a
          // DIFFERENT VIN — either way this is a car we've never seen. That's the dongle-moved
          // case too: unplugged from the truck, plugged into an unregistered van, and the van's
          // VIN comes back. Register it, named by its VIN until the user renames it.
          vehicle = await createVehicle({ name: 'Vehicle ' + ev.key.slice(-6), vin: ev.key })
        }
        vehicles = await loadVehicles()
        vehById = byId()
        registered = true
      }
      if (!vehicle) continue
      // The adapter that read this VIN lives in THIS car now — move it off whoever held it.
      if (ev.obd) {
        if (await rebindObd(ev.obd, vehicle, vehicles)) {
          vehicles = await loadVehicles()
          vehById = byId()
          vehicle = vehById.get(vehicle.id) || vehicle
          registered = true
        }
      }
      if (stampedByTs.get(drive.start_ts) === vehicle.id) continue // already stamped
      await setVehicleForDrive(drive.start_ts, vehicle.id)
      stampedByTs.set(drive.start_ts, vehicle.id)
      stamped += 1
    }
    await idb.setMeta('nativeVehicleTs', oldestUnresolved ?? maxTs)
    if (registered) await refreshVehicles()
    if (stamped) bumpDrives()
    return stamped
  } finally {
    _draining = false
  }
}
