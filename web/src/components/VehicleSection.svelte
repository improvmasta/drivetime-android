<script>
  // The vehicle registry, as a settings section. This is the ONLY place car devices are
  // configured: the old standalone "Car Bluetooth" and "OBD-II Adapter" settings are gone,
  // and a vehicle now owns both — its car Bluetooth (the #1 driving signal) and its own OBD
  // adapter (so a two-car household dials the right dongle). vehicles.js pushes both bindings
  // down to the logger.
  //
  // Vehicles are LISTED here, like drives — add and remove without leaving the page; a row
  // opens the same editor the + button does. A vehicle needs neither Bluetooth nor OBD: with
  // no devices at all the logger still detects the drive from motion/activity, which is why
  // the empty state asks for a vehicle but the editor asks for nothing.
  //
  // The editor is a Modal: adding the car that will stamp every drive you
  // make is a first-class act, and it gets the app's own centered pop-up — the same surface
  // Mileage's Tags and Export use — with a real title and a live preview of the row it writes.
  import { onMount, onDestroy } from 'svelte'
  import { vehicles as vehiclesStore, toast } from '../lib/stores.js'
  import { loadVehicles, createVehicle, updateVehicle, deleteVehicle, macList, btNames, btLabel, refreshVehicles } from '../lib/vehicles.js'
  import { hasNative, pickBluetooth } from '../lib/native.js'
  import Card from './Card.svelte'
  import Modal from './Modal.svelte'
  import Button from './Button.svelte'
  import ConfirmDialog from './ConfirmDialog.svelte'

  // `live` is the native logger snapshot (for the OBD-connected dot); optional.
  let { live = null } = $props()

  // the editor's working copy; null when closed. `id` present = editing an existing one.
  let draft = $state(null)
  // the delete confirmation, in the app's own dialog rather than a browser `confirm()` box
  let confirmDel = $state(false)

  // The pin palette. Deeper and less crayon-bright than the old set: these read as a
  // considered brand palette in the list, and still separate cleanly as map pins against
  // both the light and the dark map.
  const COLORS = [
    { hex: '#2563eb', name: 'Cobalt' },
    { hex: '#0d9488', name: 'Teal' },
    { hex: '#059669', name: 'Emerald' },
    { hex: '#c2410c', name: 'Rust' },
    { hex: '#d97706', name: 'Amber' },
    { hex: '#be123c', name: 'Crimson' },
    { hex: '#7c3aed', name: 'Violet' },
    { hex: '#475569', name: 'Graphite' },
  ]

  onMount(refreshVehicles)

  // The native BT picker calls one of these globals with (mac, name) once the user picks a
  // device. Two targets, because a car's head unit and its OBD dongle are different devices.
  //
  // Registered at the moment the picker OPENS, not on mount: the first-run wizard has its own
  // car step wanting the same globals, and a handler that lives as long as the component would
  // let whichever mounted last silently eat the other's pick. Only one picker can be open at a
  // time, so last-writer-wins is exactly the right scope.
  function onCarBtPicked(mac, name) {
    if (!draft || !mac) return
    const m = String(mac).toUpperCase()
    if (!draft.bt_macs.includes(m)) draft.bt_macs = [...draft.bt_macs, m]
    // Remember the device's friendly name so the row reads "My Car Stereo", not a raw MAC.
    if (name) draft.bt_names = { ...draft.bt_names, [m]: String(name) }
    if (!draft.name && name) draft.name = String(name)
  }
  function onObdPicked(mac, name) {
    if (!draft || !mac) return
    draft.obd_mac = String(mac).toUpperCase()
    draft.obd_name = name ? String(name) : ''
  }
  function pickCarBt() {
    window.__dtVehicleBtPicked = onCarBtPicked
    pickBluetooth('vehicle')
  }
  function pickObd() {
    window.__dtVehicleObdPicked = onObdPicked
    pickBluetooth('vehicle-obd')
  }
  onDestroy(() => {
    if (window.__dtVehicleBtPicked === onCarBtPicked) delete window.__dtVehicleBtPicked
    if (window.__dtVehicleObdPicked === onObdPicked) delete window.__dtVehicleObdPicked
  })

  function openNew() {
    draft = { id: null, name: '', color: COLORS[$vehiclesStore.length % COLORS.length].hex, vin: '', bt_macs: [], bt_names: {}, obd_mac: '', obd_name: '' }
  }
  function openEdit(v) {
    draft = {
      id: v.id,
      name: v.name || '',
      color: v.color || COLORS[0].hex,
      vin: v.vin || '',
      bt_macs: macList(v),
      bt_names: { ...btNames(v) },
      obd_mac: v.obd_mac || '',
      obd_name: v.obd_name || '',
    }
  }
  const removeMac = (mac) => {
    draft.bt_macs = draft.bt_macs.filter((m) => m !== mac)
    const { [mac]: _drop, ...rest } = draft.bt_names || {}
    draft.bt_names = rest
  }
  const clearObd = () => { draft.obd_mac = ''; draft.obd_name = '' }

  // A car registered before this palette keeps its colour: it rides at the front of the swatch
  // row as "Current" rather than being silently reassigned to the nearest new hue.
  let palette = $derived.by(() => {
    const cur = (draft?.color || '').toLowerCase()
    if (!cur || COLORS.some((c) => c.hex === cur)) return COLORS
    return [{ hex: cur, name: 'Current' }, ...COLORS]
  })
  let colorName = $derived(palette.find((c) => c.hex === (draft?.color || '').toLowerCase())?.name || '')

  async function saveDraft() {
    const name = (draft.name || '').trim()
    if (!name) { toast('Give the vehicle a name', 'bad'); return }
    const patch = {
      name,
      color: draft.color,
      // a VIN is uppercase by definition — the input only *displays* it that way
      vin: (draft.vin || '').trim().toUpperCase(),
      bt_macs: draft.bt_macs,
      bt_names: draft.bt_names,
      obd_mac: draft.obd_mac,
      obd_name: draft.obd_name,
    }
    const isNew = !draft.id
    if (draft.id) await updateVehicle(draft.id, patch)
    else await createVehicle(patch)
    draft = null
    toast(isNew ? 'Vehicle added' : 'Vehicle saved', 'good')
  }

  async function removeDraft() {
    confirmDel = false
    if (!draft?.id) { draft = null; return }
    await deleteVehicle(draft.id)
    draft = null
    toast('Vehicle removed', 'good')
  }

  // A vehicle's one-line summary: what identifies it in the field.
  function subline(v) {
    const bits = []
    const macs = macList(v)
    if (macs.length) {
      // Prefer the friendly device names; fall back to a plain count only if any are un-named
      // (a device paired before names were captured), never a raw MAC in the list.
      const names = macs.map((m) => (btNames(v)[String(m).toUpperCase()] || '').trim()).filter(Boolean)
      bits.push(names.length === macs.length
        ? names.join(', ')
        : `${macs.length} Bluetooth device${macs.length === 1 ? '' : 's'}`)
    }
    if (v.obd_mac) bits.push(v.obd_name || 'OBD adapter')
    if (v.vin) bits.push('VIN …' + v.vin.slice(-6))
    return bits.length ? bits.join(' · ') : 'No devices — detected by motion'
  }
  let obdLive = $derived(!!live?.obd_connected)
