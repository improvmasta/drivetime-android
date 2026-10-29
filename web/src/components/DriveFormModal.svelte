<script>
  // Add / edit a MANUAL drive — one the user typed in rather than one the phone tracked
  // (lib/manual.js). The tester's case: a driving business where some trips get logged after the
  // fact, and those miles are still deductible.
  //
  // The form's whole job is to be quick enough that a driver will actually use it at the end of a
  // long day, and honest enough that what it produces can go on a tax return. So:
  //
  //  * NOW is the default. Date and time land pre-filled, and Today/Yesterday are one tap — the
  //    overwhelmingly common case (logging a drive you just made) should need no date entry at all.
  //  * The pickers are NATIVE (`type="date"` / `type="time"`). On the phone that is Android's own
  //    calendar and clock — the thing the user already knows how to drive — and it is a far better
  //    control than anything we would build. A custom picker here would be worse and bigger.
  //  * End time and duration FILL EACH OTHER IN. Some drivers know when they got back; some know
  //    it took 40 minutes. Either one gives us the other, and one of the two is required (a drive
  //    with no end can't be declared to the server and loses its protection from tombstones —
  //    manual.js).
  //  * Distance is the field that becomes MONEY, so it is never silently guessed. It is
  //    auto-filled, but always labelled with where the number came from: a real road route, this
  //    driver's own history of the same trip, or a straight-line estimate he must confirm.
  //  * Everything optional is out of the way. Odometer is behind one unobtrusive tap; tag,
  //    vehicle and note sit below the fold. A driver who just wants "yesterday, 14 miles, work"
  //    types three things and saves.
  import Modal from './Modal.svelte'
  import ConfirmDialog from './ConfirmDialog.svelte'
  import Switch from './Switch.svelte'
  import TripMap from './TripMap.svelte'
  import AddressField from './AddressField.svelte'
  import TagPopover from './TagPopover.svelte'
  import VehiclePicker from './VehiclePicker.svelte'
  import { tags, vehicles } from '../lib/stores.js'
  import { distUnit, isMetric, kmToDisplay } from '../lib/units.js'
  import { routeBetween, crowRoute, historicalDistanceKm } from '../lib/route.js'
  import { distanceSanity, overlappingDrives, recordToDraft } from '../lib/manual.js'
  import { saveManualDrive, deleteManualDrive } from '../lib/driveActions.js'
  import { tagDrives } from '../lib/driveActions.js'
  import { setVehicleForDrive } from '../lib/vehicles.js'
  import { getAll } from '../lib/idb.js'
  import { KM_TO_MI } from '../lib/segment.js'

  // `edit` — an existing manual_drives record to reopen. `seed` — a drive to duplicate from.
  let { edit = null, seed = null, onclose = null, ondone = null } = $props()

  const MI_TO_KM = 1 / KM_TO_MI
  const toKm = (v) => (isMetric() ? v : v * MI_TO_KM)
  const fromKm = (km) => (km == null ? '' : round1(kmToDisplay(km)))
  const round1 = (v) => Math.round(v * 10) / 10

  // ---- draft state -------------------------------------------------------------------------
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const dateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const timeStr = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`

  const init = edit ? recordToDraft(edit) : null
  const seeded = seed ? recordToDraft(seed) : null
  const base = init || seeded

  // A duplicate lands on TODAY at the same clock time — that is what "log the same run again"
  // means. An edit keeps its own date.
  const startD = init?.start_ts ? new Date(init.start_ts * 1000) : now

  let date = $state(init ? dateStr(startD) : dateStr(now))
  let startTime = $state(
    init ? timeStr(startD) : seeded?.start_ts ? timeStr(new Date(seeded.start_ts * 1000)) : timeStr(now)
  )
  let endTime = $state(init?.end_ts ? timeStr(new Date(init.end_ts * 1000)) : '')
  let durationMin = $state(
    init?.end_ts ? String(Math.round((init.end_ts - init.start_ts) / 60)) : ''
  )
  let start = $state(base?.start || null)
  let end = $state(base?.end || null)
  let distance = $state(base?.distance_km != null ? String(fromKm(base.distance_km)) : '')
  let note = $state(init?.note || '')
  let roundTrip = $state(false)
  let odoOpen = $state(!!(init?.start_odo || init?.end_odo))
  let startOdo = $state(init?.start_odo != null ? String(init.start_odo) : '')
  let endOdo = $state(init?.end_odo != null ? String(init.end_odo) : '')
  let tagId = $state(null)
  let vehicleId = $state(null)
  let confirmDel = $state(false)
  let saving = $state(false)

  // Tag / vehicle are picked through the app's own themed pop-ups (TagPopover / VehiclePicker),
  // opened against these trigger buttons — not a bare native <select>.
  let tagAnchor = $state(null)
  let vehAnchor = $state(null)
  let tagOpen = $state(false)
  let vehOpen = $state(false)
  const currentTag = $derived($tags.find((t) => t.id === tagId) || null)
  const currentVehicle = $derived($vehicles.find((v) => v.id === vehicleId) || null)

  // where the distance in the box came from — shown next to it, never hidden
  let distSrc = $state(base?.path_src === 'route' ? 'route' : null)
  let path = $state(base?.path || [])
  let pathSrc = $state(base?.path_src || 'crow')
  let routing = $state(false)
  let overlaps = $state([])

  // The existing tag/vehicle of the drive being edited (they're overlays, keyed by start_ts).
  $effect(() => {
    if (!init?.start_ts) return
    let cancelled = false
    ;(async () => {
      const [purposes, tvs] = await Promise.all([getAll('trip_purpose'), getAll('trip_vehicle')])
      if (cancelled) return
      tagId = purposes.find((p) => p.start_ts === init.start_ts)?.tag_id ?? null
      vehicleId = tvs.find((v) => v.start_ts === init.start_ts)?.vehicle_id ?? null
    })()
    return () => (cancelled = true)
  })

  // ---- time: end ⇄ duration ------------------------------------------------------------------
  // Whichever the user touched last is the truth, and it writes the other. Guarded against the
  // loop that would otherwise have each $effect re-trigger the other forever.
  const toTs = (d, t) => (d && t ? Math.floor(new Date(`${d}T${t}:00`).getTime() / 1000) : null)

  let startTs = $derived(toTs(date, startTime))

  function onEndTime() {
    const s = startTs
    const e = toTs(date, endTime)
    if (s == null || e == null) return
    // An end time before the start means the drive crossed midnight — the honest reading, and
    // far more likely than a typo for anyone driving an evening shift.
    const mins = Math.round(((e < s ? e + 86400 : e) - s) / 60)
    durationMin = mins > 0 ? String(mins) : ''
  }

  function onDuration() {
    const s = startTs
    const m = Number(durationMin)
    if (s == null || !Number.isFinite(m) || m <= 0) return
    endTime = timeStr(new Date((s + m * 60) * 1000))
  }

  let endTs = $derived.by(() => {
    const s = startTs
    const m = Number(durationMin)
    if (s == null || !Number.isFinite(m) || m <= 0) return null
    return s + m * 60
  })

  // ---- distance: route it, or look it up in the driver's own history --------------------------
  //
  // Runs when both endpoints exist. Order matters — the most trustworthy source wins:
  //   1. a real routed road distance (a router measured it)
  //   2. this driver's own median distance for the same trip (he measured it, repeatedly)
  //   3. straight-line (nobody measured it — labelled as an estimate, must be confirmed)
  async function resolveRoute() {
    if (!start || !end) {
      path = []
      distSrc = null
      return
    }
    routing = true
    try {
      const drives = await getAll('detail_trips').catch(() => [])
      const hist = historicalDistanceKm(drives, start, end)
      const r = await routeBetween(start, end)
      path = r?.path || []
      pathSrc = r?.src || 'crow'

      // Don't clobber a distance the user typed himself.
      if (userTypedDistance) return

      if (r?.src === 'route' && r.distance_km > 0) {
        distance = String(fromKm(r.distance_km))
        distSrc = 'route'
      } else if (hist) {
        distance = String(fromKm(hist.distance_km))
        distSrc = `history:${hist.n}`
      } else if (r?.distance_km > 0) {
        distance = String(fromKm(r.distance_km))
        distSrc = 'crow'
      }
    } finally {
      routing = false
    }
  }

  let userTypedDistance = $state(false)

  $effect(() => {
    // depend on both endpoints
    start
    end
    resolveRoute()
  })

  // ---- odometer ------------------------------------------------------------------------------
  // Deliberately NOT chained to a running per-vehicle reading. A stored odometer drifts (a drive
  // logged in another car, a trip never logged at all), and a drifting number that silently feeds
  // every future distance is worse than no number. These two readings describe THIS drive, are
  // stored with it for the audit trail, and are used for exactly one thing: subtracting.
  $effect(() => {
    const a = Number(startOdo)
    const b = Number(endOdo)
    if (!odoOpen) return
    if (!Number.isFinite(a) || !Number.isFinite(b) || !startOdo || !endOdo) return
    if (b <= a) return
    distance = String(round1(b - a))
    distSrc = 'odometer'
    userTypedDistance = true
  })

  // ---- overlap check -------------------------------------------------------------------------
  // A manual drive laid over one the phone already tracked double-counts the miles. On a tax
  // return that is the expensive kind of mistake — so we say so, loudly, and still let him save:
  // logging a second vehicle's trip over the same window is legitimate and only he knows it.
  $effect(() => {
    const s = startTs
    const e = endTs
    if (s == null || e == null) {
      overlaps = []
      return
    }
    let cancelled = false
    overlappingDrives(s, e, { ignoreStartTs: init?.start_ts ?? null })
      .then((r) => !cancelled && (overlaps = r))
      .catch(() => {})
    return () => (cancelled = true)
  })

  // ---- validation ----------------------------------------------------------------------------
  let distKm = $derived(Number(distance) > 0 ? toKm(Number(distance)) : null)
  let sanity = $derived(
    start && end && distKm ? distanceSanity({ start, end, distance_km: distKm }) : null
  )
  let canSave = $derived(startTs != null && endTs != null && distKm > 0 && !saving)

  const previewTrip = $derived(path.length ? { path: JSON.stringify(path) } : null)

  function setDay(offset) {
    const d = new Date()
    d.setDate(d.getDate() + offset)
    date = dateStr(d)
  }

  const isToday = $derived(date === dateStr(new Date()))
  const isYesterday = $derived.by(() => {
    const d = new Date()
    d.setDate(d.getDate() - 1)
    return date === dateStr(d)
  })

  const distLabel = $derived.by(() => {
    if (routing) return 'finding route…'
    if (distSrc === 'route') return 'from the road route'
    if (distSrc === 'odometer') return 'from the odometer'
    if (distSrc?.startsWith('history:')) {
      const n = distSrc.split(':')[1]
      return `your usual for this trip (${n} drive${n === '1' ? '' : 's'})`
    }
    if (distSrc === 'crow') return 'straight-line estimate — check it'
    return null
  })

  // ---- save ----------------------------------------------------------------------------------
  //
  // A round trip is TWO drives, not one with the distance doubled. Each leg then has real
  // endpoints, a real map and its own time, stands on its own in an audit, and can be tagged or
  // deleted separately. One row claiming to start and end in the same place with double the
  // distance of the line drawn under it is a row that is awkward to defend.
  async function save() {
    if (!canSave) return
    saving = true
    try {
      const legs = [{
        start_ts: startTs,
        end_ts: endTs,
        distance_km: distKm,
        start, end,
        path, path_src: pathSrc,
        start_odo: odoOpen && startOdo ? Number(startOdo) : null,
        end_odo: odoOpen && endOdo ? Number(endOdo) : null,
        note: note.trim() || null,
      }]

      if (roundTrip && start && end) {
        // The return leg departs when the outbound arrived. The user can move it afterwards; what
        // matters is that it never OVERLAPS the outbound, which would double-count on its own.
        const back = {
          ...legs[0],
          start_ts: endTs,
          end_ts: endTs + (endTs - startTs),
          start: end,
          end: start,
          path: [...path].reverse(),
          // The odometer readings describe the outbound leg only — carrying them onto the return
          // would claim readings that were never taken.
          start_odo: null,
          end_odo: null,
        }
        legs.push(back)
      }

      for (const leg of legs) {
        await saveManualDrive(leg, { silent: true, isEdit: !!init })
        // Tag and vehicle are ordinary start_ts overlays with their own actions — the same code
        // path a tracked drive uses, so a manual drive is classified identically and keeps its
        // tag through an edit (the overlay key never moves).
        if (tagId) await tagDrives([`M${leg.start_ts}`], tagId, { startTss: [leg.start_ts], silent: true })
        if (vehicleId) await setVehicleForDrive(leg.start_ts, vehicleId)
      }
      ondone?.()
      onclose?.()
    } finally {
      saving = false
    }
  }

  async function doDelete() {
    await deleteManualDrive(init.start_ts, { done: ondone })
    confirmDel = false
    onclose?.()
  }
</script>

<Modal title={init ? 'Edit Drive' : 'Add Drive'} {onclose} wide>
  <p class="lead">
    {init
      ? 'A drive you entered by hand. Its miles count toward your mileage log; its speeds were never measured.'
      : 'Log a drive the tracker missed. It counts toward your mileage and your totals — but nothing here is measured, so it never affects your speed averages.'}
  </p>

  <!-- WHEN ------------------------------------------------------------------------------------>
  <div class="field">
    <span class="flbl">When</span>
    <!-- Date carries its two shortcuts on the same line: Today/Yesterday as small suggestion
         chips to its right, not full-size buttons competing with the field. -->
    <div class="whenrow">
      <input class="tinput" type="date" bind:value={date} aria-label="Date" />
      <div class="daychips">
        <button class="chip" class:on={isToday} onclick={() => setDay(0)}>Today</button>
        <button class="chip" class:on={isYesterday} onclick={() => setDay(-1)}>Yesterday</button>
      </div>
    </div>
    <div class="row3">
      <label class="sub">
        <span class="slbl">Start</span>
        <input class="tinput" type="time" bind:value={startTime} />
      </label>
      <label class="sub">
        <span class="slbl">End</span>
        <input class="tinput" type="time" bind:value={endTime} oninput={onEndTime} />
      </label>
      <label class="sub">
        <span class="slbl">Duration <span class="fhint">min</span></span>
        <input class="tinput num" type="number" inputmode="numeric" min="1" placeholder="45"
               bind:value={durationMin} oninput={onDuration} />
      </label>
    </div>
    <p class="fhint pad">Fill in either end or duration — the other follows.</p>
  </div>

  <!-- WHERE ----------------------------------------------------------------------------------->
  <div class="field">
    <span class="flbl">From</span>
    <AddressField bind:value={start} placeholder="Start address or saved place" />
  </div>
  <div class="field">
    <span class="flbl">To</span>
    <AddressField bind:value={end} placeholder="Destination address or saved place" />
  </div>

  {#if previewTrip}
    <div class="field">
      <div class="mapwrap" class:est={pathSrc !== 'route'}>
        <TripMap trip={previewTrip} series={[]} />
      </div>
      <p class="fhint pad">
        {#if pathSrc === 'route'}
          Real road route.
        {:else}
          Straight line — we couldn't route this, so the map is a guide, not the path you drove.
        {/if}
      </p>
    </div>
  {/if}

  <!-- DISTANCE — the field that becomes money -------------------------------------------------->
  <div class="field">
    <span class="flbl">
      Distance
      {#if distLabel}<span class="fhint" class:warn={distSrc === 'crow'}>· {distLabel}</span>{/if}
    </span>
    <div class="distrow">
      <div class="unitbox">
        <input class="tinput num" type="number" inputmode="decimal" step="0.1" min="0"
               placeholder="0.0" bind:value={distance}
               oninput={() => { userTypedDistance = true; distSrc = null }} />
        <span class="unit">{distUnit()}</span>
      </div>
      {#if !odoOpen}
        <button class="linkbtn" onclick={() => (odoOpen = true)}>Use odometer</button>
      {/if}
    </div>

    {#if odoOpen}
      <div class="odo">
        <div class="row3">
          <label class="sub">
            <span class="slbl">Start odometer</span>
            <input class="tinput num" type="number" inputmode="decimal" placeholder="84,120"
                   bind:value={startOdo} />
          </label>
          <label class="sub">
            <span class="slbl">End odometer</span>
            <input class="tinput num" type="number" inputmode="decimal" placeholder="84,134"
                   bind:value={endOdo} />
          </label>
        </div>
        <button class="linkbtn" onclick={() => { odoOpen = false; startOdo = ''; endOdo = '' }}>
          Hide odometer
        </button>
      </div>
    {/if}

    {#if sanity}
      <p class="warnbox">{sanity}</p>
    {/if}
  </div>

  <!-- ROUND TRIP ------------------------------------------------------------------------------>
  {#if start && end && !init}
    <div class="field switchrow">
      <div class="swtext">
        <span class="flbl nomb">Round trip</span>
        <span class="fhint">Also log the drive back — as its own drive, so each leg stands alone.</span>
      </div>
      <Switch on={roundTrip} label="Round trip" onchange={(v) => (roundTrip = v)} />
    </div>
  {/if}

  <!-- OPTIONAL -------------------------------------------------------------------------------->
  <div class="row3">
    <div class="sub">
      <span class="slbl">Tag <span class="fhint">optional</span></span>
      <button class="pickbtn" bind:this={tagAnchor} onclick={() => (tagOpen = true)}>
        {#if currentTag}
          <span class="pdot" style="--pc:{currentTag.color}"></span>
          <span class="pname">{currentTag.name}</span>
        {:else}
          <span class="pmut">Unclassified</span>
        {/if}
        <span class="pcar" aria-hidden="true">▾</span>
      </button>
    </div>
    {#if $vehicles.length}
      <div class="sub">
        <span class="slbl">Vehicle <span class="fhint">optional</span></span>
        <button class="pickbtn" bind:this={vehAnchor} onclick={() => (vehOpen = true)}>
          {#if currentVehicle}
            <span class="pdot" style="--pc:{currentVehicle.color || '#8b98a8'}"></span>
            <span class="pname">{currentVehicle.name || 'Vehicle'}</span>
          {:else}
            <span class="pmut">None</span>
          {/if}
          <span class="pcar" aria-hidden="true">▾</span>
        </button>
      </div>
    {/if}
  </div>

  <label class="field">
    <span class="flbl">Note <span class="fhint">optional</span></span>
    <input class="tinput" bind:value={note} placeholder="e.g. Client visit — Dorchester" />
  </label>

  <!-- OVERLAP WARNING — the double-counting trap ----------------------------------------------->
  {#if overlaps.length}
    <div class="overlap">
      <strong>This overlaps {overlaps.length} drive{overlaps.length > 1 ? 's' : ''} you already have.</strong>
      <span>Saving both would count those miles twice. Fine if it was a different vehicle — otherwise check the time.</span>
    </div>
  {/if}

  {#snippet foot()}
    {#if init}<button class="del" onclick={() => (confirmDel = true)}>Delete</button>{/if}
    <span class="hspace"></span>
    <button class="cancel" onclick={onclose}>Cancel</button>
    <button class="save" disabled={!canSave} onclick={save}>
      {saving ? 'Saving…' : init ? 'Save' : roundTrip ? 'Add 2 Drives' : 'Add Drive'}
    </button>
  {/snippet}
</Modal>

{#if tagOpen}
  <TagPopover
    anchor={tagAnchor}
    pickerOnly
    row={{ tag_id: tagId }}
    tags={$tags}
    onclassify={(tid) => { tagId = tid; tagOpen = false }}
    onclose={() => (tagOpen = false)} />
{/if}
{#if vehOpen}
  <VehiclePicker
    anchor={vehAnchor}
    value={vehicleId}
    vehicles={$vehicles}
    onpick={(id) => (vehicleId = id)}
    onclose={() => (vehOpen = false)} />
{/if}

{#if confirmDel}
  <ConfirmDialog title="Delete this drive?"
    message="It was entered by hand, so there is no GPS to rebuild it from. This can't be undone."
    confirmLabel="Delete" onconfirm={doDelete} oncancel={() => (confirmDel = false)} />
{/if}

<style>
  .lead {
    margin: 0 0 var(--sp-4);
    font-size: var(--fs-13);
    line-height: 1.5;
    color: var(--text-dim);
  }

  .field { margin-top: var(--sp-4); }
  .field:first-of-type { margin-top: 0; }
  .flbl {
    display: block;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text-dim);
    margin-bottom: var(--sp-2);
  }
  .flbl.nomb { margin-bottom: 2px; }
  .fhint {
    font-size: var(--fs-12);
    color: var(--text-mut);
    font-weight: var(--fw-normal);
  }
  .fhint.warn { color: var(--warn); }
  .fhint.pad { margin: var(--sp-2) 0 0; }

  .tinput {
    width: 100%;
    height: 44px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-14);
  }
  .tinput:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  /* Numerals line up when you're checking a distance against a receipt. */
  .num { font-variant-numeric: tabular-nums; }
  /* The native date/time pickers are the point — Android's own calendar and clock beat anything
     we'd build. Just make their indicator visible in the dark theme, which it isn't by default. */
  .tinput[type='date']::-webkit-calendar-picker-indicator,
  .tinput[type='time']::-webkit-calendar-picker-indicator {
    filter: invert(0.6);
    cursor: pointer;
  }

  /* Date + its two shortcuts on one line; the field takes the room, the chips sit at the end. */
  .whenrow { display: flex; align-items: center; gap: var(--sp-3); }
  .whenrow .tinput { flex: 1 1 auto; min-width: 0; }
  .whenrow .daychips { flex: none; }

  /* Today / Yesterday — the two dates a drive is actually logged on. Suggestion chips, not
     form buttons: smaller, quieter, pill-shaped, so they read as shortcuts beside the field. */
  .daychips { display: flex; gap: 6px; }
  .chip {
    height: 28px;
    padding: 0 11px;
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    background: transparent;
    color: var(--text-mut);
    font: inherit;
    font-size: var(--fs-12);
    font-weight: var(--fw-medium);
    cursor: pointer;
    white-space: nowrap;
  }
  .chip.on {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
    background: var(--accent-soft);
  }

  /* Tag / vehicle triggers — themed to match the form's inputs, not a native <select>. They
     show the current pick (coloured dot + name) and open the app's own pop-up chooser. */
  .pickbtn {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 44px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-14);
    text-align: left;
    cursor: pointer;
  }
  .pdot { flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--pc, var(--text-mut)); }
  .pname { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pmut { flex: 1 1 auto; min-width: 0; color: var(--text-mut); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pcar { flex: none; color: var(--text-mut); font-size: 9px; }

  .row3 { display: flex; gap: var(--sp-3); margin-top: var(--sp-2); }
  .sub { flex: 1 1 0; min-width: 0; display: block; }
  .slbl {
    display: block;
    font-size: var(--fs-12);
    color: var(--text-mut);
    font-weight: var(--fw-medium);
    margin-bottom: 5px;
  }

  /* the unit rides inside the box, so the number and its unit read as one value */
  .distrow { display: flex; align-items: center; gap: var(--sp-3); }
  .unitbox { position: relative; flex: 1 1 auto; min-width: 0; }
  .unitbox .tinput { padding-right: 42px; }
  .unit {
    position: absolute;
    right: 12px;
    top: 50%;
    transform: translateY(-50%);
    font-size: var(--fs-13);
    color: var(--text-mut);
    pointer-events: none;
  }

  /* "Use odometer" — present, but never in the way. A quiet text button, not a field. */
  .linkbtn {
    flex: none;
    border: 0;
    background: none;
    padding: 0;
    color: var(--accent);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    white-space: nowrap;
  }
  .odo { margin-top: var(--sp-2); }
  .odo .linkbtn { margin-top: var(--sp-2); }

  .mapwrap {
    height: 170px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    overflow: hidden;
  }
  /* A straight line is not a route. Fade it back so it never reads as a recorded path. */
  .mapwrap.est { opacity: 0.85; border-style: dashed; }

  .switchrow { display: flex; align-items: center; gap: var(--sp-3); }
  .swtext { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }

  .warnbox {
    margin: var(--sp-2) 0 0;
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--r-sm);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: var(--fs-12);
    line-height: 1.5;
  }

  /* The double-count trap gets the loudest box on the form — it is the one mistake here that
     costs real money on a tax return. */
  .overlap {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: var(--sp-4);
    padding: var(--sp-3);
    border: 1px solid color-mix(in srgb, var(--warn) 45%, var(--border));
    border-radius: var(--r-sm);
    background: var(--warn-soft);
    font-size: var(--fs-12);
    line-height: 1.5;
    color: var(--text);
  }
  .overlap strong { font-weight: var(--fw-semibold); color: var(--warn); }
  .overlap span { color: var(--text-dim); }

  /* the Modal's footer lays these out; these are just the skins (matching VehicleSection) */
  .hspace { flex: 1 1 auto; }
  .del, .cancel, .save {
    min-height: 40px;
    padding: 0 16px;
    border-radius: var(--r-sm);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .cancel { border: 1px solid var(--border); background: var(--surface-2); color: var(--text-dim); }
  .del {
    border: 1px solid color-mix(in srgb, var(--bad) 45%, var(--border));
    background: transparent;
    color: var(--bad);
  }
  .save { border: 1px solid transparent; background: var(--accent); color: var(--accent-contrast); }
  .save:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
