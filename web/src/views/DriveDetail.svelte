<script>
  import { push, replace, querystring } from 'svelte-spa-router'
  import { fade, fly, slide } from 'svelte/transition'
  import { api, hasServer, syncPullEnabled } from '../lib/api.js'
  import { attachElevation } from '../lib/elevation.js'
  import { tripLocal, tripSeriesLocal, driveIdSpanning, adjacentDriveIds } from '../lib/sync.js'
  import {
    unmergeDrive, splitDrive, unsplitDrive, deleteDrives,
    tagDrives, excludeDrives, saveDriveNote,
  } from '../lib/driveActions.js'
  import { swr } from '../lib/netcache.js'
  import { swipesteps } from '../lib/swipenav.js'
  import { toast, tags, loadTags, vehicles, loadVehicles, vehiclesById, drivesRev } from '../lib/stores.js'
  import { setVehicleForDrive } from '../lib/vehicles.js'
  import { hm, hms, durList, durClock, dist1, distMi1, distUnit, spd, speedUnit, clockS, clockHM } from '../lib/format.js'
  import { usd, tagById, tagAbbr } from '../lib/purpose.js'
  import Button from '../components/Button.svelte'
  import Chart from '../components/Chart.svelte'
  import Tabs from '../components/Tabs.svelte'
  import TripMap from '../components/TripMap.svelte'
  import EngineTab from '../components/EngineTab.svelte'
  import MarkerEditor from '../components/MarkerEditor.svelte'
  import EndpointPopover from '../components/EndpointPopover.svelte'
  import TagPopover from '../components/TagPopover.svelte'
  import ConfirmDialog from '../components/ConfirmDialog.svelte'
  import VehiclePicker from '../components/VehiclePicker.svelte'
  import EmptyState from '../components/EmptyState.svelte'
  import Icon from '../components/Icon.svelte'
  import DriveFormModal from '../components/DriveFormModal.svelte'
  import { isManual, getManual } from '../lib/manual.js'
  import { deleteManualDrive } from '../lib/driveActions.js'
  import { pathEnds } from '../lib/localmileage.js'
  import { ICONS } from '../lib/icons.js'
  import { getPref, setPref } from '../lib/prefs.js'
  import { speedChartConfig } from '../lib/tripCharts.js'
  import { applyCandidate, savePlaceLabel } from '../lib/placeLabel.js'
  import { markersFor, previewMarker } from '../lib/markers.js'
  import { computeLegs } from '../lib/legs.js'
  import { accumulate } from '../lib/segment.js'

  let { params } = $props()
  let id = $derived(params?.id)

  let trip = $state(null)
  let insight = $state(null) // the drive's comparable-leg verdict (leggraph.driveInsight)
  let series = $state([])
  let overview = $state(null) // for the "vs typical" comparison
  let hover = $state(null) // shared scrub index into `series` — links map ↔ chart
  let pinned = $state(null) // series index the user latched on the route (MARKERS.md §5)
  let markers = $state([]) // this drive's waypoints, resolved by ts range
  let editMarker = $state(null) // the marker whose name dialog is open
  let newMarker = $state(null) // a not-yet-placed marker ({ ts, lat, lon, index }) the create dialog is naming
  let loading = $state(true)
  let stopEdits = $state({})
  let editing = $state(null) // which endpoint's rename pop-up is open: 'start' | 'end' | null
  // The pop-ups open against the control you touched (Popover), so the control has to be kept:
  // the endpoint chip you tapped, and the tag badge.
  let epEls = $state({}) // { start, end } → the two chips
  let tagEl = $state(null)
  let actionsOpen = $state(false) // the ⋯ overflow menu (drops down from the toolbar)
  let actRoot // its anchor, for outside-press close
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  // Close when a press lands outside or on Escape (capture-phase, only while open —
  // same pattern as components/Dropdown.svelte).
  $effect(() => {
    if (!actionsOpen) return
    const onDown = (e) => { if (actRoot && !actRoot.contains(e.target)) actionsOpen = false }
    const onKey = (e) => { if (e.key === 'Escape') actionsOpen = false }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  })
  let confirmDelete = $state(false)
  let tagOpen = $state(false) // the tag pop-up is open
  let vehOpen = $state(false) // the vehicle picker is open
  let vehEl = $state(null) // the car button it opens against
  let adj = $state({ prevId: null, nextId: null }) // prev/next drive ids for the chevrons

  // The hero's third line — the speed stats — is folded away by default. Distance, Time, Started
  // and Arrived are what you open a drive to see; Avg/Top/Hwy are what you open it to study, and
  // they were costing the page a whole line of height on every visit for the sake of the second
  // case. Remembered, like the Drives cluster's.
  let statsOpen = $state(getPref('dt_drive_stats', '0') === '1')
  function setStatsOpen(v) {
    statsOpen = v
    setPref('dt_drive_stats', v ? '1' : '0')
  }
  // A split always hands this drive's mileage tag to the new piece — a business driver cutting a
  // run wants both halves classified the same. This had a toggle in the pin UI; it was cut for
  // the strip's space (its remembered default was on, and a wrong inheritance is a one-tap fix
  // in Mileage).

  // "drag" on a phone, "click" on a mouse — the route gesture hint has to name the gesture the
  // person holding the thing can actually make (TripMap binds a touch scrub OR a map click).
  const touch = window.matchMedia?.('(hover: none)')?.matches

  // context from the opener: ?tab= picks the starting tab, ?from= reframes the back label.
  const openQuery = new URLSearchParams($querystring || '')
  const fromParam = openQuery.get('from') // 'mileage' | 'commute' | null
  const backLabel = fromParam === 'mileage' ? 'Mileage' : fromParam === 'commute' ? 'Route' : 'Drives'
  let tab = $state(openQuery.get('tab') || 'speed') // speed | legs | roads | engine

  // Versioned: the component is REUSED when only the :id param changes (Split/Rejoin
  // push a new id), so a slow response for the previous drive must not paint onto
  // the new one — the old series once landed on the next drive's chart/heatmap.
  let loadSeq = 0
  async function load() {
    const seq = ++loadSeq
    loading = true
    series = []
    hover = null
    pinned = null
    editMarker = null
    newMarker = null
    editing = null
    actionsOpen = false
    confirmDelete = false
    tagOpen = false
    loadTags()
    loadVehicles()

    // A settled drive never changes: its stats, path, roads, engine and speed series are
    // replicated (trip_extra) precisely so this page renders with no server. Read the replica
    // first and paint it; the server pass may only FILL what the phone genuinely can't compute.
    //
    // The rule is fill-only, inverted from the old server-wins merge (LOCAL_FIRST.md): a
    // key the local row already has a value for is NEVER replaced by the server's answer — the
    // phone renders only its own truth. What the server may still contribute is exactly the
    // set of keys the local read left empty: the route-graph `od` link, and roads/engine/pids
    // for a drive the phone didn't track. An empty array counts as "no value" too (a drive the
    // phone holds no path for can adopt the server's), and a server key with nothing in it can
    // never blank a stat the phone computed (highway share, battery — the old vanishing-stat
    // bug this rule replaces for good).
    const applyTrip = (t) => {
      if (t && trip && trip.start_ts === t.start_ts) {
        const merged = { ...trip }
        for (const [k, v] of Object.entries(t)) {
          if (v == null) continue
          const cur = merged[k]
          const missing = cur == null || (Array.isArray(cur) && !cur.length)
          if (missing) merged[k] = v
        }
        t = merged
      }
      trip = t
      // The drive owns whichever markers its ts range spans — resolved here, never stored
      // (MARKERS.md §1). Local-only read: markers live in the replica, server or not.
      markersFor(t).then((m) => { if (seq === loadSeq) markers = m }).catch(() => {})
      // Don't yank an in-flight rename out from under the pop-up.
      if (editing) return
      stopEdits = {}
      for (const s of t.stops || []) stopEdits[s.role] = { label: s.label || '', address: s.address || '' }
    }

    const local = await tripLocal(id).catch(() => null)
    if (seq !== loadSeq) return
    if (local) {
      applyTrip(local)
      loading = false
    }
    // Insights hook (INSIGHTS P2): if this drive traversed a comparable leg, one tappable
    // line says how its way compared — computed from the on-device leg graph, best-effort.
    insight = null
    if (local?.start_ts) {
      import('../lib/leggraph.js')
        .then((m) => m.driveInsight(local.start_ts))
        .then((v) => { if (seq === loadSeq) insight = v })
        .catch(() => {})
    }
    // The series is the phone's own (embedded, or replicated trip_extra) — never fetched.
    // DEM elevation grafts onto it on-device (lib/elevation.js), so the silhouette renders
    // with no server, including for a drive that just finished.
    tripSeriesLocal(id)
      .then((s) => {
        if (seq !== loadSeq || series.length) return
        series = s
        attachElevation(s).then((withAlt) => {
          if (seq === loadSeq && withAlt !== s) series = withAlt
        }).catch(() => {})
      })
      .catch(() => {})
    // The down half of the server pass rides the two-way gate (LOCAL_FIRST.md): in backup
    // ("just up") mode the server is never asked, and the replica read above is the page.
    if (!hasServer() || !syncPullEnabled()) {
      loading = false
      return
    }

    try {
      const t = await api.trip(id)
      if (seq !== loadSeq) return
      applyTrip(t)
      // Same overview, refetched on every drive opened — cache it (netcache.js).
      if (t.od) swr('routes:overview', () => api.routesOverview(), (o) => { if (seq === loadSeq) overview = o })
    } catch (e) {
      // no server row — the replica (if any) already painted; otherwise the not-found state shows
    } finally {
      if (seq === loadSeq) loading = false
    }
  }

  $effect(() => {
    id // re-load when the route param changes
    load()
  })

  // A drive edit landed while this page is open — most importantly the UNDO of a split/rejoin,
  // which only bumps `drivesRev`; it doesn't navigate, so nothing here would otherwise notice, and
  // the route/track-edits sat stale until you went back to the list. Re-resolve this position: if
  // the drive's id moved, follow it; if only its SPAN changed (a split/rejoin/merge re-cut it),
  // reload so the map + "merged/split" banners repaint live. An unrelated bump (a sync tick, a tag
  // edited elsewhere) leaves the span untouched and is skipped, so the map never blanks for nothing.
  let rev0 = true
  $effect(() => {
    $drivesRev
    if (rev0) { rev0 = false; return }
    reconcileAfterEdit()
  })
  async function reconcileAfterEdit() {
    // Bail while a load is in flight. Prev/Next (and Split/Rejoin) move `id` to the new
    // drive immediately, but `trip` still holds the OLD drive until load() resolves — and
    // a coalesced `drivesRev` bump (a background sync tick, not just an edit) can fire in
    // that window. Reconciling then would resolve the OLD trip's start_ts to the OLD id,
    // see it differ from the new route `id`, and push straight back — silently undoing the
    // navigation, so Prev/Next appeared dead. `loading` is only cleared once `trip` matches
    // the routed drive, so it's the precise "is this trip the one the URL points at" guard.
    if (loading) return
    const ts = trip?.start_ts
    if (ts == null) return
    let nid = id
    try { nid = await driveIdSpanning(ts) } catch (e) {}
    if (nid != null && String(nid) !== String(id)) { push('/drive/' + nid); return }
    let fresh = null
    try { fresh = await tripLocal(id) } catch (e) {}
    if (!fresh) { load(); return }                                   // the drive vanished
    if (fresh.end_ts !== trip.end_ts || fresh.start_ts !== trip.start_ts) load() // span re-cut → rebuild
  }

  // prev/next neighbours for the header chevrons — fully offline (reads the replica).
  $effect(() => {
    const ts = trip?.start_ts
    if (ts == null) { adj = { prevId: null, nextId: null }; return }
    let live = true
    adjacentDriveIds(ts).then((a) => { if (live) adj = a }).catch(() => {})
    return () => { live = false }
  })

  // The back button GOES WHERE IT SAYS IT GOES. It used to be `history.back()` under a label
  // reading "Drives" — so after paging through drives with the ‹ › chevrons, pressing "Drives"
  // walked back to the previous DRIVE instead, one press per drive you'd looked at. A button that
  // names a destination has to navigate to that destination, not unwind a stack.
  //
  // `replace`, not `push`: the whole visit — the drive you opened, plus every drive you paged to
  // from it — collapses back to the one history entry the list already owns, so it can't be
  // re-entered by a stray browser BACK. (A route opened from Commute is the exception: the label
  // says "Route" but the specific route isn't in the URL, so only history knows which one.)
  const backHref = fromParam === 'mileage' ? '/mileage' : fromParam === 'commute' ? null : '/'
  function goBack() {
    if (backHref) replace(backHref)
    else if (history.length > 1) history.back()
    else push('/')
  }
  // Prev/next is a LATERAL move between drives, not a descent into one — so it replaces the entry
  // rather than stacking another. This is the other half of the fix above: it's what keeps the
  // history stack (and the hardware BACK) pointing at the list rather than at drive after drive.
  function gotoDrive(nid) {
    if (nid == null) return
    replace(`/drive/${nid}${fromParam ? `?from=${fromParam}` : ''}`)
  }

  // ---- the drive's two endpoints (title + rename pop-up) ----
  let startStop = $derived(trip?.stops?.find((s) => s.role === 'start') || null)
  let endStop = $derived(trip?.stops?.find((s) => s.role === 'end') || null)
  // The pop-up opens against the chip for that endpoint — whichever control started the edit.
  // Opened from the ⋯ menu (whose own button is about to disappear), it falls back to the chip.
  function openEndpoint(role) { actionsOpen = false; editing = role }
  let routeTitle = $derived.by(() => {
    if (!trip) return ''
    if (trip.od) return `${trip.od.origin_label} → ${trip.od.dest_label}`
    return trip.corridor || 'Drive'
  })
  // eyebrow: just the date — the clock times now live in the Started/Arrived stat cells
  let dateStr = $derived(
    trip ? new Date(trip.start_ts * 1000).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : ''
  )
  // the vehicle stamped on this drive — resolved for the little car button beside the date
  // (which is the only vehicle affordance now; the old "Vehicle" row under the hero is gone).
  let vehStamp = $derived(trip?.vehicle_id != null ? ($vehiclesById.get(trip.vehicle_id) || null) : null)

  // ---- "vs typical" delta for this route (pill hidden when there's no median) ----
  let routeStat = $derived.by(() => {
    if (!trip?.od || !overview) return null
    const r = overview.find((x) => x.origin === trip.od.origin && x.dest === trip.od.dest)
    if (!r) return null
    const delta = r.median_min != null && r.n >= 2 ? Math.round(trip.duration_min - r.median_min) : null
    return { n: r.n, median: r.median_min, delta }
  })

  // ---- hero stat block: TWO big readouts, each heading its own line. Row 1 is Distance
  // (big) with Avg · Top on the same line; row 2 is Time (big, full door-to-door duration to
  // the second so it MATCHES the Drives list) with Arrived and the vs-typical delta (or Hwy)
  // beside it. The start time lives up in the eyebrow next to the date. ----

  // ---- mileage classification (the persistent tag row) ----
  let ml = $derived(trip?.mileage || null)
  let mlTag = $derived(ml?.tag_id ? tagById($tags, ml.tag_id) : null)
  let sugTag = $derived(ml?.suggested_tag_id ? tagById($tags, ml.suggested_tag_id) : null)
  const startTss = () => (trip?.start_ts != null ? [trip.start_ts] : undefined)
  let tagRowData = $derived(
    trip ? {
      tag_id: ml?.tag_id ?? null, excluded: ml?.excluded ?? false, note: ml?.note ?? '',
      start_label: startStop?.label || null, dest_label: endStop?.label || null,
    } : null
  )
  function classify(tagId) {
    tagDrives([trip.id], tagId, {
      // Clearing the tag keeps the note — the note is independent of the tag now.
      note: ml?.note || '',
      tagName: tagId ? tagById($tags, tagId).name : '',
      startTss: startTss(), silent: true, done: load,
    })
  }
  function setExcluded(ex) {
    excludeDrives([trip.id], ex, { startTss: startTss(), silent: true, done: load })
  }
  function saveNote(text) {
    saveDriveNote(trip.id, ml?.tag_id ?? null, text, { startTss: startTss(), done: load })
  }
  function applySuggestion() {
    if (sugTag) classify(sugTag.id)
  }
  // ---- vehicle stamp (the trip_vehicle overlay) ----
  async function setVehicle(vehicleId) {
    if (trip?.start_ts == null) return
    await setVehicleForDrive(trip.start_ts, vehicleId)
    await load()
  }
  // The title-line tag button: one tap accepts a pending route suggestion (the common
  // "yes, the usual tag" path); every other state opens the full picker.
  function tagBtnClick() {
    if (!ml?.tag_id && !ml?.excluded && sugTag) applySuggestion()
    else tagOpen = true
  }

  // ---- speed chart config (lib/tripCharts) ----
  let speedConfig = $derived(speedChartConfig(series))

  // ---- markers, leg points and legs (MARKERS.md §3) ----
  let tsSeries = $derived(
    trip ? series.map((p) => ({ ...p, ts: trip.start_ts + Math.round((p.t || 0) * 60) })) : []
  )
  let legView = $derived(trip ? computeLegs(trip, markers, tsSeries) : { points: [], legs: [] })
  let pinnedPt = $derived(pinned != null ? tsSeries[pinned] : null)
  let pinnedKm = $derived.by(() => {
    if (!trip || !pinnedPt) return null
    const lo = (trip.layovers || []).map((s) => [s.start_ts, s.end_ts])
    return accumulate(tsSeries.filter((p) => p.ts <= pinnedPt.ts), lo).dist
  })
  // The street address of the latched point, shown in the pin bar so you know WHERE you grabbed,
  // not just when. Only fetched on latch (not while scrubbing) and best-effort — no server, no
  // line. Same geocode the create dialog would default the marker's address to.
  let pinnedAddr = $state(null)
  $effect(() => {
    const pt = pinnedPt
    pinnedAddr = null
    if (!pt) return
    let live = true
    previewMarker({ lat: pt.lat, lon: pt.lon })
      .then((d) => { if (live) pinnedAddr = d?.address || null })
      .catch(() => {})
    return () => (live = false)
  })

  // Open the create dialog at the pinned point — but DON'T place a marker yet. Nothing is
  // written until the dialog's Save; until then the pin dot stays put as a provisional "here",
  // and Cancel leaves the drive exactly as it was.
  function addMarkerHere() {
    if (!pinnedPt) return
    newMarker = { ts: pinnedPt.ts, lat: pinnedPt.lat, lon: pinnedPt.lon, index: markers.length }
  }
  async function reloadMarkers() {
    markers = await markersFor(trip)
  }
  const legLabel = (p) => p.display
  function showLeg(l) {
    const i = tsSeries.findIndex((p) => p.ts >= l.to.ts)
    hover = i >= 0 ? i : null
  }

  // ---- highway: how fast, and how much of the drive ----
  // `hwy_share_pct` is a phone-segmented field. A drive the phone didn't cut (an old sealed row,
  // or one backfilled from the server) doesn't carry it — but the server DOES send highway
  // minutes as `bands.highway`, so derive the share from that rather than showing nothing.
  // Neither available → null → the cell shows a dash instead of a made-up 0%.
  let hwyShare = $derived.by(() => {
    if (trip?.hwy_share_pct != null) return trip.hwy_share_pct
    const hwyMin = trip?.bands?.highway
    const moving = trip?.moving_min || trip?.duration_min
    if (!hwyMin || !moving) return null
    return Math.round((100 * hwyMin) / moving)
  })
  const hwyTitle = 'Average speed across the highway portions of this drive (60+ mph), and how much of it they were. Only drives your phone segmented carry a highway speed.'

  // ---- manual drives (manual.js): what this page can and can't show -------------------------
  //
  // A hand-entered drive has a distance, a time, and (usually) two endpoints — and NOTHING else.
  // No fixes, so no speeds, no bands, no chart, no stops. The page already degrades well: the map
  // is behind `trip.path?.length` and every tab is behind `detailTabs.length`, so with no series
  // they simply don't render. These two flags close the remaining gaps, where the page would
  // otherwise offer an interaction that leads nowhere or print a fabricated zero.
  let manual = $derived(isManual(trip))
  // Did anyone MEASURE a speed on this drive? Not "is it zero" — null and 0 mean very different
  // things here, and only null means "unmeasured".
  let hasSpeeds = $derived(trip?.avg_moving_mph != null || trip?.max_mph != null)
  // The scrub gesture ("drag a finger along the route") is attached only when there is a speed
  // series to scrub (TripMap). Without one the hint advertises a gesture that does nothing.
  let hasSeries = $derived((series?.length || 0) > 1)

  // ---- time-by-road: a clean list, biggest first; tiny roads collapse ----
  const roadTime = (m) => (m < 0.95 ? '<1m' : hm(m))
  let roadView = $derived.by(() => {
    const rs = trip?.roads || []
    const total = rs.reduce((a, r) => a + r.min, 0)
    if (!rs.length || !total) return { list: [], minor: 0 }
    const sorted = [...rs].sort((a, b) => b.min - a.min).map((r) => ({ ...r, pct: (r.min / total) * 100 }))
    const sig = sorted.filter((r) => r.mi >= 0.1 || r.min >= 0.5)
    const list = sig.slice(0, 9)
    return { list, minor: sorted.length - list.length }
  })

  // Engine tab qualifies when there's any engine signal — verdicts, PIDs, MPG/RPM, or a series.
  let hasEngine = $derived(!!(trip && (
    trip.engine || trip.pids || trip.mpg || trip.avg_rpm ||
    series.some((p) => p.coolant != null || p.load != null || p.fuel_lph != null))))

  // detail tabs — all conditional; the Trip tab is gone (stats → hero, tagging → tag row,
  // track edits → the strip under the map). No qualifying tab ⇒ no tabstrip at all.
  //
  // Same strip as Settings (icon over label, `variant="stack"`): these are the page's primary
  // navigation between four unrelated views of the drive, exactly as Settings' are, and a row of
  // bare text pills read as a filter — as though "Roads" narrowed something rather than replacing
  // the panel. The icons also mean the strip survives a fifth tab on a 360px phone.
  let detailTabs = $derived([
    ...(series.length ? [{ value: 'speed', label: 'Speed', icon: ICONS.speed }] : []),
    ...(markers.length ? [{ value: 'legs', label: 'Legs', icon: ICONS.legs }] : []),
    ...(roadView.list.length ? [{ value: 'roads', label: 'Roads', icon: ICONS.roads }] : []),
    ...(hasEngine ? [{ value: 'engine', label: 'Engine', icon: ICONS.engine }] : []),
  ])
  // where the active pane sits in the strip — what the swipe steps and the dots mark
  let tabIdx = $derived(detailTabs.findIndex((t) => t.value === tab))
  // if the active tab isn't available for this drive, fall back to the first (keeps the
  // legacy ?tab=trip deep link from Mileage degrading gracefully)
  $effect(() => {
    if (detailTabs.length && !detailTabs.some((t) => t.value === tab)) tab = detailTabs[0].value
  })

  function pickCand(role, e) {
    if (applyCandidate(stopEdits[role], e.target)) stopEdits = { ...stopEdits }
  }
  async function saveStop(s) {
    // s.place_id = the known place this endpoint snapped to (labels.js); passing it makes
    // an edit a rename of THAT place. Null (unsnapped endpoint) keeps the coordinate path.
    const r = await savePlaceLabel(s.lat, s.lon, stopEdits[s.role], s.place_id)
    if (r.ok) { toast(`Saved${r.offline ? ' (offline — will sync)' : ''}`, 'good'); editing = null; load() }
    else toast('Save failed (' + r.status + ')', 'bad')
  }
  // Re-cutting a drive replaces it with drives under new ids — follow the moment it started.
  async function followRecut(anchorTs) {
    let nid = null
    try { nid = await driveIdSpanning(anchorTs) } catch (e) {}
    if (nid != null && String(nid) !== String(id)) push('/drive/' + nid)
    else load()
  }
  const unmerge = () => { actionsOpen = false; unmergeDrive(trip, { done: () => followRecut(trip.start_ts) }) }
  const doSplit = () => { actionsOpen = false; splitDrive(trip, { inheritTag: true, done: () => followRecut(trip.start_ts) }) }
  // Split at the exact point the user pinned on the route — works on ANY drive, not just
  // ones with a detectable internal stop.
  function doSplitHere() {
    if (!pinnedPt) return
    const at = pinnedPt.ts
    pinned = null
    splitDrive(trip, { atTs: at, inheritTag: true, done: () => followRecut(trip.start_ts) })
  }
  const doUnsplit = () => { actionsOpen = false; unsplitDrive(trip, { done: () => followRecut(trip.start_ts) }) }

  // ---- the track edits, said out loud on the drive itself ----
  //
  // A drive whose track you had cut or joined looked EXACTLY like one the segmenter cut: the only
  // acknowledgement anywhere in the app was that an overflow menu quietly grew a "Rejoin halves"
  // item, which you'd only find if you already suspected. An edit you can't see is an edit you
  // can't check, and can't take back a week later. So an edited track says so, ON the drive, next
  // to the map — which is the thing that was edited — and the way back out is right there.
  //
  // Declared down here, below the actions it calls, rather than up with the other deriveds: it
  // holds references to them, and `const` would be in its temporal dead zone up there. ($derived
  // is lazy, so it happens to work either way — which is exactly the kind of thing that stops
  // being true after someone reorders the file.)
  let trackEdits = $derived.by(() => {
    if (!trip) return []
    const out = []
    if (trip.layover_min > 0) {
      const n = (trip.layovers || []).length + 1
      out.push({
        icon: 'merge',
        text: `Merged from ${n} drives — ${hm(trip.layover_min)} of stops absorbed`,
        label: 'Unmerge',
        act: unmerge,
      })
    }
    if (trip.split_of) {
      out.push({ icon: 'split', text: 'Cut from a longer drive', label: 'Rejoin', act: doUnsplit })
    }
    return out
  })
  function gotoRoute() {
    // The Commute compare page is retired (INSIGHTS P2) — route comparison lives in Insights.
    push(insight ? `/insights/${insight.legId}` : '/insights')
  }
  function doDelete() {
    confirmDelete = false
    // A manual drive has no fixes to purge, and its `manual_drives` RECORD is the drive — the
    // detail_trips row is only materialized from it. Deleting the row alone would have the next
    // rebuild faithfully re-create the drive the user just deleted, so the record must go.
    if (manual) deleteManualDrive(trip.start_ts, { done: () => goBack() })
    else deleteDrives([trip.id], { startTss: [trip.start_ts], done: () => goBack() })
  }

  // Add/edit a manual drive from this page. `editManual` reopens THIS drive's record in the form;
  // `duplicating` seeds a NEW drive from it (same route, same distance, today).
  // (`editing` is already taken — it is which ENDPOINT's rename pop-up is open.)
  let editManual = $state(false)
  let duplicating = $state(false)
  let editRec = $state(null)

  $effect(() => {
    if (!editManual || !trip?.start_ts) return
    let cancelled = false
    getManual(trip.start_ts).then((r) => !cancelled && (editRec = r))
    return () => (cancelled = true)
  })

  // What a duplicate carries over: the route, the distance and the geometry — everything that
  // makes it the same trip. NOT the times (the form defaults them to now) and not the odometer
  // (those readings belong to the drive that was actually made).
  const dupSeed = $derived.by(() => {
    if (!trip) return null
    const ends = pathEnds(trip.path)
    if (ends.length < 2) return null
    return {
      start_ts: trip.start_ts,
      end_ts: trip.end_ts,
      distance_km: trip.distance_km,
      start_lat: ends[0][0], start_lon: ends[0][1], start_label: startStop?.label ?? null,
      end_lat: ends[1][0], end_lon: ends[1][1], end_label: endStop?.label ?? null,
      path: trip.path,
      path_src: trip.path_src || 'crow',
    }
  })