</script>

<Card title="Vehicles">
  {#snippet header()}
    {#if obdLive}<span class="obdlive">● OBD connected</span>{/if}
    <span class="headbtn"><Button size="sm" onclick={openNew}>Add Vehicle</Button></span>
  {/snippet}

  {#if !$vehiclesStore.length}
    <p class="empty">
      <strong>Add a vehicle</strong> to stamp your drives with the car that made them.
    </p>
    <p class="mut hint">Bluetooth and an OBD adapter are optional — drives are detected from
      motion either way.</p>
  {:else}
    <div class="vlist">
      {#each $vehiclesStore as v (v.id)}
        <button class="veh" onclick={() => openEdit(v)}>
          <span class="swatch" style="--vc:{v.color || '#475569'}"></span>
          <span class="vbody">
            <span class="vname">{v.name || 'Vehicle'}</span>
            <span class="vsub">{subline(v)}</span>
          </span>
          <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
        </button>
      {/each}
    </div>
  {/if}
</Card>

{#if draft}
  <Modal title={draft.id ? 'Edit Vehicle' : 'Add Vehicle'} onclose={() => (draft = null)}>
    <p class="lead">
      {draft.id
        ? 'This car stamps every drive it makes — and the devices below are how the app knows it is the one you are in.'
        : 'Every drive this car makes gets stamped with it, so your mileage splits by vehicle at tax time.'}
    </p>

    <!-- the row this editor writes, live: the car as it will read in the list and on a drive -->
    <div class="preview">
      <span class="swatch big" style="--vc:{draft.color}"></span>
      <span class="vbody">
        <span class="vname">{draft.name.trim() || 'Untitled vehicle'}</span>
        <span class="vsub">{subline({ ...draft, bt_macs: draft.bt_macs })}</span>
      </span>
    </div>

    <label class="field">
      <span class="flbl">Name</span>
      <input class="tinput" bind:value={draft.name} placeholder="e.g. Work Truck" />
    </label>

    <div class="field">
      <span class="flbl">Color {#if colorName}<span class="fhint">{colorName}</span>{/if}</span>
      <div class="colors">
        {#each palette as c (c.hex)}
          <button class="color" class:on={draft.color === c.hex} style="--vc:{c.hex}"
                  aria-label={c.name} aria-pressed={draft.color === c.hex} title={c.name}
                  onclick={() => (draft.color = c.hex)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"
                 stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
          </button>
        {/each}
      </div>
    </div>

    <div class="field">
      <span class="flbl">Car Bluetooth <span class="fhint">optional — the fastest drive-start signal</span></span>
      {#if draft.bt_macs.length}
        <div class="devs">
          {#each draft.bt_macs as m (m)}
            <span class="dev">
              {#if (draft.bt_names || {})[m]}
                <span class="devmain">
                  <span class="devname">{draft.bt_names[m]}</span>
                  <span class="devval">{m}</span>
                </span>
              {:else}
                <span class="devval">{m}</span>
              {/if}
              <button class="devx" aria-label="Remove" onclick={() => removeMac(m)}>×</button>
            </span>
          {/each}
        </div>
      {/if}
      {#if hasNative()}
        <button class="adddev" onclick={pickCarBt}>+ Add Paired Device</button>
      {:else}
        <p class="fhint">Pair a device from the phone app to add its Bluetooth here.</p>
      {/if}
    </div>

    <div class="field">
      <span class="flbl">OBD-II Adapter <span class="fhint">optional — adds engine data and the VIN</span></span>
      {#if draft.obd_mac}
        <div class="devs">
          <span class="dev">
            <span class="devmain">
              <span class="devname">{draft.obd_name || 'OBD adapter'}</span>
              <span class="devval">{draft.obd_mac}</span>
            </span>
            <button class="devx" aria-label="Remove" onclick={clearObd}>×</button>
          </span>
        </div>
      {:else if hasNative()}
        <button class="adddev" onclick={pickObd}>+ Select Adapter</button>
      {:else}
        <p class="fhint">Pair an adapter from the phone app to add it here.</p>
      {/if}
    </div>

    <label class="field">
      <span class="flbl">VIN <span class="fhint">filled in by the OBD adapter</span></span>
      <input class="tinput vin" bind:value={draft.vin} placeholder="17-character VIN" maxlength="17"
             autocapitalize="characters" autocomplete="off" spellcheck="false" />
    </label>

    {#snippet foot()}
      {#if draft.id}<button class="del" onclick={() => (confirmDel = true)}>Delete</button>{/if}
      <span class="hspace"></span>
      <button class="cancel" onclick={() => (draft = null)}>Cancel</button>
      <button class="save" onclick={saveDraft}>{draft.id ? 'Save' : 'Add Vehicle'}</button>
    {/snippet}
  </Modal>
{/if}

{#if confirmDel}
  <ConfirmDialog title={`Remove ${draft?.name || 'this vehicle'}?`}
    message="Drives already stamped with it keep the stamp."
    confirmLabel="Remove" onconfirm={removeDraft} oncancel={() => (confirmDel = false)} />
{/if}

<style>
  .headbtn { margin-left: auto; flex: none; }
  .obdlive {
    margin-left: auto;
    flex: none;
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    color: var(--good);
    white-space: nowrap;
  }
  /* when the OBD pill is present it takes the auto margin, so the button just follows it */
  .obdlive + .headbtn { margin-left: var(--sp-3); }

  .empty { margin: 0 0 var(--sp-2); font-size: var(--fs-13); color: var(--text); line-height: 1.5; }
  .hint { margin: 0; font-size: var(--fs-12); line-height: 1.5; }

  /* the list reads like the Drives log: a row per car, tap to edit */
  .vlist { display: flex; flex-direction: column; gap: var(--sp-2); }
  /* a row inside a card: same radius as the buttons and inputs around it, not a rounder tile */
  .veh {
    display: flex; align-items: center; gap: var(--sp-3); width: 100%;
    padding: var(--sp-3); border: 1px solid var(--border); border-radius: var(--r-sm);
    background: var(--surface-2); color: inherit; font: inherit; cursor: pointer; text-align: left;
  }
  .veh:hover { border-color: var(--border-strong); }
  .swatch { flex: none; width: 14px; height: 14px; border-radius: 4px; background: var(--vc); }
  .vbody { flex: 1 1 auto; min-width: 0; }
  .vname {
    display: block; font-size: var(--fs-14); font-weight: var(--fw-semibold); color: var(--text);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .vsub {
    display: block; font-size: var(--fs-12); color: var(--text-mut); margin-top: 2px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .chev { flex: none; width: 18px; height: 18px; color: var(--text-mut); }

  /* ---- editor ---- */
  .lead {
    margin: 0 0 var(--sp-4); font-size: var(--fs-13); line-height: 1.5; color: var(--text-dim);
  }
  /* the live row-as-it-will-read; tinted with the chosen colour so the pick has a consequence */
  .preview {
    display: flex; align-items: center; gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4);
    border: 1px solid color-mix(in srgb, var(--vc, var(--border)) 35%, var(--border));
    border-radius: var(--r-md);
    background: linear-gradient(90deg, color-mix(in srgb, var(--vc) 10%, var(--surface-2)), var(--surface-2) 65%);
  }
  .swatch.big { width: 22px; height: 22px; border-radius: 6px; }
  .preview .vname { font-size: var(--fs-16); }

  .field { margin-top: var(--sp-4); }
  .flbl {
    display: block; font-size: var(--fs-13); font-weight: var(--fw-semibold);
    color: var(--text-dim); margin-bottom: var(--sp-2);
  }
  .fhint { font-size: var(--fs-12); color: var(--text-mut); font-weight: var(--fw-normal); }
  .tinput {
    width: 100%; height: 44px; padding: 0 12px; border: 1px solid var(--border);
    border-radius: var(--r-sm); background: var(--surface-2); color: var(--text);
    font: inherit; font-size: var(--fs-14);
  }
  .tinput:focus {
    outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
  }
  /* 17 characters read as one block otherwise: monospace + real tracking makes a VIN
     transcribable, and the placeholder drops back to prose spacing. */
  .vin {
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: var(--fs-13); letter-spacing: 0.14em; text-transform: uppercase;
  }
  .vin::placeholder { letter-spacing: normal; text-transform: none; font-family: inherit; }

  .colors { display: flex; gap: var(--sp-2); flex-wrap: wrap; }
  .color {
    display: inline-flex; align-items: center; justify-content: center;
    width: 34px; height: 34px; border-radius: 50%; background: var(--vc);
    border: 0; cursor: pointer; padding: 0;
    box-shadow: 0 0 0 2px var(--surface-1), 0 0 0 2px transparent;
    transition: box-shadow var(--dur) var(--ease);
  }
  /* the ring is the selection, the tick is the confirmation — no border trickery */
  .color.on { box-shadow: 0 0 0 2px var(--surface-1), 0 0 0 4px var(--vc); }
  .color svg { width: 16px; height: 16px; color: #fff; opacity: 0; }
  .color.on svg { opacity: 1; }

  .devs { display: flex; flex-direction: column; gap: var(--sp-2); margin-bottom: var(--sp-2); }
  .dev {
    display: flex; align-items: center; gap: var(--sp-2);
    padding: 6px 8px 6px 12px; border: 1px solid var(--border); border-radius: var(--r-sm);
    background: var(--surface-2);
  }
  .devmain { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
  .devname { font-size: var(--fs-13); font-weight: var(--fw-medium); color: var(--text); }
  .devval {
    flex: 1 1 auto; font-family: var(--font-mono, ui-monospace, monospace);
    font-size: var(--fs-12); color: var(--text-mut);
  }
  .devx {
    flex: none; width: 26px; height: 26px; border: none; border-radius: var(--r-sm);
    background: var(--surface-3); color: var(--text-mut); font-size: 18px; line-height: 1; cursor: pointer;
  }
  .adddev {
    min-height: 40px; padding: 0 14px; border-radius: var(--r-sm);
    border: 1px solid var(--border); background: var(--surface-2); color: var(--text-dim);
    font: inherit; font-size: var(--fs-13); font-weight: var(--fw-semibold); cursor: pointer;
  }

  /* the Modal's footer lays the buttons out; these are just their skins */
  .hspace { flex: 1 1 auto; }
  .del, .cancel, .save {
    min-height: 40px; padding: 0 16px; border-radius: var(--r-sm);
    font: inherit; font-size: var(--fs-13); font-weight: var(--fw-semibold); cursor: pointer;
  }
  .cancel { border: 1px solid var(--border); background: var(--surface-2); color: var(--text-dim); }
  .del { border: 1px solid color-mix(in srgb, var(--bad) 45%, var(--border)); background: transparent; color: var(--bad); }
  .save { border: 1px solid transparent; background: var(--accent); color: var(--accent-contrast); }
</style>
