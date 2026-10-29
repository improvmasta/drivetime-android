<script>
  // The first-run wizard: a full-screen walkthrough shown once on a fresh install
  // (and replayable from Settings → General). Welcome fade-in → permissions → a
  // tour → pick your mileage tags → done. Every step is skippable: ✕ closes it,
  // hardware BACK steps backward (and closes from the first step). In a plain
  // browser the native-only steps (permissions, car, notify, backup) are dropped.
  //
  // Deliberately NO sync-server step: the app is phone-owned and server-optional, so
  // pairing a server is never suggested here — it lives only in Settings → Advanced,
  // for the few users who go looking for it. (See CLAUDE.md → phone-primary.)
  import { onMount, onDestroy } from 'svelte'
  import Button from './Button.svelte'
  import SegmentedControl from './SegmentedControl.svelte'
  import { pushOverlay } from '../lib/backstack.js'
  import { wizardOpen, markFirstRunDone } from '../lib/firstrun.js'
  import { api } from '../lib/api.js'
  import { writeOrQueue, tempId } from '../lib/sync.js'
  import { loadTags } from '../lib/stores.js'
  import { NAV_ITEMS } from '../lib/nav.js'
  import { isTrackingOn, isTrackingLive, isTrackingStalled, startGraceUntil } from '../lib/tracking.js'
  import { loadVehicles, createVehicle, updateVehicle, macList, btNames, btLabel, refreshVehicles } from '../lib/vehicles.js'
  // Theme-matched app-icon tiles for the hero (pale tile w/ navy D on light, navy tile
  // w/ pale D on dark); CSS picks the one for the resolved theme.
  import tileLight from '../assets/tile-light.png'
  import tileDark from '../assets/tile-dark.png'
  import {
    hasNative, getSettings, getStatus, getBackupStatus, setSetting,
    requestPermission, openOemPage, pickBluetooth, setTracking, liveState,
    connectDrive, pickBackupFolder,
  } from '../lib/native.js'

  const native = hasNative()
  const STEPS = native
    ? ['welcome', 'perms', 'car', 'notify', 'backup',
       'track', 'review', 'mileage', 'tags', 'done']
    : ['welcome', 'track', 'review', 'mileage', 'tags', 'done']
  let idx = $state(0)
  let step = $derived(STEPS[idx])

  const navIcon = (id) => NAV_ITEMS.find((n) => n.id === id)?.svg || ''

  // --- native state, polled while open so grants/pairing reflect immediately ---
  let s = $state(null) // getSettings()
  let st = $state(null) // getStatus()
  let bk = $state(null) // getBackupStatus()
  let live = $state(null) // liveState() — is the service actually RUNNING
  let poll = null
  function refresh() {
    s = getSettings()
    st = getStatus()
    bk = getBackupStatus()
    live = liveState()
    trackingFailed = isTrackingStalled(s, live, startGrace)
  }
  onMount(() => {
    if (native) {
      refresh()
      poll = setInterval(refresh, 1200)
    }
  })
  onDestroy(() => { if (poll) clearInterval(poll) })

  // Permissions.checklist() already carries the battery-exemption row (and routes its Grant
  // through requestPermission('battery')), so the list is the whole story — don't append a
  // second battery row here.
  let perms = $derived(st?.perms ?? [])
  let permsGood = $derived(perms.length > 0 && perms.every((p) => p.granted))
  // The master switch (`loggingEnabled`), never `trackingMode` — see lib/tracking.js. Reading
  // the mode here meant this very step, the one whose whole job is to turn tracking on, rendered
  // "✓ Tracking is on" on every fresh install and therefore never showed its own button. The
  // wizard talked users out of the only thing it had to do.
  let trackingOn = $derived(isTrackingOn(s))
  // ...and "on" is not the same as "running". The step doesn't get to claim success until the
  // service is genuinely alive.
  let trackingRunning = $derived(isTrackingLive(s, live) === true)
  // Started but not alive — computed in refresh() rather than $derived for the same two reasons
  // as Settings: it turns on wall-clock (the start grace), and a $derived would never re-fire
  // while `live.logging` sat unchanged at false, which is precisely the state to catch.
  let trackingFailed = $state(false)
  let startGrace = 0

  // --- your car: build the user's FIRST VEHICLE, devices and all ---
  //
  // This step used to write the standalone car_bt_mac / obd_mac settings. Those are gone: a
  // Bluetooth link and an OBD dongle belong to a *car*, not to the app, so the wizard now
  // creates a real vehicle row — the same one Settings → Tracking lists. Everything on it is
  // optional (with no devices at all the logger still detects drives from motion); only the
  // vehicle itself matters, because drives are stamped with the car that made them.
  let car = $state({ id: null, name: '', bt_macs: [], bt_names: {}, obd_mac: '', obd_name: '' })
  let carSaving = false
  onMount(async () => {
    // Re-running the wizard edits the car you already have rather than adding a second one.
    const list = await loadVehicles()
    if (list.length) {
      const v = list[0]
      car = {
        id: v.id,
        name: v.name || '',
        bt_macs: macList(v),
        bt_names: { ...btNames(v) },
        obd_mac: v.obd_mac || '',
        obd_name: v.obd_name || '',
      }
    }
    await refreshVehicles()
  })

  // The native picker calls these globals back with (mac, name). One car here, so a second
  // pick REPLACES the first — "Change" has to mean change. (Settings' vehicle editor, where
  // a car can legitimately have several paired devices, appends instead.)
  function onCarBtPicked(mac, name) {
    if (!mac) return
    const m = String(mac).toUpperCase()
    car.bt_macs = [m]
    // One car here, so a new pick replaces the old — the names map holds just this device.
    car.bt_names = name ? { [m]: String(name) } : {}
    if (!car.name && name) car.name = String(name)
  }
  function onObdPicked(mac, name) {
    if (!mac) return
    car.obd_mac = String(mac).toUpperCase()
    car.obd_name = name ? String(name) : ''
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

  let carBtLabel = $derived(car.bt_macs[0] ? btLabel(car, car.bt_macs[0]) : '')
  // Nothing filled in at all ⇒ the user skipped the step; don't create an empty car for them.
  let carTouched = $derived(!!car.name.trim() || !!car.bt_macs.length || !!car.obd_mac)

  /** Persist the car on the way out of the step (create once, then update in place). */
  async function saveCar() {
    if (!native || !carTouched || carSaving) return
    carSaving = true
    try {
      const patch = {
        name: car.name.trim() || 'My Car',
        bt_macs: car.bt_macs,
        bt_names: car.bt_names,
        obd_mac: car.obd_mac,
        obd_name: car.obd_name,
      }
      if (car.id) await updateVehicle(car.id, patch)
      else car.id = (await createVehicle(patch))?.id ?? null
    } finally {
      carSaving = false
    }
  }
  // --- notifications: all default OFF, so a user who is never asked never gets them ---
  const NOTIF_KEYS = ['notify_drive_complete', 'notify_gas_stop', 'notify_digest', 'alerts_enabled']
  let notifOn = $derived(!!s && NOTIF_KEYS.some((k) => s[k]))
  function enableNotifications() {
    for (const k of NOTIF_KEYS) setSetting(k, true)
    // The OS permission is separate from our per-kind toggles; ask for it the moment the
    // toggles mean something, exactly as Settings → Notifications does.
    if (perms.some((p) => p.action === 'notifications' && !p.granted)) {
      requestPermission('notifications')
    }
    setTimeout(refresh, 400)
  }
  // Whether a server exists at all: in a browser the page IS served by one; in the app
  // it's the configured URL. Gates the Commute mention on the tour — the route comparison
  // is server-computed, and the tab itself is hidden standalone (App.svelte).
  let hasSrv = $derived(native ? !!s?.serverUrl : true)

  // --- pick your tags: seed the mileage categories the user actually uses ---
  //
  // A fresh standalone install has NO tags (the default set is seeded server-side, and the
  // phone owns its own data), so the mileage log would open empty. This step lets the user
  // pick from the IRS-standard set — each pick becomes a real tag via the same offline-safe
  // path as Settings' tag editor (writeOrQueue → local row now, server replay if paired).
  const TAG_PRESETS = [
    { name: 'Business', rate: 0.725, deductible: true, color: '#46c463' },
    { name: 'Commute', rate: 0, deductible: false, color: '#4cc2ff' },
    { name: 'Medical', rate: 0.21, deductible: true, color: '#f2607a' },
    { name: 'Charity', rate: 0.14, deductible: true, color: '#e7a417' },
    { name: 'Personal', rate: 0, deductible: false, color: '#b98cff' },
  ]
  const CUSTOM_COLORS = ['#35c6b0', '#ff8fc7', '#8b98a8', '#4cc2ff', '#f2607a']
  // Default selection: the two nearly everyone needs. The rest are one tap away.
  let tagPicks = $state(new Set(['Business', 'Personal']))
  let customTags = $state([]) // [{ name, color }]
  let customName = $state('')
  // Names the user already has (re-running the wizard, or a paired server that seeded them):
  // shown as already-on and never re-created.
  let existingTags = $state(new Set())
  let tagsSaving = false
  onMount(async () => {
    const list = await loadTags().catch(() => [])
    const have = new Set(list.map((t) => (t.name || '').trim().toLowerCase()))
    existingTags = have
    // Anything they already have starts selected (and locked as existing).
    const picks = new Set(tagPicks)
    for (const p of TAG_PRESETS) if (have.has(p.name.toLowerCase())) picks.add(p.name)
    tagPicks = picks
  })
  function togglePick(name) {
    const next = new Set(tagPicks)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    tagPicks = next
  }
  function addCustomTag() {
    const name = customName.trim()
    if (!name) return
    const key = name.toLowerCase()
    const taken = TAG_PRESETS.some((p) => p.name.toLowerCase() === key)
      || customTags.some((c) => c.name.toLowerCase() === key)
      || existingTags.has(key)
    if (!taken) {
      customTags = [...customTags, { name, color: CUSTOM_COLORS[customTags.length % CUSTOM_COLORS.length] }]
    }
    customName = ''
  }
  function removeCustomTag(name) {
    customTags = customTags.filter((c) => c.name !== name)
  }
  /** Create every chosen tag that doesn't exist yet — offline-safe, idempotent on re-run. */
  async function saveTags() {
    if (tagsSaving) return
    tagsSaving = true
    try {
      const chosen = [
        ...TAG_PRESETS.filter((p) => tagPicks.has(p.name)),
        ...customTags.map((c) => ({ name: c.name, rate: 0, deductible: false, color: c.color })),
      ]
      for (const t of chosen) {
        const key = t.name.toLowerCase()
        if (existingTags.has(key)) continue
        const body = { name: t.name, rate: t.rate || 0, deductible: !!t.deductible, color: t.color || null }
        await writeOrQueue(() => api.createTag(body), 'tagCreate', { body, tempId: tempId() })
        existingTags.add(key)
      }
      await loadTags().catch(() => {})
    } finally {
      tagsSaving = false
    }
  }

  // Leaving a step — forward, backward, or by closing the wizard outright — is what commits
  // its work. There's no Save button on a wizard slide, so the step boundary is it.
  function leaveStep() {
    if (step === 'car') saveCar()
    else if (step === 'tags') saveTags()
  }
  function close() {
    leaveStep()
    markFirstRunDone()
    wizardOpen.set(false)
  }
  function next() { leaveStep(); if (idx < STEPS.length - 1) idx += 1 }
  function prev() { leaveStep(); if (idx > 0) idx -= 1 }
  // Hardware BACK / Escape: step backward; from the first step, dismiss.
  function back() {
    if (idx > 0) { leaveStep(); idx -= 1 }
    else close()
  }
  // Re-register per step so each BACK press pops exactly one step.
  $effect(() => { void idx; return pushOverlay(back) })

  /** Turn tracking on for real. If location hasn't been granted the native side runs the
   *  permission flow first and completes the start on the grant, so this is safe to offer
   *  even when the perms step was skipped. */
  function startTracking() {
    // Don't let the beat between applyMode returning and the service coming up read as failure.
    startGrace = startGraceUntil()
    trackingFailed = false
    setTracking(true)
    setTimeout(refresh, 400)
  }

  // --- backup step (mirrors Settings → Backup) ---
  const BK_SCHEDULES = [
    { value: 'off', label: 'Off' },
    { value: 'daily', label: 'Daily' },
    { value: 'weekly', label: 'Weekly' },
    { value: 'drive', label: 'Each Drive' },
  ]
  let bkDest = $derived(!!bk && (bk.folderSet || bk.driveConnected))
  // Optimistic pick so the 1.2s poll can't snap the control back mid-change.
  let schedPick = $state(null)
  let bkSchedule = $derived(schedPick ?? bk?.schedule ?? 'off')
  function pickSchedule(v) {
    schedPick = v
    setSetting('backup_schedule', v)
  }
  // Picking a destination is the intent; default the frequency to Daily once, so
  // "connect and hit Next" already means backed up. The control stays to change it.
  let autoDailyDone = false
  $effect(() => {
    if (!autoDailyDone && bkDest && (bk?.schedule ?? 'off') === 'off' && schedPick == null) {
      autoDailyDone = true
      pickSchedule('daily')
    }
  })
</script>

<div class="wiz" role="dialog" aria-modal="true" aria-label="drivetime setup">
  <button class="x" onclick={close} aria-label="Close setup">✕</button>

  {#key idx}
    <div class="body">
      {#if step === 'welcome'}
        <div class="hero">
          <img class="mark mark-light fx d1" src={tileLight} alt="" aria-hidden="true" />
          <img class="mark mark-dark fx d1" src={tileDark} alt="" aria-hidden="true" />
          <h1 class="fx d2">Welcome to drive<span>time</span></h1>
          <p class="fx d3">Your phone logs every drive by itself — the miles, the route, the
            time — and turns them into commute smarts and a mileage log that pays you back.</p>
          <div class="hero-cta fx d4">
            <Button variant="primary" onclick={next}>Get started</Button>
            <Button variant="ghost" onclick={close}>Skip setup</Button>
          </div>
        </div>

      {:else if step === 'perms'}
        <h2>Let drivetime see your drives</h2>
        <p class="sub">Logging works with the screen off, so Android needs a few grants — and a
          pass on battery saver so it can't kill the logger mid-drive.</p>
        {#if perms.length}
          <ul class="checks">
            {#each perms as c}
              <li>
                <span class="ck" class:ok={c.granted}>{c.granted ? '✓' : '✗'}</span>
                <span class="ck-label">{c.label}</span>
                {#if !c.granted}
                  <button class="grant" onclick={() => requestPermission(c.action)}>Grant ›</button>
                {/if}
              </li>
            {/each}
          </ul>
          {#if st?.oemLabel}
            <p class="oem">{st.oemAdvice}</p>
            <Button size="sm" variant="ghost" onclick={openOemPage}>{st.oemLabel}</Button>
          {/if}
          {#if permsGood}<p class="allset">✓ All set — tracking can survive anything.</p>{/if}
        {:else}
          <p class="sub">Checking permissions…</p>
        {/if}

      {:else if step === 'car'}
        <h2>Add your car <span class="opt">recommended</span></h2>
        <p class="sub">Every drive is filed against the car that made it, so start with one.
          Give it a name; the two devices below are optional but each one earns its keep.</p>

        <label class="carname">
          <span class="carlbl">Vehicle name</span>
          <input class="dt-input" bind:value={car.name} placeholder="e.g. My Car" />
        </label>

        <ul class="checks">
          <li>
            <span class="ck" class:ok={!!carBtLabel}>{carBtLabel ? '✓' : '—'}</span>
            <span class="ck-label">{carBtLabel || 'Car stereo Bluetooth'}</span>
            <button class="grant" onclick={pickCarBt}>
              {carBtLabel ? 'Change ›' : 'Pick ›'}
            </button>
          </li>
          <li>
            <span class="ck" class:ok={!!car.obd_mac}>{car.obd_mac ? '✓' : '—'}</span>
            <span class="ck-label">{car.obd_name || car.obd_mac || 'OBD-II dongle'}</span>
            <button class="grant" onclick={pickObd}>
              {car.obd_mac ? 'Change ›' : 'Pick ›'}
            </button>
          </li>
        </ul>

        <p class="hint">Your car's <strong>Bluetooth</strong> is the surest sign you're driving:
          with it, drivetime starts logging the moment you turn the key — in the rain, in a
          tunnel, with no GPS lock at all. A cheap <strong>OBD-II dongle</strong> is the
          difference between a trip log and a maintenance log: RPM, coolant, fuel use, MPG,
          battery voltage, the VIN, and the check-engine code when the light comes on — all
          merged onto the route. With neither, drivetime still spots your drives from motion.
          More cars? Add them any time under <strong>Settings → Tracking</strong>.</p>

      {:else if step === 'notify'}
        <h2>Should drivetime nudge you? <span class="opt">recommended</span></h2>
        <p class="sub">Notifications are <strong>off</strong> until you say otherwise. Turned on,
          drivetime tells you when a drive lands and is waiting to be tagged, when a gas stop
          accidentally split one drive in two, when miles are still untagged at the end of the
          week, and when your engine throws a code.</p>
        {#if notifOn}
          <p class="allset">✓ Notifications on — tune them in Settings → Notifications.</p>
        {:else}
          <Button variant="primary" onclick={enableNotifications}>Turn on notifications</Button>
        {/if}
        <p class="hint">Every kind has its own switch, and tapping one takes you straight to the
          thing it's about. Change any of it under <strong>Settings → Notifications</strong>.</p>

      {:else if step === 'backup'}
        <h2>Back up your drives <span class="opt">recommended</span></h2>
        <p class="sub">Your history lives on this phone — a lost or wiped phone loses it.
          Automatic backups keep a copy in your Google Drive or a folder you pick, restorable
          on any phone.</p>
        {#if bk?.supported}
          <div class="pair-actions">
            {#if bk.driveConnected}
              <p class="allset">✓ Google Drive connected{bk.driveAccount ? ` — ${bk.driveAccount}` : ''}</p>
            {:else if bk.driveClientIdSet}
              <Button variant="primary" onclick={connectDrive}>Connect Google Drive</Button>
            {/if}
            {#if bk.folderSet}
              <p class="allset">✓ Folder: {bk.folderName || 'selected'}</p>
            {:else}
              <Button variant={bk.driveConnected ? 'ghost' : 'default'} onclick={pickBackupFolder}>
                {bk.driveConnected ? 'Also back up to a folder…' : 'Choose a folder…'}
              </Button>
            {/if}
            {#if bkDest}
              <div class="freq">
                <span class="freq-lbl">How often?</span>
                <SegmentedControl options={BK_SCHEDULES} value={bkSchedule} size="sm" onchange={pickSchedule} />
              </div>
            {/if}
          </div>
          <p class="hint">Backups hold everything — drives, tags, places, settings. Change any
            of this later in <strong>Settings → Backup</strong>.</p>
        {:else}
          <p class="sub">Checking backup support…</p>
        {/if}

      {:else if step === 'track'}
        <div class="slide">
          <span class="slide-ico" style="color: var(--good)">
            <svg viewBox="0 0 24 24" aria-hidden="true">{@html navIcon('drives')}</svg>
          </span>
          <h2>Tracking runs itself</h2>
          <p class="sub">Leave it on <strong>Auto</strong> — drives start and stop themselves,
            sipping battery between them. The buttons in the header show what's happening:
            green means tracking, a car means you're driving right now.</p>
          <!-- Three states, and only one of them gets to say "on". This step used to claim
               "✓ Tracking is on" on every fresh install (it read the mode, which defaults to
               'auto') and so never showed its own button — the wizard's single most important
               control was unreachable, and users left setup having never started the logger. -->
          {#if native && s && !trackingRunning}
            <Button variant="primary" onclick={startTracking}>Turn on tracking</Button>
            {#if trackingFailed}
              <p class="warnline">⚠ Tracking didn't start. Check the grants on the previous
                step — Android won't let the logger run without them — then tap again.</p>
            {:else if !trackingOn}
              <p class="hint">Nothing is recorded until you do — this is the one step that
                matters.</p>
            {/if}
          {:else if native}
            <p class="allset">✓ Tracking is on and running</p>
          {/if}
        </div>

      {:else if step === 'review'}
        <div class="slide">
          <span class="slide-ico" style="color: var(--accent)">
            <svg viewBox="0 0 24 24" aria-hidden="true">{@html navIcon(hasSrv ? 'commute' : 'places')}</svg>
          </span>
          <h2>Every drive, mapped</h2>
          {#if hasSrv}
            <p class="sub"><strong>Drives</strong> is the log — tap any drive for its route,
              speed map, and stats. <strong>Commute</strong> compares the different ways you
              drive the same trip and shows which one actually wins. While driving, hit
              <strong>Mark</strong> on the live bar to stamp a waypoint.</p>
          {:else}
            <p class="sub"><strong>Drives</strong> is the log — tap any drive for its route,
              speed map, and stats. <strong>Places</strong> names the spots you stop at, so
              drives read as "Home → Work". While driving, hit <strong>Mark</strong> on the
              live bar to stamp a waypoint.</p>
          {/if}
        </div>

      {:else if step === 'mileage'}
        <div class="slide">
          <span class="slide-ico" style="color: var(--warn)">
            <svg viewBox="0 0 24 24" aria-hidden="true">{@html navIcon('mileage')}</svg>
          </span>
          <h2>Get paid for your miles</h2>
          <p class="sub"><strong>Mileage</strong> turns drives into money: tag them Business,
            Charity, or your own custom tags, and export an IRS-ready CSV at tax time. The app
            learns your routes and suggests the usual tag for you — or you can write rules that
            tag drives automatically.</p>
        </div>

      {:else if step === 'tags'}
        <h2>Pick your tags</h2>
        <p class="sub">Choose the categories you'll sort drives into. Tap to add or remove —
          rates are the IRS defaults, and you can rename, re-rate, or add more any time under
          <strong>Mileage → Manage tags</strong>.</p>

        <div class="tagpicks">
          {#each TAG_PRESETS as t}
            <button
              type="button"
              class="tagchip"
              class:on={tagPicks.has(t.name)}
              style="--tag: {t.color}"
              aria-pressed={tagPicks.has(t.name)}
              onclick={() => togglePick(t.name)}
            >
              <span class="dotc"></span>
              <span class="tname">{t.name}</span>
              {#if t.rate}<span class="trate">${t.rate.toFixed(2).replace(/0$/, '')}/mi</span>{/if}
              <span class="tmark">{tagPicks.has(t.name) ? '✓' : '+'}</span>
            </button>
          {/each}
          {#each customTags as c}
            <button
              type="button"
              class="tagchip on"
              style="--tag: {c.color}"
              aria-pressed="true"
              onclick={() => removeCustomTag(c.name)}
            >
              <span class="dotc"></span>
              <span class="tname">{c.name}</span>
              <span class="tmark">✕</span>
            </button>
          {/each}
        </div>

        <div class="tokenrow">
          <input class="dt-input" placeholder="Add your own…" bind:value={customName}
                 onkeydown={(e) => e.key === 'Enter' && addCustomTag()} />
          <Button size="sm" onclick={addCustomTag}>Add</Button>
        </div>
        <p class="hint">Every drive is filed under one of these (or left untagged as a to-do).
          <strong>Personal</strong> just marks a drive reviewed; the paid ones carry a $/mile rate.</p>

      {:else}
        <div class="hero">
          <!-- The wizard is not allowed to end on "you're all set" while the logger is off.
               That sentence, over a tracker that never started, is how a user ends up certain
               tracking works for weeks while nothing is recorded. If it isn't running, this
               screen says so and offers the button instead. -->
          {#if native && s && !trackingRunning}
            <h1 class="fx d1">One thing left</h1>
            <p class="fx d2">Tracking is <strong>off</strong>, so drivetime isn't recording
              anything yet. Turn it on and you're done — everything else already works.</p>
            <div class="hero-cta fx d3">
              <Button variant="primary" onclick={startTracking}>Turn on tracking</Button>
            </div>
            {#if trackingFailed}
              <p class="warnline">⚠ It didn't start — Android is missing a grant. Step back to
                <strong>permissions</strong> and finish them, then try again.</p>
            {/if}
            <p class="fx d3 replay">You can also turn it on any time from
              <strong>Settings → Tracking</strong>.</p>
          {:else}
            <h1 class="fx d1">You're all set</h1>
            <p class="fx d2">Just drive — drivetime handles the rest.</p>
            {#if native}
              <ul class="extras fx d3">
                <li><strong>Routines</strong> can drive the app: Samsung Modes &amp; Routines,
                  Tasker, or Home Assistant can start it, stop it, or drop a mark.
                  <em>Settings → Advanced → Automation.</em></li>
              </ul>
            {/if}
            <p class="fx d3 replay">Replay this walkthrough anytime from
              <strong>Settings → General</strong>.</p>
            <div class="hero-cta fx d4">
              <Button variant="primary" onclick={close}>Start driving</Button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/key}

  {#if step !== 'welcome'}
    <footer class="foot">
      <button class="nav-b" onclick={prev}>‹ Back</button>
      <div class="dots" aria-hidden="true">
        {#each STEPS as _, i}<span class="dot" class:on={i === idx}></span>{/each}
      </div>
      {#if step === 'done'}
        <span class="nav-spacer"></span>
      {:else}
        <button class="nav-b next" onclick={next}>Next ›</button>
      {/if}
    </footer>
  {/if}
</div>

<style>
  .wiz {
    position: fixed;
    inset: 0;
    z-index: 200;
    display: flex;
    flex-direction: column;
    background: var(--bg);
    animation: fadein 400ms var(--ease) both;
    overflow-y: auto;
    padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom);
  }
  .x {
    position: absolute;
    top: calc(var(--sp-4) + env(safe-area-inset-top));
    right: var(--sp-4);
    z-index: 1;
    width: 38px;
    height: 38px;
    border: 0;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-mut);
    font-size: var(--fs-16);
    cursor: pointer;
  }
  .x:hover { color: var(--text); background: var(--surface-2); }

  .body {
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    width: 100%;
    max-width: 460px;
    margin: 0 auto;
    padding: var(--sp-7) var(--sp-5);
    animation: fadein 240ms var(--ease) both;
  }

  /* ---- welcome / done hero ---- */
  .hero { text-align: center; }
  /* the new tile art bakes its own rounded corners + shadow — no CSS rounding needed.
     Theme-matched: pale tile on the light theme, navy tile on dark (explicit data-theme
     override first, else the OS preference). */
  .hero .mark {
    width: 120px;
    height: 120px;
    margin: 0 auto var(--sp-5);
    display: block;
  }
  .hero .mark-dark {
    display: none;
  }
  :global(html[data-theme='dark']) .hero .mark-light,
  :global(html[data-theme='oled']) .hero .mark-light {
    display: none;
  }
  :global(html[data-theme='dark']) .hero .mark-dark,
  :global(html[data-theme='oled']) .hero .mark-dark {
    display: block;
  }
  @media (prefers-color-scheme: dark) {
    :global(html:not([data-theme='light'])) .hero .mark-light {
      display: none;
    }
    :global(html:not([data-theme='light'])) .hero .mark-dark {
      display: block;
    }
  }
  .hero h1 {
    font-family: var(--font-display);
    font-size: var(--fs-34);
    font-weight: var(--fw-bold);
    letter-spacing: -0.02em;
    color: var(--text);
    margin: 0 0 var(--sp-3);
  }
  .hero h1 span { color: var(--accent); }
  .hero p {
    color: var(--text-dim);
    font-size: var(--fs-16);
    line-height: 1.55;
    margin: 0 0 var(--sp-6);
  }
  .hero-cta {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--sp-2);
  }
  /* "worth knowing" on the done screen: the features that need no setup, so they'd
     otherwise never be mentioned anywhere the user looks. */
  .hero .extras {
    list-style: none;
    margin: 0 0 var(--sp-5);
    padding: 0;
    text-align: left;
  }
  .hero .extras li {
    padding: var(--sp-3) 0;
    border-top: 1px solid var(--border);
    color: var(--text-dim);
    font-size: var(--fs-13);
    line-height: 1.5;
  }
  .hero .extras li:first-child { border-top: 0; }
  .hero .extras strong { color: var(--text); font-weight: var(--fw-semibold); }
  .hero .extras em { color: var(--text-mut); font-style: normal; }
  .hero p.replay {
    font-size: var(--fs-13);
    color: var(--text-mut);
  }

  /* the welcome fade-in: opacity is the base experience (reduced-motion safe);
     full motion adds a small rise */
  .fx { opacity: 0; animation: fadein 600ms var(--ease) forwards; }
  .d1 { animation-delay: 100ms; }
  .d2 { animation-delay: 350ms; }
  .d3 { animation-delay: 600ms; }
  .d4 { animation-delay: 900ms; }
  @keyframes fadein {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @media (prefers-reduced-motion: no-preference) {
    .fx { transform: translateY(12px); animation-name: fadeup; }
    @keyframes fadeup {
      from { opacity: 0; transform: translateY(12px); }
      to { opacity: 1; transform: translateY(0); }
    }
  }

  /* ---- step pages ---- */
  h2 {
    font-family: var(--font-display);
    font-size: var(--fs-26);
    font-weight: var(--fw-bold);
    letter-spacing: -0.02em;
    color: var(--text);
    margin: 0 0 var(--sp-3);
  }
  .opt {
    vertical-align: middle;
    margin-left: var(--sp-2);
    padding: 3px 9px;
    border-radius: var(--r-pill);
    background: var(--surface-3);
    color: var(--text-dim);
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    letter-spacing: 0;
  }
  .sub {
    color: var(--text-dim);
    font-size: var(--fs-14);
    line-height: 1.55;
    margin: 0 0 var(--sp-4);
  }
  .hint {
    color: var(--text-mut);
    font-size: var(--fs-12);
    line-height: 1.5;
    margin: var(--sp-4) 0 0;
  }

  .slide { text-align: center; }
  .slide-ico {
    display: grid;
    place-items: center;
    width: 72px;
    height: 72px;
    margin: 0 auto var(--sp-5);
    border-radius: var(--r-lg);
    background: var(--surface-2);
    box-shadow: var(--sh-sm);
  }
  .slide-ico svg { width: 40px; height: 40px; fill: currentColor; }

  /* ---- the car step's name field, sitting above its device checklist ---- */
  .carname { display: block; margin: 0 0 var(--sp-4); }
  .carlbl {
    display: block; margin-bottom: var(--sp-2);
    font-size: var(--fs-13); font-weight: var(--fw-semibold); color: var(--text-dim);
  }
  .carname .dt-input { width: 100%; }

  /* ---- permission checklist (Settings' idiom) ---- */
  .checks { list-style: none; margin: 0 0 var(--sp-3); padding: 0; }
  .checks li {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-3) 0;
    border-top: 1px solid var(--border);
  }
  .checks li:first-child { border-top: 0; }
  .ck { width: 1.2em; text-align: center; font-weight: var(--fw-bold); color: var(--warn); }
  .ck.ok { color: var(--good); }
  .ck-label { flex: 1; font-weight: var(--fw-medium); color: var(--text); }
  .grant {
    flex: none;
    border: 0;
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: var(--fw-semibold);
    font-size: var(--fs-12);
    cursor: pointer;
    padding: 6px 14px;
    border-radius: var(--r-pill);
  }
  .oem {
    color: var(--text-dim);
    font-size: var(--fs-13);
    line-height: 1.5;
    margin: 0 0 var(--sp-2);
  }
  .allset {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: var(--sp-2) 0 0;
    padding: 6px 12px;
    border-radius: var(--r-pill);
    background: var(--good-soft);
    color: var(--good);
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
  }

  /* The start didn't take (a grant is missing). Amber, not red: it's recoverable, and the
     next line says exactly how. */
  .warnline {
    margin: var(--sp-3) 0 0;
    color: var(--warn);
    font-size: var(--fs-13);
    line-height: 1.5;
  }
  .warnline strong { font-weight: var(--fw-semibold); }

  /* ---- backup step: destination buttons stacked, then the frequency picker ---- */
  .pair-actions { display: flex; flex-direction: column; gap: var(--sp-3); align-items: flex-start; }

  /* ---- tags step: toggleable preset chips + an add-your-own row ---- */
  .tagpicks {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin: 0 0 var(--sp-4);
  }
  .tagchip {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    min-height: 40px;
    padding: 8px 14px;
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    background: var(--surface-2);
    color: var(--text-dim);
    font-size: var(--fs-14);
    font-weight: var(--fw-medium);
    cursor: pointer;
    transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .tagchip.on {
    border-color: var(--tag);
    background: color-mix(in srgb, var(--tag) 14%, var(--surface-2));
    color: var(--text);
  }
  .tagchip .dotc {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--tag);
    flex: none;
  }
  .tagchip .tname { font-weight: var(--fw-semibold); }
  .tagchip .trate { color: var(--text-mut); font-size: var(--fs-12); }
  .tagchip .tmark {
    margin-left: 2px;
    color: var(--text-mut);
    font-weight: var(--fw-bold);
  }
  .tagchip.on .tmark { color: var(--tag); }
  .tokenrow { display: flex; gap: var(--sp-2); align-items: center; width: 100%; }
  .tokenrow .dt-input { flex: 1; min-width: 0; }

  /* ---- backup step: frequency picker under its own label ---- */
  .freq {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
  .freq-lbl {
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    color: var(--text);
  }

  /* ---- footer: Back · dots · Next ---- */
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    width: 100%;
    max-width: 460px;
    margin: 0 auto;
    padding: var(--sp-4) var(--sp-5) calc(var(--sp-5) + env(safe-area-inset-bottom));
  }
  .nav-b {
    min-width: 72px;
    min-height: 44px;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    text-align: left;
  }
  .nav-b.next { color: var(--accent); text-align: right; }
  .nav-b:hover { color: var(--text); }
  .nav-b.next:hover { color: var(--accent-strong); }
  .nav-spacer { min-width: 72px; }
  .dots { display: flex; gap: 7px; }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--surface-3);
    transition: background var(--dur-fast) var(--ease);
  }
  .dot.on { background: var(--accent); }
</style>