</script>

<div class="dpage">
  {#if loading && !trip}
    <div class="skel" aria-busy="true">
      <div class="shimmer sk-cluster"></div>
      <div class="sk-map"></div>
    </div>

  {:else if trip}
    <!-- page toolbar: its own strip above the drive card, in the shared filled-chip
         control language (Back pill · Prev/Next pager · ⋯ with its drop-down menu) -->
    <div class="dnav">
      <button class="navbtn" onclick={goBack}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
        {backLabel}
      </button>
      <span class="hspace"></span>
      <div class="pager" role="group" aria-label="Adjacent drives">
        <button class="pagebtn" disabled={!adj.prevId} onclick={() => gotoDrive(adj.prevId)} aria-label="Previous drive">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
          <span class="pl">Prev</span>
        </button>
        <button class="pagebtn" disabled={!adj.nextId} onclick={() => gotoDrive(adj.nextId)} aria-label="Next drive">
          <span class="pl">Next</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
        </button>
      </div>
      <!-- ⋯ opens a menu sliding down from the button. The track edits
           (unmerge / rejoin / split-at-the-stop) used to live in here; they're on the drive now,
           under the map, where the track they change is. What's left is what genuinely belongs in
           an overflow: renames, the route link, and delete. -->
      <div class="actwrap" bind:this={actRoot}>
        <button class="iconbtn" class:on={actionsOpen} aria-haspopup="menu" aria-expanded={actionsOpen}
                onclick={() => (actionsOpen = !actionsOpen)} aria-label="Drive actions">
          <Icon name="more" size={18} stroke={2.4} />
        </button>
        {#if actionsOpen}
          <div class="actmenu acts" role="menu" transition:fly={{ y: reduceMotion ? 0 : -8, duration: 140 }}>
            <!-- A manual drive is EDITABLE: it is the one drive on this page whose numbers a person
                 typed, so the same form that made it is how it gets corrected. -->
            {#if manual}
              <button class="act" role="menuitem" onclick={() => { actionsOpen = false; editManual = true }}>
                <Icon name="pencil" size={16} />
                <span class="atext"><span class="al">Edit drive</span><span class="as">Change the time, distance or places</span></span>
              </button>
            {/if}
            <!-- "Log it again" — the business driver's most common entry by far is a trip he has
                 already made before. Seeding the form from this drive turns that into two taps. -->
            <button class="act" role="menuitem" onclick={() => { actionsOpen = false; duplicating = true }}>
              <Icon name="merge" size={16} />
              <span class="atext"><span class="al">Log this drive again</span><span class="as">Add it to today, same route and distance</span></span>
            </button>
            <!-- Renaming an endpoint edits the drive's STOPS, which are derived from the path. With
                 no path there are no stops, the popover these open is gated on one, and the items
                 were simply dead. -->
            {#if startStop}
              <button class="act" role="menuitem" onclick={() => openEndpoint('start')}>
                <Icon name="pencil" size={16} />
                <span class="atext"><span class="al">Rename start</span><span class="as">{startStop?.label || 'Set start'}</span></span>
              </button>
            {/if}
            {#if endStop}
              <button class="act" role="menuitem" onclick={() => openEndpoint('end')}>
                <Icon name="pencil" size={16} />
                <span class="atext"><span class="al">Rename destination</span><span class="as">{endStop?.label || 'Set destination'}</span></span>
              </button>
            {/if}
            {#if trip?.od}
              <button class="act" role="menuitem" onclick={() => { actionsOpen = false; gotoRoute() }}>
                <Icon name="compare" size={16} />
                <span class="atext"><span class="al">Compare route</span><span class="as">See every way you've driven {routeTitle}</span></span>
              </button>
            {/if}
            <button class="act danger" role="menuitem" onclick={() => { actionsOpen = false; confirmDelete = true }}>
              <Icon name="trash" size={16} />
              <span class="atext"><span class="al">Delete drive</span><span class="as">Remove this drive and its GPS — can't be undone</span></span>
            </button>
          </div>
        {/if}
      </div>
    </div>

    <!-- The card itself. It floats over the blurred app (App.svelte's .behind) — the toolbar
         above stays outside it, on the blur, so the Drives/Prev/Next buttons read as chrome
         hovering over the drive rather than part of it. -->
    <div class="dbody" data-noswipe>

    <!-- the drive card: one bordered unit — identity · stat grid -->
    <header class="dcard">
      <div class="dtitle">
        <div class="ident">
          <!-- The title line comes FIRST: where this drive went, and the single most-edited thing
               on the page. Each endpoint is a dashed-outline field, not a solid chip — the dashed
               border is the app's universal "you can edit this" language (same as the suggested
               tag), so it reads as tappable without needing a pencil glued to it. It goes
               to accent on press to confirm the tap before the editor arrives. -->
          <div class="titlerow">
            {#if startStop || endStop}
              <h1 class="route">
                <button class="ep" bind:this={epEls.start} onclick={() => openEndpoint('start')}
                        aria-label="Rename start: {startStop?.label || 'not set'}" title="Rename start">
                  <span class="eplabel">{startStop?.label || 'Set start'}</span>
                </button>
                <span class="arr" aria-hidden="true">→</span>
                <button class="ep" bind:this={epEls.end} onclick={() => openEndpoint('end')}
                        aria-label="Rename destination: {endStop?.label || 'not set'}" title="Rename destination">
                  <span class="eplabel">{endStop?.label || 'Set destination'}</span>
                </button>
              </h1>
            {:else}
              <h1 class="route-plain">{routeTitle}</h1>
            {/if}
          </div>

          <!-- under the names: the date (with its green departure pip) and, next to it, a small
               car button — the drive's vehicle, tap to change. Just the icon, keyed to the
               vehicle's own colour (that colour is the vehicle's identity); a muted car means
               unset. This is the ONLY vehicle control now. (A future step: per-vehicle icons.) -->
          <div class="eyebrow dt-eyebrow">
            <span class="startdot" aria-hidden="true"></span>{dateStr}
            {#if $vehicles.length}
              <span class="eyedot" aria-hidden="true"></span>
              <button
                class="vehedit"
                class:set={!!vehStamp}
                bind:this={vehEl}
                style={vehStamp?.color ? `--vc:${vehStamp.color}` : ''}
                onclick={() => (vehOpen = true)}
                aria-label={vehStamp ? `Vehicle ${vehStamp.name || 'set'} — change` : 'Set vehicle'}
                title={vehStamp ? `${vehStamp.name || 'Vehicle'} — tap to change` : 'Set vehicle'}
              >
                <Icon name="car" size={16} />
              </button>
            {/if}
          </div>
        </div>

        <!-- the tag column, top-aligned beside the identity block: the badge up at eyebrow
             level, the reimbursement readout right-aligned beneath it — so tagging fills
             the space beside the route line instead of growing the section -->
        {#if ml}
          <div class="tagcol">
            <button
              class="tagbtn"
              bind:this={tagEl}
              class:on={!!ml.tag_id}
              class:excl={ml.excluded}
              class:suggested={!ml.tag_id && !ml.excluded && !!sugTag}
              style={mlTag ? `--pc:${mlTag.color}` : sugTag && !ml.tag_id && !ml.excluded ? `--pc:${sugTag.color}` : ''}
              onclick={tagBtnClick}
              aria-label={ml.excluded ? 'Excluded from mileage' : ml.tag_id ? `Tagged ${mlTag.name}` : sugTag ? `Suggested tag ${sugTag.name}` : 'Add mileage tag'}
              title={ml.excluded ? 'Excluded from mileage' : ml.tag_id ? mlTag.name : sugTag ? `Apply the usual tag: ${sugTag.name}` : 'Tag this drive'}
            >
              {#if ml.excluded}<Icon name="exclude" size={19} />
              {:else if ml.tag_id}<span class="tabbr">{tagAbbr(mlTag.name)}</span>
              {:else if sugTag}<span class="tabbr">{tagAbbr(sugTag.name)}</span>
              {:else}<span class="tadd">+ Tag</span>{/if}
            </button>
            {#if ml.tag_id}
              <!-- just the reimbursement dollars, directly under the tag — the mi × $rate math
                   was the widest thing in this column and it was eating the route line's width. -->
              <div class="reimbcap num"><b>{usd(ml.amount)}</b></div>
            {/if}
          </div>
        {/if}
      </div>

      <!-- Hero stats. One line of the four facts a drive is opened for — Distance · Time ·
           Started · Arrived — over a second line that unfolds: Avg · Top · Hwy avg · Hwy %. With
           the route above it that's three lines expanded; the speeds (the numbers you go looking
           FOR, not the ones you arrive to read) cost one tap. Units ride the VALUE, not the label.

           A manual drive has no measured speeds (manual.js), so `hasSpeeds` withholds the drawer
           and the line it opens — the cluster is just the one row, not a pull promising a row of
           dashes. -->
      <div class="cluster hero">
        <div class="herogrid g4">
          <div class="cg">
            <span class="k">Distance</span>
            <span class="v num">{dist1(trip.distance_km)}<small>{distUnit()}</small></span>
          </div>
          <div class="cg">
            <span class="k">Time</span>
            <span class="v num">{durClock(trip.duration_min)}{#if routeStat?.delta != null}{@const d = routeStat.delta}<small class="tdelta" class:good={d < 0} class:bad={d > 0} title="vs typical for this route">{d > 0 ? '+' : d < 0 ? '−' : '±'}{Math.abs(d)}m</small>{/if}</span>
          </div>
          <div class="cg"><span class="k">Started</span><span class="v num">{clockHM(trip.start_ts)}</span></div>
          <div class="cg"><span class="k">Arrived</span><span class="v num">{clockHM(trip.end_ts)}</span></div>
        </div>

        {#if statsOpen && hasSpeeds}
          <!-- Highway stats are computed on the PHONE only (segment.js); a drive the phone didn't
               segment has highway minutes but no highway speed → a dash, not a fabricated zero. -->
          <div class="herogrid g4 r2" transition:slide={{ duration: reduceMotion ? 0 : 180 }}>
            <div class="cg"><span class="k">Avg</span><span class="v num">{spd(trip.avg_moving_mph)}<small>{speedUnit()}</small></span></div>
            <div class="cg"><span class="k">Top</span><span class="v num">{spd(trip.max_mph)}<small>{speedUnit()}</small></span></div>
            <div class="cg" title={hwyTitle}>
              <span class="k">Hwy avg</span>
              <span class="v num">{trip.hwy_avg_mph != null ? spd(trip.hwy_avg_mph) : '—'}{#if trip.hwy_avg_mph != null}<small>{speedUnit()}</small>{/if}</span>
            </div>
            <div class="cg" title={hwyTitle}>
              <span class="k">Hwy %</span>
              <span class="v num">{hwyShare != null ? hwyShare + '%' : '—'}</span>
            </div>
          </div>
        {/if}

        <!-- The drawer line (.cldrawer, base.css) — the speeds unroll above it. The label is for
             screen readers only: on screen the pill is the whole affordance. -->
        {#if hasSpeeds}
          <button class="cldrawer" aria-expanded={statsOpen}
                  aria-label={statsOpen ? 'Hide speed stats' : 'Show speed stats'}
                  onclick={() => setStatsOpen(!statsOpen)}><i></i></button>
        {/if}

        <!-- Say plainly what this drive is. A hand-entered drive with no map, no chart and no
             speeds would otherwise just look like a broken one. -->
        {#if manual}
          <p class="manualnote">
            <Icon name="pencil" size={13} />
            <span>Added by hand — no GPS was recorded, so this drive has no speeds or route.</span>
          </p>
        {/if}
      </div>
    </header>

    <!-- the note, when there is one: no longer a "Note" row of its own — it belongs to the tag
         now (add/edit/clear it in the tag pop-up). Here it reads as the drive's caption, a
         distinct quoted line sitting between the header and the map. Tapping it opens the tag
         pop-up to edit or clear. Hidden on an excluded drive (which carries no note). -->
    {#if ml?.note && !ml.excluded}
      <button class="drivenote" onclick={() => (tagOpen = true)} aria-label="Edit note" title="Edit note">
        <span class="dn-mark" aria-hidden="true"></span>
        <span class="dn-text">{ml.note}</span>
        <Icon name="pencil" size={13} />
      </button>
    {/if}

    <!-- Insights hook: one line when this drive crossed a comparable leg — how its way
         compared to your usual, tappable into the leg page. -->
    {#if insight}
      <button class="insightline" onclick={() => push(`/insights/${insight.legId}`)}>
        <span class="il-mark" class:slow={insight.delta_s > 0} aria-hidden="true"></span>
        <span class="il-text">
          {#if insight.delta_s > 0}
            Took the slower way through {insight.aLabel} → {insight.bLabel},
            +{hms(insight.delta_s)} vs your usual
          {:else}
            Took the fastest way through {insight.aLabel} → {insight.bLabel}
          {/if}
        </span>
        <span class="il-go" aria-hidden="true">›</span>
      </button>
    {/if}

    <!-- map is always visible; the speed chart links to it via the hover scrub -->
    {#if trip.path?.length}
      <!-- the pin dot marks the latched point; its details + verbs are part of the map's own
           chrome (the pinOverlay snippet below): a translucent strip along the bottom edge with
           compact Mark/Split stacked above its left corner -->
      <TripMap {trip} {series} {markers} bind:hover bind:pinned onmarker={(m) => (editMarker = m)}
               overlay={pinOverlay} />

      <!-- ── the track: what you can do to it, and what's already been done to it ──
           Marking and splitting were the app's best-kept secrets: both live behind a gesture on
           the route (drag, lift, choose) that nothing on the page mentioned. The only hint was a
           line of small print inside the Legs tab — a tab that only EXISTS once you have already
           found the feature and made a marker. So the hint moves to where the gesture is, under
           the map, on every drive.

           Below it, the same strip carries the state of the track: cut, joined, or cuttable. All
           of it in one place, because it is all one question — what counts as this drive? -->
      <div class="track">
        <!-- The scrub gesture is only wired up when there is a speed series to scrub (TripMap
             attaches the hit-line on `series.length > 1`). On a drive without one — a manual
             drive, whose "route" is a straight line between two typed addresses — this hint used
             to promise a gesture that did nothing at all. While a point is latched the map's own
             pin strip has taken over, so the hint stands down. -->
        {#if hasSeries && !pinnedPt}
          <p class="thint">{touch ? 'Drag a finger along the route to mark/split' : 'Click the route to mark/split'}</p>
        {/if}

        {#each trackEdits as e}
          <div class="tedit">
            <Icon name={e.icon} size={16} />
            <span class="tetext">{e.text}</span>
            <button class="tebtn" onclick={e.act}>{e.label}</button>
          </div>
        {/each}

        <!-- Not an edit — an offer. The segmenter found a stop long enough to be a destination but
             too short to end a drive, and it's asking whether it got the call right. -->
        {#if trip.split}
          <div class="tedit sugg">
            <Icon name="stop" size={16} />
            <span class="tetext">
              Stopped {hm(trip.split.min)}{trip.split.label ? ` at ${trip.split.label}` : ''} — two drives?
            </span>
            <button class="tebtn" onclick={doSplit}>Split</button>
          </div>
        {/if}
      </div>
    {/if}

    <!-- one region, tab-switched — all tabs conditional; nothing to show ⇒ no strip.
         The panel is swipeable: a horizontal swipe over it steps to the next/previous pane, the
         way the app's own tab bar already works (swipenav), and the dots underneath say so.
         The gesture's guards mean a swipe that starts on the map still pans the map. -->
    {#if detailTabs.length}
      <Tabs tabs={detailTabs} bind:value={tab} variant="stack" />
      <div
        class="panel"
        use:swipesteps={{
          count: detailTabs.length,
          index: tabIdx,
          onstep: (j) => (tab = detailTabs[j].value),
        }}
      >
        {#key tab}
          <div class="paneltab" role="tabpanel" aria-label={tab} in:fade={{ duration: 130 }}>
            {#if tab === 'speed'}
              <!-- scrubbing the chart latches too: lift a finger (or release a click) on the
                   plot and the map's pin chrome comes up at that moment, same as tracing the
                   route itself -->
              <Chart config={speedConfig} height={200} activeIndex={hover} onhover={(i) => (hover = i)}
                     onpin={(i) => { pinned = i; hover = null }} />

            {:else if tab === 'legs'}
              <!-- mark→mark is what the driver delimited (full strength); the partial legs
                   around it are muted but present, because the miles add up. -->
              <div class="list leglist">
                {#each legView.legs as l}
                  <button class="list-row leg" class:muted={l.kind === 'partial'} onclick={() => showLeg(l)}>
                    <span class="legname">{legLabel(l.from)} <span class="arr">→</span> {legLabel(l.to)}</span>
                    <span class="legstat num">{distMi1(l.miles)} {distUnit()} <small>· {durList(l.duration_min)} · {spd(l.avg_mph)} {speedUnit()}</small></span>
                  </button>
                {/each}
              </div>
              {#if legView.legs.length === 0}
                <p class="note mut">This drive's markers all sit on the same spot — no legs between them.</p>
              {/if}
              <p class="note mut">Marks: {markers.length} · tap one on the map to rename or delete it.</p>

            {:else if tab === 'roads'}
              {#if trip.od}<div class="rtool"><Button size="sm" variant="ghost" onclick={gotoRoute}>Compare route →</Button></div>{/if}
              <div class="kvgrid roads-grid">
                {#each roadView.list as r}
                  <span class="k road" title={r.name}>{r.name}</span>
                  <span class="v num">{roadTime(r.min)} <small>· {r.mi} mi · {Math.round(r.pct)}%</small></span>
                {/each}
                {#if roadView.minor}
                  <span class="k minor">+{roadView.minor} minor road{roadView.minor > 1 ? 's' : ''}</span><span class="v"></span>
                {/if}
              </div>

            {:else if tab === 'engine'}
              <EngineTab {trip} {series} />
            {/if}
          </div>
        {/key}
      </div>
      <!-- the page-dots: what a swipeable region looks like. Also tappable — a dot is a smaller
           target than the tab above it, but it's where your thumb already is after a swipe. -->
      {#if detailTabs.length > 1}
        <div class="pdots">
          {#each detailTabs as t (t.value)}
            <button class="pdot" class:on={t.value === tab} aria-label={t.label}
                    aria-current={t.value === tab} onclick={() => (tab = t.value)}></button>
          {/each}
        </div>
      {/if}
    {/if}
    </div>

  {:else}
    <!-- not found: neither the replica nor the server has this drive -->
    <div class="hstrip">
      <button class="navbtn" onclick={goBack}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
        {backLabel}
      </button>
    </div>
    <EmptyState icon="🚗" title="Drive not found">
      <p class="nf-msg">This drive isn't on your device{hasServer() ? ' or the server' : ''}.</p>
      <Button variant="ghost" onclick={goBack}>← {backLabel}</Button>
    </EmptyState>
  {/if}
</div>

<!-- The latched point's UI, rendered inside the map as its own chrome (TripMap's overlay
     layer): one bottom-anchored column. The translucent details strip hugs the map's bottom
     edge — stats on one line (time, then the bolded distance-in), the geocoded address on its
     own full-width line so it isn't crammed and cut — and the two verbs stack directly ABOVE
     the strip's left edge, over the time they act on, where the thumb already is after a
     scrub. The column rides the strip's height, so the buttons never overlap it whether the
     address line is there or not. The map never moves and nothing docks or flips. While the
     create dialog is open the provisional dot stays but this chrome yields. -->
{#snippet pinOverlay()}
  {#if pinnedPt && !newMarker}
    <div class="pinchrome" transition:fade={{ duration: 130 }}>
      <div class="pinbtns">
        <button class="pinbtn" onclick={doSplitHere}>
          <Icon name="split" size={15} /> Split
        </button>
        <button class="pinbtn go" onclick={addMarkerHere}>
          <Icon name="mark" size={15} /> Mark
        </button>
      </div>
      <div class="pinstrip">
        <div class="pinstat">
          <b>{clockS(pinnedPt.ts)}</b>
          {#if pinnedKm != null}<span class="pinsep">·</span><b class="pinbit">{dist1(pinnedKm)} {distUnit()} in</b>{/if}
          {#if pinnedPt.mph != null}<span class="pinsep">·</span><span class="pinbit">{spd(pinnedPt.mph)} {speedUnit()}</span>{/if}
          <button class="pinx" onclick={() => (pinned = null)} aria-label="Cancel">
            <Icon name="close" size={14} />
          </button>
        </div>
        {#if pinnedAddr}<div class="pinaddr">{pinnedAddr}</div>{/if}
      </div>
    </div>
  {/if}
{/snippet}

<!-- marker name dialog — editing an existing marker -->
{#if editMarker}
  <MarkerEditor marker={editMarker} onclose={() => (editMarker = null)} onchanged={reloadMarkers} />
{/if}

<!-- marker create dialog — nothing is placed until Save; Cancel clears the provisional pin -->
{#if newMarker}
  <MarkerEditor
    draft={newMarker}
    onclose={() => { newMarker = null; pinned = null }}
    oncreated={() => { newMarker = null; pinned = null; reloadMarkers() }} />
{/if}

<!-- endpoint rename — opens against the chip it renames -->
{#if editing && stopEdits[editing]}
  <EndpointPopover
    anchor={epEls[editing]}
    role={editing}
    stop={editing === 'start' ? startStop : endStop}
    bind:edit={stopEdits[editing]}
    onpick={(e) => pickCand(editing, e)}
    onsave={() => saveStop(editing === 'start' ? startStop : endStop)}
    onclose={() => (editing = null)} />
{/if}

<!-- tagging — opens against the tag badge -->
{#if tagOpen && tagRowData}
  <TagPopover
    anchor={tagEl}
    row={tagRowData}
    tags={$tags}
    onclassify={(tid) => classify(tid)}
    onexclude={(ex) => setExcluded(ex)}
    onnote={(t) => saveNote(t)}
    onclose={() => (tagOpen = false)} />
{/if}

<!-- vehicle stamp — opens against the car button, like the tag and endpoint pop-ups beside it -->
{#if vehOpen}
  <VehiclePicker
    anchor={vehEl}
    value={trip?.vehicle_id ?? null}
    vehicles={$vehicles}
    onpick={setVehicle}
    onclose={() => (vehOpen = false)} />
{/if}

<!-- add/edit a manual drive (manual.js) -->
{#if editManual && editRec}
  <DriveFormModal edit={editRec} onclose={() => { editManual = false; editRec = null }} ondone={load} />
{/if}
{#if duplicating}
  <DriveFormModal seed={dupSeed} onclose={() => (duplicating = false)} ondone={() => goBack()} />
{/if}

<!-- delete confirm -->
{#if confirmDelete}
  <ConfirmDialog
    title="Delete this drive?"
    message={manual
      ? "It was entered by hand, so there is no GPS to rebuild it from. This can't be undone."
      : "Its raw GPS is purged and can't be recovered. Totals and the route graph are left intact."}
    confirmLabel="Delete"
    onconfirm={doDelete}
    oncancel={() => (confirmDelete = false)} />
{/if}

<style>
  /* the drive's note, as a distinct quoted caption between the header and the map. It's a button:
     tapping it opens the tag pop-up to edit or clear (the note lives on the tag now). The left
     accent bar + hanging quote mark set it apart from the stat rows around it. */
  /* the Insights one-liner: a quiet full-width strip between the header and the map */
  .insightline {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    text-align: left;
    padding: var(--sp-2) var(--sp-3);
    margin-bottom: var(--sp-3);
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    color: var(--text-dim);
    font-size: var(--fs-13);
    cursor: pointer;
  }
  .insightline:hover {
    border-color: var(--accent);
    color: var(--text);
  }
  .il-mark {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--good);
  }
  .il-mark.slow {
    background: var(--warn);
  }
  .il-text {
    flex: 1;
    min-width: 0;
  }
  .il-go {
    color: var(--text-mut);
    font-size: var(--fs-16);
  }

  .drivenote {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    width: 100%;
    margin: 0 0 var(--sp-3);
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-14);
    line-height: 1.45;
    text-align: left;
    cursor: pointer;
    transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  /* a hanging quote glyph, so the line reads as the driver's own words about the drive */
  .drivenote .dn-mark {
    flex: none;
    width: 4px;
    align-self: stretch;
    border-radius: 2px;
    background: color-mix(in srgb, var(--accent) 30%, transparent);
  }
  .drivenote .dn-text {
    flex: 1 1 auto;
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .drivenote :global(.ico) {
    flex: none;
    margin-top: 2px;
    color: var(--text-mut);
    transition: color var(--dur-fast) var(--ease);
  }
  @media (hover: hover) {
    .drivenote:hover {
      border-color: var(--border-strong);
      background: var(--surface-3);
    }
    .drivenote:hover :global(.ico) {
      color: var(--accent);
    }
  }
  .drivenote:active {
    background: var(--accent-soft);
  }

  /* ── the drive card: nav · identity · stats as one bordered unit ── */
  .dcard {
    /* the Drives/Mileage top-down accent shading, spanning the WHOLE card (title + stats)
       so the tint fades continuously instead of starting abruptly at the stat block —
       in light mode a white title section over a tinted hero read as a seam */
    background:
      linear-gradient(180deg, var(--accent-soft), transparent),
      var(--hero-grad);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    box-shadow: var(--sh-md);
    overflow: hidden;
    margin-bottom: var(--sp-3);
  }
  /* the page toolbar — its own strip floating above the drive card, controls in the
     shared filled-chip language (like .iconbtn) rather than outlined boxes */
  /* The toolbar floats: it sticks under the header, ON the blurred app rather than on the card,
     so Drives/Prev/Next stay reachable however far down the drive you've scrolled. */
  .dnav {
    position: sticky;
    top: calc(var(--header-h, 56px) + var(--sp-2));
    z-index: 3;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
  }
  .hspace {
    flex: 1;
  }
  /* Back is a real pill button; Prev/Next a joined labeled pair */
  .navbtn,
  .pagebtn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 36px;
    background: none;
    border: 0;
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .navbtn {
    flex: none;
    padding: 0 12px 0 8px;
    border: 1px solid transparent;
    border-radius: var(--r-pill);
    background: var(--surface-3);
  }
  /* hover only where hover exists — on touch the state sticks after a tap */
  @media (hover: hover) {
    .navbtn:hover,
    .pagebtn:not(:disabled):hover {
      color: var(--text);
      background: color-mix(in srgb, var(--accent) 10%, var(--surface-3));
    }
  }
  /* press feedback that ends on release (touch-safe, unlike :hover) */
  .navbtn:active,
  .pagebtn:not(:disabled):active {
    color: var(--accent);
    background: var(--accent-soft);
  }
  .navbtn svg,
  .pagebtn svg {
    width: 15px;
    height: 15px;
    flex: none;
  }
  .pager {
    display: flex;
    flex: none;
    border: 1px solid transparent;
    border-radius: var(--r-pill);
    background: var(--surface-3);
    overflow: hidden;
  }
  .pagebtn {
    padding: 0 12px;
  }
  .pagebtn + .pagebtn {
    border-left: 1px solid var(--border-strong);
  }
  .pagebtn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  /* the narrowest phones: the pager drops its words, keeps the chevrons */
  @media (max-width: 370px) {
    .pagebtn .pl {
      display: none;
    }
    .pagebtn {
      padding: 0 11px;
    }
  }

  /* ── identity section: eyebrow + route (left) · tag + reimbursement (right column) ── */
  .dtitle {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-3);
    padding: 12px var(--sp-4);
  }
  .ident {
    flex: 1 1 auto;
    min-width: 0;
  }
  /* now UNDER the route names (was above): the date, a dot separator, and the vehicle button */
  .dt-eyebrow {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  /* a small "departure" pip — echoes the green start marker on the map (the drive began here) */
  .dt-eyebrow .startdot {
    width: 8px;
    height: 8px;
    flex: none;
    border-radius: 50%;
    background: var(--good);
    box-shadow: 0 0 0 3px var(--good-soft);
  }
  /* a faint middot between the date and the vehicle */
  .dt-eyebrow .eyedot {
    width: 3px;
    height: 3px;
    flex: none;
    border-radius: 50%;
    background: var(--text-mut);
    opacity: 0.6;
  }
  /* the vehicle button: JUST the car glyph beside the date, tap to change. Keyed to the vehicle's
     own colour when one is stamped (that colour is the vehicle's identity — no name needed); a
     muted car reads "set vehicle". A round icon target, sized to sit on the eyebrow line. */
  .vehedit {
    display: inline-grid;
    place-items: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--surface-3);
    color: var(--text-mut);
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .vehedit.set {
    color: var(--vc);
    border-color: color-mix(in srgb, var(--vc) 45%, var(--border));
    background: color-mix(in srgb, var(--vc) 14%, transparent);
  }
  @media (hover: hover) {
    .vehedit:hover {
      color: var(--text);
      border-color: var(--border-strong);
    }
    .vehedit.set:hover {
      color: var(--vc);
    }
  }
  .vehedit:active {
    background: var(--accent-soft);
  }
  /* title line: the route, filling the identity column */
  .titlerow {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  /* the route is one line: start → destination. Each endpoint shrinks + ellipsizes so a
     long name never wraps; the two endpoints share the overflow evenly. */
  .route {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    font-family: var(--font-place);
    font-size: var(--fs-18);
    font-weight: var(--fw-semibold);
    letter-spacing: 0;
    line-height: 1.2;
  }
  /* Each endpoint is an editable field marked by a clean DASHED outline — the app's universal
     "you can change this" language (the suggested tag), so it reads as tappable with no
     pencil glued on. The fields size to their content (0 1 auto) so a short endpoint like "Home"
     doesn't hog half the row — the long name gets the slack and only ellipsizes when it genuinely
     can't fit. */
  .ep {
    font: inherit;
    display: inline-flex;
    align-items: center;
    flex: 0 1 auto;
    min-width: 3ch;
    text-align: left;
    color: var(--text);
    background: transparent;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-sm);
    padding: 3px 9px;
    font-family: inherit;
    font-size: inherit;
    font-weight: inherit;
    letter-spacing: inherit;
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .ep .eplabel {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  @media (hover: hover) {
    .ep:hover {
      color: var(--accent);
      border-color: color-mix(in srgb, var(--accent) 60%, var(--border-strong));
      background: var(--accent-soft);
    }
  }
  /* press feedback that ends on release — on touch there is no hover to say the tap registered */
  .ep:active,
  .ep:focus-visible {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 60%, var(--border-strong));
    background: var(--accent-soft);
    outline: none;
  }
  .route .arr {
    flex: none;
    color: var(--text-mut);
    font-weight: var(--fw-normal);
  }
  .route-plain {
    flex: 1 1 auto;
    min-width: 0;
    font-family: var(--font-place);
    font-size: var(--fs-18);
    font-weight: var(--fw-semibold);
    letter-spacing: 0;
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* the tag column: badge sits high (level with the eyebrow), reimbursement tucks
     under it — filling the space beside the route line so it doesn't grow the section */
  .tagcol {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 3px;
  }
  /* the mileage tag badge — a compact colour-keyed letter */
  .tagbtn {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 40px;
    height: 40px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    background: var(--surface-3);
    color: var(--text-mut);
    font: inherit;
    font-size: var(--fs-18);
    font-weight: var(--fw-bold);
    line-height: 1;
    cursor: pointer;
    transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  @media (hover: hover) {
    .tagbtn:hover {
      border-color: var(--border-strong);
      color: var(--text);
    }
  }
  .tagbtn .tabbr {
    font-size: var(--fs-16);
    font-weight: var(--fw-bold);
  }
  /* the untagged state spells out "+ Tag" rather than a bare + */
  .tagbtn .tadd {
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    white-space: nowrap;
  }
  .tagbtn.on {
    color: var(--pc);
    border-color: color-mix(in srgb, var(--pc) 55%, var(--border));
    background: color-mix(in srgb, var(--pc) 16%, transparent);
  }
  .tagbtn.suggested {
    border-style: dashed;
    color: var(--pc);
    border-color: color-mix(in srgb, var(--pc) 55%, transparent);
    background: color-mix(in srgb, var(--pc) 10%, transparent);
  }
  .tagbtn.excl {
    color: var(--text-mut);
  }

  /* reimbursement caption, right-aligned under the tag badge (only when tagged) */
  .reimbcap {
    margin: 0;
    font-size: var(--fs-12);
    color: var(--text-mut);
    white-space: nowrap;
    text-align: right;
  }
  .reimbcap b {
    color: var(--good);
    font-weight: var(--fw-semibold);
  }

  /* ── hero stat block (.cluster/.cg/.cbig skeleton in base.css) ─────────────
     Two big readouts, each heading a row: col 1 carries the big number (Distance, then Time),
     cols 2–3 the secondary cells that share its line. Hairlines between columns + between rows. */
  /* inside the drive card the cluster is the bottom section, not its own box — the card
     carries the border/radius/shadow AND the accent shading (see .dcard), a hairline
     separates it from the title. background:none so .cluster's own --hero-grad doesn't
     restart the tint mid-card. The .cg cells carry their own padding, so the cluster sits flush. */
  .dcard .hero {
    margin: 0;
    padding: 0;
    border: 0;
    border-top: 1px solid var(--border);
    border-radius: 0;
    box-shadow: none;
    background: none;
  }

  /* A hand-entered drive, said plainly. Sits under the hero, in the muted meta tier: it's a
     caveat about the data above it, not a warning — nothing is wrong, there is simply less here. */
  .manualnote {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin: var(--sp-3) 0 0;
    padding-top: var(--sp-3);
    border-top: 1px solid var(--border);
    font-size: var(--fs-12);
    line-height: 1.5;
    color: var(--text-mut);
  }
  .manualnote :global(svg) { flex: none; }

  .herogrid {
    display: grid;
  }
  /* Both lines are four columns — the facts (Distance · Time · Started · Arrived) and the speeds
     that unfold under them (Avg · Top · Hwy avg · Hwy %). Each grid draws its own dividers. */
  .herogrid.g4 {
    grid-template-columns: repeat(4, 1fr);
  }
  .herogrid .cg {
    border-left: 1px solid var(--border);
  }
  .herogrid.g4 .cg:nth-child(4n + 1) {
    border-left: 0;
  }
  .herogrid.r2 {
    border-top: 1px solid var(--border);
  }
  /* hero cells read a step larger than the base cluster's fs-16 */
  .herogrid .cg .v {
    font-size: var(--fs-18);
  }
  .herogrid .cg .v small {
    font-size: var(--fs-12);
  }
  /* the speed line is four columns on a 360px phone — the cells are `nowrap; overflow: hidden`,
     so anything that doesn't fit clips rather than wraps. Step type and padding down instead of
     letting a value like "62" lose a digit. */
  @media (max-width: 560px) {
    .herogrid.g4 .cg {
      padding-left: var(--sp-1);
      padding-right: var(--sp-1);
    }
    .herogrid.g4 .cg .v {
      font-size: var(--fs-16);
    }
    .herogrid.g4 .cg .k {
      font-size: var(--fs-11);
    }
  }
  @media (max-width: 380px) {
    .herogrid.g4 .cg .v {
      font-size: var(--fs-14);
    }
  }
  /* the vs-typical delta, a small suffix on the Time value (minutes vs this route's typical) */
  .tdelta {
    margin-left: 4px;
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    color: var(--text-mut);
  }
  .tdelta.good {
    color: var(--good);
  }
  .tdelta.bad {
    color: var(--bad);
  }


  /* ── the tab strip ────────────────────────────────────────────
     Sized to match Settings' — same stacked icon-over-label shape, same 44px targets, same weight.
     These are the drive's four views of itself, and Settings' are its five: one strip, one rule.
     (The sizing lives here rather than in Tabs.svelte because the stock strip is also used inline
     inside Modals, where a 44px row would be too heavy.) */
  .dbody :global(.tabstrip) {
    box-shadow: var(--sh-sm);
  }
  .dbody :global(.tabstrip button) {
    flex: 1 1 auto;
    min-height: 44px;
    padding: 8px 6px;
    font-size: var(--fs-14);
    font-weight: var(--fw-bold);
  }

  /* ── tab panel ────────────────────────────────────────────── */
  .panel {
    background: var(--surface-1);
    border: 1px solid transparent;
    box-shadow: var(--sh-sm);
    border-radius: var(--r-sm);
    padding: var(--sp-4);
    margin-bottom: var(--sp-2);
  }
  /* page-dots under the swipeable panel — the affordance that says the panes are a strip you
     can push sideways, and a target you can tap. */
  .pdots {
    display: flex;
    justify-content: center;
    gap: 7px;
    margin-bottom: var(--sp-4);
  }
  .pdot {
    width: 7px;
    height: 7px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--border-strong);
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
  }
  .pdot.on {
    background: var(--accent);
    transform: scale(1.25);
  }
  .pdot:hover {
    background: var(--accent);
  }
  @media (prefers-reduced-motion: reduce) {
    .pdot {
      transition: background var(--dur-fast) var(--ease);
    }
  }
  .rtool {
    display: flex;
    justify-content: flex-end;
    margin-bottom: var(--sp-2);
  }
  :global(.map) {
    margin-bottom: 0;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    overflow: hidden;
  }

  /* roads: name (ellipsized) → time · mi · pct */
  .roads-grid {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .roads-grid .k.road {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .roads-grid .v small {
    color: var(--text-mut);
  }
  .roads-grid .k.minor {
    color: var(--text-mut);
    font-size: var(--fs-12);
    text-transform: none;
    letter-spacing: 0;
  }

  /* legs: shared list-row skeleton, laid out as name ↔ stat */
  .leglist {
    margin-bottom: var(--sp-2);
  }
  .leg {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-3);
    font-size: var(--fs-14);
  }
  .leg.muted .legname,
  .leg.muted .legstat {
    color: var(--text-mut);
    font-weight: var(--fw-normal);
  }
  .legname {
    color: var(--text);
    font-weight: var(--fw-semibold);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .legname .arr {
    color: var(--text-mut);
    font-weight: var(--fw-normal);
  }
  .legstat {
    flex: none;
    color: var(--text-dim);
    font-weight: var(--fw-semibold);
  }
  .legstat small {
    font-weight: var(--fw-normal);
    color: var(--text-mut);
    font-size: var(--fs-12);
  }
  .note {
    margin: var(--sp-3) 0 0;
    font-size: var(--fs-12);
    line-height: 1.5;
  }

  /* ── the track strip: the route gesture, and the edits made with it ── */
  .track {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: var(--sp-3) 0 var(--sp-4);
  }
  /* the hint — just a small italic aside, not a boxed callout. It says the route is something you
     can touch without turning that into a whole panel above the edits it explains. */
  .thint {
    margin: 0;
    font-size: var(--fs-12);
    font-style: italic;
    line-height: 1.4;
    color: var(--text-mut);
  }
  /* an edit already made (or offered): what happened, and the way back */
  .tedit {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 8px 8px 8px 11px;
    background: var(--accent-soft);
    border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
    border-radius: var(--r-md);
    color: var(--text);
    font-size: var(--fs-13);
  }
  .tedit :global(.ico) {
    color: var(--accent);
  }
  /* the segmenter's own offer is not an edit — quieter, so a drive it merely has a QUESTION about
     doesn't shout the same colour as one you actually cut */
  .tedit.sugg {
    background: var(--surface-2);
    border-color: var(--border);
    color: var(--text-dim);
  }
  .tedit.sugg :global(.ico) {
    color: var(--text-mut);
  }
  .tetext {
    flex: 1 1 auto;
    min-width: 0;
    font-weight: var(--fw-medium);
  }
  .tebtn {
    flex: none;
    min-height: 34px;
    padding: 0 14px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-sm);
    background: var(--surface-1);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  @media (hover: hover) {
    .tebtn:hover {
      border-color: var(--accent);
      color: var(--accent);
    }
  }
  .tebtn:active {
    background: var(--surface-3);
  }

  /* ── in-map pin chrome: a details strip on the bottom edge, verbs in the corner ──
     Both translucent over the tiles (blurred so the route reads through without fighting
     the text). The strip hugs the map's bottom edge and takes its full width, so the
     address gets a whole line to itself instead of being crammed and cut. */
  .pinchrome {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    pointer-events: none;
  }
  .pinstrip {
    pointer-events: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 10px 7px;
    background: color-mix(in srgb, var(--surface-1) 86%, transparent);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    border-top: 1px solid var(--border);
    /* match the map container's rounded bottom corners */
    border-radius: 0 0 var(--r-md) var(--r-md);
  }
  .pinstat {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    font-size: var(--fs-12);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .pinstat b {
    flex: none;
    color: var(--text);
    font-weight: var(--fw-semibold);
  }
  .pinbit {
    flex: none;
    white-space: nowrap;
  }
  .pinsep {
    flex: none;
    color: var(--text-mut);
  }
  /* the reverse-geocoded address — its own full-width line, muted; ellipsis only as a
     last resort on a genuinely long one */
  .pinaddr {
    min-width: 0;
    font-size: var(--fs-12);
    color: var(--text-mut);
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* the two verbs, stacked just above the strip's left edge — over the time they act on.
     Compact chips, not the full-width 44px slabs the floating card had. */
  .pinbtns {
    align-self: flex-start;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
    margin: 0 0 8px 8px;
    pointer-events: none;
  }
  .pinbtn {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 34px;
    padding: 0 11px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-sm);
    background: color-mix(in srgb, var(--surface-1) 88%, transparent);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    box-shadow: var(--sh-sm);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .pinbtn.go {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 92%, transparent);
    color: var(--accent-contrast);
  }
  .pinbtn:active {
    filter: brightness(0.94);
  }
  /* the ✕ rides the stat line's right edge — in the flex flow, not floated over anything */
  .pinx {
    flex: none;
    margin-left: auto;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: var(--text-mut);
    cursor: pointer;
  }
  .pinx:hover {
    color: var(--text);
    background: var(--surface-3);
  }

  /* ── overflow actions: a menu dropping down from the ⋯ button ── */
  .actwrap {
    position: relative;
    flex: none;
    display: inline-flex;
  }
  .actmenu {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 1200; /* above the leaflet panes the menu can overhang */
    min-width: 264px;
    max-width: min(320px, calc(100vw - 24px));
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    box-shadow: var(--sh-lg);
    overflow: hidden;
  }
  .acts {
    display: flex;
    flex-direction: column;
  }
  /* icon · (label over caption) — the icon column is what makes the menu scannable without
     reading it, and it's the same family the track strip and the list marks draw from */
  .act {
    display: flex;
    align-items: center;
    gap: 11px;
    width: 100%;
    min-height: 48px;
    padding: 9px 14px;
    border: 0;
    background: none;
    color: var(--text);
    text-align: left;
    font: inherit;
    cursor: pointer;
  }
  .act :global(.ico) {
    color: var(--text-mut);
  }
  .act.danger :global(.ico) {
    color: var(--bad);
  }
  .atext {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .act + .act {
    border-top: 1px solid var(--border);
  }
  @media (hover: hover) {
    .act:hover {
      background: var(--surface-2);
    }
    .act.danger:hover {
      background: var(--bad-soft);
    }
  }
  .act:active {
    background: var(--surface-2);
  }
  .act.danger:active {
    background: var(--bad-soft);
  }
  .act .al {
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
  }
  .act .as {
    font-size: var(--fs-12);
    color: var(--text-mut);
  }
  .act.danger .al {
    color: var(--bad);
  }

  /* ── loading skeleton (mirrors the real layout so nothing jumps) ── */
  .skel {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding-top: var(--sp-3);
  }
  .sk-cluster {
    width: 100%;
    height: 250px; /* ≈ the drive card: nav bar + title + stat grid */
    border-radius: var(--r-lg);
  }
  .sk-map {
    width: 100%;
    height: clamp(190px, 40vh, 340px);
    background: var(--surface-3);
    border-radius: var(--r-md);
  }

  /* not-found branch keeps a bare strip with just the Back pill */
  .hstrip {
    display: flex;
    align-items: center;
    margin-bottom: var(--sp-3);
  }

  .nf-msg {
    margin: 0 0 var(--sp-3);
  }

  /* clear the tab bar + the phone's home indicator */
  .dpage {
    padding-bottom: calc(var(--sp-8) + env(safe-area-inset-bottom));
  }

  /* The drive, as a card floating on the blurred app (App.svelte paints the backdrop).
     The hairline + elevation are what make it read as a thing sitting ON something, rather than
     a page that replaced it — which is the whole point: you should feel you are IN a drive and
     can step back out of it. */
  .dbody {
    position: relative;
    padding: var(--sp-3) var(--sp-3) var(--sp-5);
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--sh-lg);
  }
  /* On a phone the card wants to reach nearer the edges — the blur is a frame, not a margin. */
  @media (max-width: 720px) {
    .dbody {
      padding: var(--sp-2) var(--sp-2) var(--sp-4);
      border-radius: var(--r-md);
    }
  }
</style>
