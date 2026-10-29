<script>
  import { onMount, tick } from 'svelte'
  import { push } from 'svelte-spa-router'
  import { recallScroll, rememberOnScroll } from '../lib/scrollmem.js'
  import { api, hasServer } from '../lib/api.js'
  import { hasNative } from '../lib/native.js'
  import { hm, durList, dist0, dist1, distUnit, spd, speedUnit, num, dayLabel, timeLabel, clockHM, routeLabel } from '../lib/format.js'
  import { downtimeFor, conditionsFor, blindSpans, gapCause, NOTABLE_DOWN_S, dismissedOutageKeys, setOutageDismissed, outageKey } from '../lib/health.js'
  import { slide } from 'svelte/transition'
  import { softly } from '../lib/motion.js'
  import Card from '../components/Card.svelte'
  import Icon from '../components/Icon.svelte'
  import Dropdown from '../components/Dropdown.svelte'
  import DisplayOptions from '../components/DisplayOptions.svelte'
  import SearchField from '../components/SearchField.svelte'
  import { getPref, setPref } from '../lib/prefs.js'
  import Chip from '../components/Chip.svelte'
  import EmptyState from '../components/EmptyState.svelte'
  import { tags, orderedTags, loadTags, drivesRev, toast, pushUndo, vehicles, loadVehicles } from '../lib/stores.js'
  import VehicleChip from '../components/VehicleChip.svelte'
  import { recentTripsLocal, syncNow, syncStatus } from '../lib/sync.js'
  import { activeDrive, synthLiveRow, isLiveRow, IN_PROGRESS_ID } from '../lib/live.js'
  import { totalsLocal } from '../lib/localmileage.js'
  import { tagById, tagAbbr } from '../lib/purpose.js'
  import { filterRows } from '../lib/rowfilter.js'
  import { selectableRow } from '../lib/selectableRow.js'
  import { createSelection } from '../lib/selection.svelte.js'
  import { createBulkActions } from '../lib/bulkActions.svelte.js'
  import SelectionHost from '../components/SelectionHost.svelte'
  import DriveFormModal from '../components/DriveFormModal.svelte'
  import { isManual } from '../lib/manual.js'

  // `behind` marks App's inert second mount of this view, sitting under an open drive card. It
  // must not touch the scroll memory: the window's scroll belongs to the drive on top of it, so a
  // behind-mount that saved would overwrite the list's position with the drive's, and one that
  // restored would yank the drive card itself down the page.
  let { behind = false } = $props()

  let days = $state(getPref('dt_drives_range', '30')) // remembered period; default last 30 days
  let sortMode = $state(getPref('dt_drives_sort', 'date_desc')) // remembered sort order
  // the stats cluster is collapsible: closed shows Miles/Drives/Time, open adds Avg/Top/Hwy
  let statsOpen = $state(getPref('dt_drives_stats', '0') === '1')
  // the speed row unfolds like the drive page's hero — a slide that cross-fades under reduced motion
  const slideStats = softly(slide, { duration: 180 })
  let totals = $state(null)
  let prior = $state(null) // same-length window immediately before, for the deltas
  let trips = $state([])
  let loading = $state(true)
  // Rendering from the local replica with no network. Derived from the sync store rather than
  // assigned inside loadTrips: it used to be a snapshot taken at load time, so the chip lied for
  // as long as the list stayed mounted — it appeared only if you happened to load while offline,
  // and never cleared when the connection came back. A standalone install (no server configured)
  // is not "offline"; it is complete, and must never wear the chip.
  let offline = $derived(hasServer() && !$syncStatus.online)

  let showHidden = $state(false)
  let searchOpen = $state(false) // the filter row's flavor text yields to the expanded search

  // client-side search over the loaded rows (no API — every row is already local).
  // `search` is the raw input; `searchQ` is debounced so keystrokes don't re-filter
  // the whole feed on every keypress.
  let search = $state('')
  let searchQ = $state('')
  let searchTimer
  $effect(() => {
    const v = search
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => (searchQ = v), 150)
    return () => clearTimeout(searchTimer)
  })


  const PERIODS = [
    { value: '1', label: '1 day' },
    { value: '7', label: '7 days' },
    { value: '30', label: '30 days' },
    { value: '', label: 'All time' },
  ]
  const SORTS = [
    { value: 'date_desc', label: 'Newest' },
    { value: 'date_asc', label: 'Oldest' },
    { value: 'dist_desc', label: 'Longest' },
    { value: 'dist_asc', label: 'Shortest' },
    { value: 'untagged', label: 'Untagged first' },
  ]
  const SORT_HEADERS = { dist_desc: 'Longest first', dist_asc: 'Shortest first', untagged: 'Untagged first' }
  // the human label for the active period, for the stats cluster's "Miles · 30 days" caption
  let periodLabel = $derived((PERIODS.find((p) => p.value === days) || {}).label || '')
  let sortLabel = $derived((SORTS.find((s) => s.value === sortMode) || {}).label || '')
  // "30 days · Newest" — the active filter, stated on the row itself so the icon buttons don't
  // have to grow labels. Yields the space to the search field when it expands.
  let filterLabel = $derived([periodLabel, sortLabel].filter(Boolean).join(' · '))
  // day dividers only make sense chronologically; the other sorts render one flat list
  let grouped = $derived(sortMode === 'date_desc' || sortMode === 'date_asc')

  // Fold the drive in progress into the list: tag its real row `_inProgress` once the
  // segmenter produces it, or prepend a synthesized live row before then, so a fresh drive
  // shows immediately with an "In progress" pill instead of appearing minutes later.
  let live = $derived($activeDrive)
  let feed = $derived.by(() => {
    if (!live) return trips
    const nowS = Date.now() / 1000
    const liveRows = trips.filter((r) => isLiveRow(r, live, nowS))
    // Normal case: one real row IS the whole live drive → pill it (keeps it tappable/labelled).
    if (liveRows.length === 1) {
      return trips.map((r) => (r === liveRows[0] ? { ...r, _inProgress: true } : r))
    }
    // Zero rows (before the segmenter's 2-min gate) OR more than one (an outage/park split the
    // drive into fragments) → collapse to ONE live row built from the native logger's own
    // running totals, which are correct across the outage (the full mileage from the real
    // start), and hide the fragments. The whole drive reads as one live drive; the bridge
    // merges the fragments into one durable row by the time it ends.
    const rest = trips.filter((r) => !isLiveRow(r, live, nowS))
    return [synthLiveRow(live, nowS), ...rest]
  })

  // apply the chosen sort (the server hands us newest-first; sort is a stable client pass).
  // A search query narrows the feed first — the in-progress synth row filters out too.
  // Vehicle filter (null = all). Narrows the feed like the search query; the live synth row
  // has no vehicle yet, so a specific-vehicle filter drops it too.
  let vehFilter = $state(null)
  // Dropdown options: "All vehicles" + one per registered vehicle (value '' == all → null).
  let vehOptions = $derived([
    { value: '', label: 'All vehicles' },
    ...$vehicles.map((v) => ({ value: v.id, label: v.name || 'Vehicle' })),
  ])
  let sortedTrips = $derived.by(() => {
    let a = filterRows(feed, searchQ, $tags).slice()
    if (vehFilter != null) a = a.filter((r) => r.vehicle_id === vehFilter)
    if (sortMode === 'date_asc') a.reverse()
    else if (sortMode === 'dist_desc') a.sort((x, y) => (y.distance_km || 0) - (x.distance_km || 0))
    else if (sortMode === 'dist_asc') a.sort((x, y) => (x.distance_km || 0) - (y.distance_km || 0))
    else if (sortMode === 'untagged') {
      const rank = (t) => (!t.tag_id && !t.excluded ? 0 : 1) // stable → keeps newest-first within a bucket
      a.sort((x, y) => rank(x) - rank(y))
    }
    return a
  })

  // ---- the render cap ----
  // A long All-time list is thousands of rows of real DOM, so it still gets a cap — but a cap
  // the user is TOLD about and can lift, not a silent slice that made "All time" quietly mean
  // "the last 300 drives". The totals strip above is computed over the whole period either way
  // (totalsLocal), so the numbers were never capped; only the list was, and it never said so.
  const RENDER_CAP = 300
  let showAll = $state(false)
  let visibleTrips = $derived.by(() => {
    if (showAll || sortedTrips.length <= RENDER_CAP) return sortedTrips
    if (!grouped) return sortedTrips.slice(0, RENDER_CAP)
    // Never cut a day in half: each day group carries a roll-up ("4 drives · 31.2 mi"), and a
    // day the cap sliced would print that day's *partial* total as if it were the day's total.
    // Rows are newest-first, so run the cap forward to the end of the day it landed in.
    let end = RENDER_CAP
    const lastDay = dayLabel(sortedTrips[end - 1].start_local)
    while (end < sortedTrips.length && dayLabel(sortedTrips[end].start_local) === lastDay) end++
    return sortedTrips.slice(0, end)
  })
  let hiddenByCap = $derived(sortedTrips.length - visibleTrips.length)
  // A new period/search/sort is a new question — re-arm the cap rather than leaving a
  // one-off "show all" holding thousands of rows open for the rest of the session.
  $effect(() => {
    days
    searchQ
    showHidden
    showAll = false
  })

  // shared multi-select — same machine as Mileage (lib/selection). Keyed by drive id
  // in render order, so a hold-to-extend range spans day dividers. Capped rows are not on
  // screen, so they are not selectable either — "All" selects what you can see.
  // The synthesized in-progress row is never selectable / openable.
  let flatIds = $derived(visibleTrips.map((t) => t.id).filter((id) => id !== IN_PROGRESS_ID))
  const pick = createSelection(() => flatIds)
  const reload = ({ fetch = true } = {}) => {
    loadTrips({ fetch })
    loadTotals()
    loadOutages()
  }
  const ba = createBulkActions(pick, { rows: () => trips, reload })

  // The drive data changed under us — a sync tick landed a new drive or a delta, an undo fired
  // (possibly from another tab), a tag rate was edited, the logger finished the drive that was in
  // progress. Repaint from the replica; do NOT re-sync (loadTrips: that would loop the tick).
  let rev0 = true
  $effect(() => {
    $drivesRev
    if (rev0) { rev0 = false; return }
    reload({ fetch: false })
  })

  // Windows the tracker itself recorded that it was NOT running (or was running blind), for the
  // active period. See health.js — and note what these are NOT: they are not holes in the GPS.
  // The "No tracking data" rows that used to live here read a hole in the fix stream and called
  // it a failure, which it isn't: a parked car and a dead tracker write exactly the same number
  // of fixes, so the log accused the tracker of dying every time the engine was off for an hour.
  // These rows come from the logger's own liveness ledger instead, so a row here means the
  // tracker has *stated* it was down — and an hour with no drives and no row means it was up,
  // beating, with nothing to record. Which is to say: you were parked.
  let outages = $state([])

  async function loadOutages() {
    const d = days ? Number(days) : 3650
    const [downs, conds, dismissed] = await Promise.all([
      downtimeFor(d).catch(() => []),
      conditionsFor(d).catch(() => []),
      dismissedOutageKeys(),
    ])
    outages = [...downs, ...blindSpans(conds)]
      .filter((o) => o.to - o.from >= NOTABLE_DOWN_S)
      .filter((o) => !dismissed.has(outageKey(o)))
      .sort((a, b) => a.from - b.from)
  }

  // Acknowledge an outage: drop it from the timeline (the underlying ledger fact is untouched) and
  // offer a beat to take it back. Removed from `outages` in place so the row leaves without a full
  // reload flashing the whole list.
  async function dismissOutage(o) {
    outages = outages.filter((x) => x !== o)
    await setOutageDismissed(o, true)
    pushUndo('Outage hidden', async () => {
      await setOutageDismissed(o, false)
      loadOutages()
    })
  }

  const driveRow = (t) => ({ key: 'd' + t.id, ts: t.start_ts || 0, trip: t })
  const outageRow = (o) => ({ key: `o${o.from}|${o.reason}`, ts: o.from, outage: o })

  // group consecutive drives under day headers, with a per-day roll-up; a non-date sort
  // collapses to a single labeled group so the order the user asked for is preserved.
  let groups = $derived.by(() => {
    if (!grouped) {
      let km = 0, min = 0
      for (const t of visibleTrips) { km += t.distance_km || 0; min += t.duration_min || 0 }
      // A non-date sort asks for an ORDER (longest, fastest), not a timeline — an outage has no
      // rank in it, so it doesn't appear.
      return [{ day: SORT_HEADERS[sortMode] || 'All drives', items: visibleTrips, km, min,
        rows: visibleTrips.map(driveRow) }]
    }
    const out = []
    let cur = null
    for (const t of visibleTrips) {
      const d = dayLabel(t.start_local)
      if (!cur || cur.day !== d) {
        cur = { day: d, items: [], km: 0, min: 0, rows: [] }
        out.push(cur)
      }
      cur.items.push(t)
      cur.rows.push(driveRow(t))
      cur.km += t.distance_km || 0
      cur.min += t.duration_min || 0
    }
    // Fold each outage into the day it happened on. A day the tracker was down through may have
    // no drives at all — and that is precisely the day you open this log to ask about — so it
    // gets a group of its own rather than silently not existing.
    //
    // Outages cover the whole period, so a capped list must not fold in one from *before* the
    // oldest drive it's showing: it would open a lone day group below the cutoff, under a footer
    // that just said those days weren't being shown.
    const floor = hiddenByCap && visibleTrips.length
      ? visibleTrips[visibleTrips.length - 1].start_ts || 0
      : 0
    const byDay = new Map(out.map((g) => [g.day, g]))
    for (const o of outages) {
      if (o.to < floor) continue
      const d = dayLabel(new Date(o.from * 1000))
      let g = byDay.get(d)
      if (!g) {
        g = { day: d, items: [], km: 0, min: 0, rows: [] }
        byDay.set(d, g)
        out.push(g)
      }
      g.rows.push(outageRow(o))
    }
    // Re-sort: the new day groups were appended, and an outage has to sit at its own hour among
    // the day's drives, not above or below all of them.
    const dir = sortMode === 'date_asc' ? 1 : -1
    for (const g of out) g.rows.sort((a, b) => dir * (a.ts - b.ts))
    out.sort((a, b) => dir * ((a.rows[0]?.ts || 0) - (b.rows[0]?.ts || 0)))
    return out
  })

  // % change of a stat vs the previous same-length period; null when there's no
  // comparable prior (All time, or the prior window had nothing).
  function delta(cur, prev) {
    if (prev == null || !prev || cur == null) return null
    return Math.round(((cur - prev) / prev) * 100)
  }

  // the drive's route split into endpoints so the row can render the drive as a
  // journey; `single` is the corridor fallback when neither end is a known place.
  function routeParts(t) {
    if (t._inProgress) return { from: t.start_label || '—', live: true }
    if (t.start_label || t.dest_label) return { from: t.start_label || '—', to: t.dest_label || '—' }
    return { single: t.corridor || 'Drive' }
  }

  // Both loaders read the replica FIRST and paint it, then revalidate against the server
  // in the background and swap the fresher answer in. The phone already holds every drive,
  // so nothing the user looks at may wait on a round trip (LOCAL_FIRST.md) — on a flaky
  // mobile link the network read can stall for seconds, and it must stall behind content
  // that is already on screen.
  //
  // Loaders are versioned: two quick period taps can resolve out of order, and the
  // older (slower) response must not win over the newer one.
  let totalsSeq = 0
  async function loadTotals() {
    const seq = ++totalsSeq
    const d = days ? Number(days) : null
    // Local roll-up, and ONLY local (LOCAL_FIRST.md): miles/time/top were always exact,
    // and avg/median are now the per-sample figures wherever the window's drives carry their
    // own embedded series — see localmileage.computeTotals. The old server revalidate
    // (`api.totals` + adopt) is gone: the phone never renders a server value where it can
    // compute its own, and only serverless-era history without a series still shows the `~`.
    // An empty window means the replica has nothing for this period yet (a fresh browser mid
    // first sync), so leave the strip absent rather than flashing a zeroed one.
    try {
      const [t, p] = await Promise.all([totalsLocal(d), d ? totalsLocal(d, 1) : Promise.resolve(null)])
      if (seq !== totalsSeq) return
      if (t?.trips) {
        totals = t
        prior = p
      }
    } catch (e) {}
  }
  // The replica is the ONLY producer of this list. It used to paint the replica and then
  // assign `api.recentTrips()` over it — but the phone segments its own fixes continuously
  // while the server only materializes `detail_trips` when it ingests, so a drive the phone
  // had captured but the server had not yet cut would paint and then be deleted by the
  // server's answer. (The two segmenters agree exactly on the same fixes; the divergence is
  // purely one of timing.) Assigning the server's rows also swapped every phone-owned row's
  // key from `L<start_ts>` to a numeric id, re-keying the whole list.
  //
  // So: sync, then re-read the replica. The server's drives arrive the way every other row
  // does — through `applyDelta` + `dedupPreferLocal`, which is what makes the phone
  // authoritative (LOCAL_FIRST.md). A second paint can now only add or update a row.
  let tripsSeq = 0
  // `fetch: false` = repaint from the replica and stop — no syncNow(). That is what a `drivesRev`
  // bump asks for, and the distinction is load-bearing: sync.js bumps at the end of a tick when
  // the tick changed something, so a repaint that called syncNow() would start the next tick,
  // which would bump, which would repaint… The replica is already up to date by the time we're
  // bumped — the tick is what updated it — so there is nothing to fetch anyway.
  async function loadTrips({ fetch = true } = {}) {
    const seq = ++tripsSeq
    loading = true
    const d = days ? Number(days) : null
    // No limit: the list asks for every drive in the period and caps its own *rendering*
    // (RENDER_CAP), so it can say "showing 300 of 812" instead of silently being handed 300 and
    // presenting them as the whole of All time. The read costs the same either way — the replica
    // hands over every drive regardless (sync.js).
    const read = () =>
      recentTripsLocal({ limit: null, includeHidden: showHidden, days: d }).catch(() => [])
    const local = await read()
    if (seq !== tripsSeq) return
    // Paint the replica the moment it's read. An empty replica keeps the skeleton up:
    // there is nothing to show yet, so the first sync is the first content.
    if (local.length) {
      trips = local
      loading = false
      pick.prune()
    }
    if (!hasServer() || !fetch) {
      trips = local
      loading = false
      pick.prune()
      return
    }
    try {
      // `syncNow` handles its own network failure (the replica just stays as it is) and
      // reports it on `syncStatus` — which the offline chip is derived from — so there is no
      // throw to catch here and nothing for this branch to set.
      await syncNow()
      const fresh = await read()
      if (seq !== tripsSeq) return
      trips = fresh
    } catch (e) {
      // A replica read failed: whatever painted above stands.
      if (seq !== tripsSeq) return
    } finally {
      if (seq === tripsSeq) {
        loading = false
        // drop selected ids that left the list (period/hidden change) so a bulk
        // action can never hit drives that are no longer on screen
        pick.prune()
      }
    }
  }

  onMount(() => {
    loadTags()
    loadVehicles()
    loadTotals()
    loadTrips()
    loadOutages()
  })

  // Come back to where you were. Opening a drive unmounts this list (the router swaps it for
  // DriveDetail), so returning re-mounts it at the top — 40 drives above the one you just looked
  // at. Restore ONCE, and only after rows are actually painted: scrolling to y before the list has
  // any height just lands at 0. Saving starts after that, so the fresh mount's own scroll-to-0
  // can't overwrite the position we're about to restore.
  let restored = false
  $effect(() => {
    if (behind) return
    if (!restored) {
      if (loading && !trips.length) return // nothing painted yet — nothing to scroll to
      restored = true
      const y = recallScroll('drives')
      if (y) tick().then(() => window.scrollTo(0, y))
    }
    return rememberOnScroll('drives')
  })

  function setDays(v) {
    days = v
    setPref('dt_drives_range', v)
    reload()
  }
  function setSort(v) {
    sortMode = v
    setPref('dt_drives_sort', v)
  }
  function setStatsOpen(v) {
    statsOpen = v
    setPref('dt_drives_stats', v ? '1' : '0')
  }
  function toggleHidden(v) {
    showHidden = v === undefined ? !showHidden : v
    loadTrips()
  }

  // Add a drive the tracker missed (manual.js). `adding` is either `true` (a blank form) or a
  // drive to seed from — "log that run again", which is how a repeat customer trip gets entered
  // in two taps instead of ten.
  let adding = $state(false)
</script>

<!-- title only, so this row collapses on mobile (the app bar already shows "Drives") and
     the stats sit at the very top; the period control lives down in the tools row. -->
<div class="ctxbar">
  <h1>Drives</h1>
  {#if offline}<span class="offline-chip" title="No connection — showing saved data">⚡ Offline</span>{/if}
</div>

<!-- On a desktop browser the stats + filters sit in a sticky rail and the log takes the main
     column; on a phone .webgrid/.web-rail/.web-main are `display: contents` and this markup
     lays out exactly as it did (styles/base.css → THE WEB PAGE). -->
<div class="webgrid">
<div class="web-rail">

<!-- period stats as an instrument cluster: Miles is the hero readout (the same hero+cells
     instrument as Mileage's Claim $) over a Drives · Time row; pulling the drawer line at the
     bottom drops a second row with Avg/Top/Hwy. Same pull as the drive page's hero and the live
     HUD — the three open the same way. -->
{#if totals}
  {@const approx = totals._approx_speed}
  {@const apxTitle = 'Approximate — computed on-device from per-drive averages (offline has no per-second GPS)'}
  {@const hwyTitle = 'Highway average — from the drives tracked since highway stats were added (60+ mph portions)'}
  {@const md = delta(totals.km, prior?.km)}
  <div class="cluster dcluster">
    <div class="clhead">
      <div class="clmain">
        <span class="clk">Distance · {periodLabel}</span>
        <span class="clv">
          <span class="cbig num">{num(dist0(totals.km))}</span><small>{distUnit()}</small>
          {#if md != null}<span class="cdelta" class:up={md > 0} class:down={md < 0} title="vs previous {days || ''} {days ? 'days' : 'period'}">{md > 0 ? '▲' : md < 0 ? '▼' : '◦'}{Math.abs(md)}%</span>{/if}
        </span>
      </div>
      <div class="clside">
        <div class="cs"><span class="k">Drives</span><span class="v num">{num(totals.trips)}</span></div>
        <div class="cs"><span class="k">Time</span><span class="v num">{hm((totals.moving_h || 0) * 60)}</span></div>
      </div>
    </div>
    {#if statsOpen}
      <div class="cgrid" transition:slideStats>
        <div class="cg" title={approx ? apxTitle : null}><span class="k">Avg{approx ? ' ~' : ''}</span><span class="v num">{spd(totals.avg_mph)}<small>{speedUnit()}</small></span></div>
        <div class="cg"><span class="k">Top</span><span class="v num">{spd(totals.top_mph)}<small>{speedUnit()}</small></span></div>
        <!-- "Hwy" alone read as a quantity of highway (miles? a share?). It's a SPEED, and an
             average one — the label has to say which, the same way Avg and Top do. -->
        <div class="cg" title={hwyTitle}><span class="k">Hwy avg</span><span class="v num">{totals.hwy_mph != null ? spd(totals.hwy_mph) : '—'}{#if totals.hwy_mph != null}<small>{speedUnit()}</small>{/if}</span></div>
      </div>
    {/if}
    <!-- The drawer line (.cldrawer, base.css) — the same pull the drive page's hero and the live
         HUD use. The label is for screen readers only: on screen the pill is the whole affordance. -->
    <button class="cldrawer" aria-expanded={statsOpen}
            aria-label={statsOpen ? 'Hide speed stats' : 'Show speed stats'}
            onclick={() => setStatsOpen(!statsOpen)}><i></i></button>
  </div>
{/if}

<!-- one control row: a single Display menu (range · order · show-hidden), an optional
     vehicle filter, the Select toggle, and a collapsible search icon. The bulk action bar
     itself is anchored bottom (SelectionHost). -->
{#snippet vehIcon()}
  <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M5 13l1.4-4.1A2 2 0 0 1 8.3 7.5h7.4a2 2 0 0 1 1.9 1.4L19 13v4.5a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1V17H8v.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z"/>
    <line x1="5" y1="13" x2="19" y2="13"/><circle cx="7.5" cy="15" r=".6"/><circle cx="16.5" cy="15" r=".6"/>
  </svg>
{/snippet}
<div class="listtools">
  <DisplayOptions range={days} rangeOptions={PERIODS} onrange={setDays} rangeLabel="Show"
                  sort={sortMode} sortOptions={SORTS} onsort={setSort} align="left"
                  hidden={showHidden} onhidden={toggleHidden} hiddenLabel="Show hidden drives" />
  <!-- same reasoning as the row chip: filtering by vehicle needs at least two of them -->
  {#if $vehicles.length > 1}
    <Dropdown value={vehFilter ?? ''} options={vehOptions} onchange={(v) => (vehFilter = v || null)}
              ariaLabel="Vehicle" align="left" icon={vehIcon} />
  {/if}
  {#if trips.length}
    <button class="seltoggle" class:on={pick.active} aria-pressed={pick.active}
            title="Select drives" aria-label="Select drives"
            onclick={() => (pick.active ? pick.clear() : pick.enter())}>
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="9 11 12 14 20 6"/><path d="M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/>
      </svg>
    </button>
  {/if}
  <!-- the active filter, said out loud. The Display control is icon-only to keep the row on one
       line, which left the current period/order invisible until you opened the menu. This states
       it in the row's dead space — centered between the filter controls and search — and gets out
       of the way when search expands to claim that space. -->
  {#if !searchOpen}
    <span class="filterlbl">{filterLabel}</span>
  {/if}
  <SearchField bind:value={search} bind:expanded={searchOpen}
               placeholder="Search drives" ariaLabel="Search drives" />
  <!-- Add a drive the tracker missed (manual.js). Sits at the far end of the tool row, past
       search: this is a list ACTION, and the create sits last rather than as a floating button
       that covers the list it's adding to. -->
  <button class="seltoggle addbtn" title="Add a drive" aria-label="Add a drive"
          onclick={() => (adding = true)}>
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14"/>
    </svg>
  </button>
</div>

</div><!-- /web-rail -->
<div class="web-main">

<!-- One drive's contents, shared by the live row and the ordinary one (they differ only in their
     wrapper: the live row isn't selectable or openable). Four blocks, each visually its own:
     the departure clock · the journey · the tags · the numbers. -->
{#snippet driveBody(t, rp)}
  {@const auto = String(t.source || '').startsWith('rule:')}
  {@const hasVeh = t.vehicle_id != null && $vehicles.length > 1}
  {@const manual = isManual(t)}
  {@const hasMarks = t.tag_id || t.layover_min > 0 || t.split_leg || t.excluded || t.hidden || hasVeh || manual}
  <span class="rtime num">{timeLabel(t.start_local)}</span>

  <!-- the journey. Endpoints STACK on a dot-and-line rail rather than sharing one line: side by
       side they fought over the same width (a long origin ellipsed the destination away), and
       with the speed stats gone from line 2 the row had a whole empty line to give them. -->
  {#if rp.single}
    <div class="rroute one"><span class="ep to">{rp.single}</span></div>
  {:else}
    <div class="rroute">
      <span class="rrail" aria-hidden="true">
        <i class="d1"></i><i class="ln"></i><i class="d2" class:live={rp.live}></i>
      </span>
      <span class="ep from">{rp.from}</span>
      {#if rp.live}
        <span class="pill-live liveslot"><span class="dot"></span>In progress</span>
      {:else}
        <span class="ep to">{rp.to}</span>
      {/if}
    </div>
  {/if}

  <!-- tags + markers, stacked in their own column and right-justified against the numbers -->
  {#if hasMarks}
    <div class="rmarks">
      {#if t.tag_id}
        {@const tg = tagById($tags, t.tag_id)}
        <span class="tagchip" class:auto style="--pc:{tg.color}"
              title={auto ? `Auto-tagged: ${tg.name}` : `Mileage: ${tg.name}`}>
          {tagAbbr(tg.name)}{#if auto}<span class="autodot" aria-hidden="true"></span>{/if}
        </span>
      {/if}
      <!-- the marks, one drawn family (lib/icons.js). The first two say the TRACK was edited —
           this drive is one half of a cut you made, or it swallowed a stop you merged across —
           and both are reversible from the drive itself. They used to be an emoji gas pump, which
           said neither. -->
      <!-- Entered by hand, and SAID so. A mileage log that mixes measured and typed drives without
           distinguishing them is a log you can't defend; this is the one mark here that exists for
           the auditor rather than for the driver. -->
      {#if manual}<span class="mk manual" title="Added by hand — not tracked"><Icon name="pencil" size={14} /></span>{/if}
      {#if t.split_leg}<span class="mk" title="Split from a longer drive"><Icon name="split" size={15} /></span>{/if}
      {#if t.layover_min > 0}<span class="mk" title="Merged — {hm(t.layover_min)} of stops absorbed"><Icon name="merge" size={15} /></span>{/if}
      {#if t.excluded}<span class="mk" title="Excluded from mileage log"><Icon name="exclude" size={15} /></span>{/if}
      {#if t.hidden}<span class="mk" title="Hidden from list"><Icon name="hidden" size={15} /></span>{/if}
      <!-- one car in the app means the chip says nothing you don't already know -->
      {#if hasVeh}<VehicleChip id={t.vehicle_id} />{/if}
    </div>
  {/if}

  <div class="rright">
    <span class="dist num">{dist1(t.distance_km)}<span class="u"> {distUnit()}</span></span>
    <span class="rdur num">{durList(t.duration_min)}</span>
  </div>
  <span class="rchev" aria-hidden="true"></span>
{/snippet}

<!-- the log — one drive per row, read left to right as a journey: when it left (left rail),
     where it went (from → to, stacked on a dot-and-line so the two endpoints each get the full
     width instead of splitting it), what it was tagged (icons, stacked right), and how far/long
     (the numbers). No speed numbers and no map thumbnail: both live on the drive's detail page. -->
{#if loading && !trips.length}
  <div class="log" aria-busy="true">
    <div class="day-card">
      {#each Array(8) as _, i}
        <div class="list-row drow sk">
          <span class="shimmer w-time"></span>
          <div class="rroute one">
            <span class="shimmer w-loc" style="width:{90 + ((i * 17) % 70)}px"></span>
            <span class="shimmer w-loc" style="width:{110 + ((i * 29) % 60)}px"></span>
          </div>
          <div class="rright"><span class="shimmer w-dist"></span><span class="shimmer w-dur"></span></div>
        </div>
      {/each}
    </div>
  </div>
{:else if !trips.length}
  <!-- The old copy here told a first-run user to "connect your phone (More → API token)" — a
       menu that no longer exists, for a server the app doesn't need. The phone logs its own
       drives and segments them itself, so on the app there is nothing to connect: turn tracking
       on and drive. Only the website (no bridge) is genuinely waiting on a phone. -->
  <Card>
    {#if hasNative()}
      <EmptyState icon="🚗" title="No drives yet">
        Turn tracking on and drivetime logs your drives by itself — each one with its map, speeds
        and mileage, right here on the phone.
      </EmptyState>
    {:else}
      <EmptyState icon="🚗" title="No drives yet">
        Drives logged on your phone appear here, with maps &amp; speed profiles.
      </EmptyState>
    {/if}
  </Card>
{:else if searchQ.trim() && !groups.length}
  <Card><EmptyState icon="🔍" title="No matches">No drives match “{searchQ.trim()}”.</EmptyState></Card>
{:else}
  <div class="log" class:selecting={pick.active}>
    {#each groups as g}
      <section class="day-group">
        <div class="day-head">
          <span class="dday">{g.day}</span>
          <!-- hm(), not durList(): this is an aggregate, and a day's driving to the second is noise -->
          {#if g.items.length}
            <span class="sum">{g.items.length} {g.items.length === 1 ? 'drive' : 'drives'} · {dist1(g.km)} {distUnit()} · {hm(g.min)}</span>
          {:else}
            <!-- an outage-only day: "0 drives · 0.0 mi · 0m" would read as a data point. It isn't. -->
            <span class="sum">No drives</span>
          {/if}
        </div>
        <div class="day-card">
      {#each g.rows as r (r.key)}
        {#if r.outage}
          <div class="list-row orow" class:fault={r.outage.fault}>
            <span class="oicon" aria-hidden="true">{r.outage.fault ? '⚠' : '⏸'}</span>
            <span class="obody">
              <span class="otitle">{r.outage.fault ? 'Tracker wasn’t running' : 'Not tracking'}</span>
              <span class="ometa">{clockHM(r.outage.from)}–{clockHM(r.outage.to)} · {gapCause(r.outage)}</span>
            </span>
            <span class="odur">{hm((r.outage.to - r.outage.from) / 60)}</span>
            <button class="odismiss" aria-label="Hide this outage" title="Hide this outage" onclick={() => dismissOutage(r.outage)}>
              <Icon name="close" size={15} />
            </button>
          </div>
        {:else}
          {@const t = r.trip}
          {@const rp = routeParts(t)}
          {#if t.id === IN_PROGRESS_ID}
            <div class="list-row drow inprog" title="Drive in progress">
              {@render driveBody(t, rp)}
            </div>
          {:else}
            <div
              class="list-row drow"
              class:sel={pick.active}
              class:hidden-row={t.hidden}
              class:picked={pick.has(t.id)}
              use:selectableRow={{ pick, id: t.id, onopen: (id) => push('/drive/' + id) }}
              title={routeLabel(t)}
            >
              {#if pick.active}
                <span class="selcheck" class:on={pick.has(t.id)} aria-hidden="true"></span>
              {/if}
              {@render driveBody(t, rp)}
            </div>
          {/if}
        {/if}
      {/each}
        </div>
      </section>
    {/each}
    <!-- The cap, said out loud. "All time" used to hand back its newest 300 drives and present
         them as all of them; the totals above were always computed over the full period, so the
         list was the only thing quietly disagreeing with them. -->
    {#if hiddenByCap}
      <div class="capnote">
        <span>Showing {num(visibleTrips.length)} of {num(sortedTrips.length)} drives</span>
        <button class="capbtn" onclick={() => (showAll = true)}>Show all</button>
      </div>
    {/if}
  </div>
{/if}

</div><!-- /web-main -->
</div><!-- /webgrid -->

<!-- bottom contextual action bar + delete confirm (shared chrome with Mileage). `total` is what
     is ON SCREEN (the cap trims the rest), so "All" and its count can't claim rows the user
     can't see and a bulk action can't reach. -->
<SelectionHost {pick} actions={ba} total={flatIds.length} tags={$orderedTags} {showHidden} />

{#if adding}
  <DriveFormModal onclose={() => (adding = false)} ondone={loadTrips} />
{/if}

<style>
  /* the active filter, stated in the row's dead space: centered between the filter controls and
     the search field, italic so it reads as a caption on the controls rather than a control. */
  .filterlbl {
    flex: 1;
    min-width: 0;
    text-align: center;
    font-size: var(--fs-12);
    font-style: italic;
    color: var(--text-mut);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .offline-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-left: 8px;
    padding: 2px 8px;
    font-size: 12px;
    font-weight: var(--fw-medium);
    color: var(--warn);
    border: 1px solid var(--warn);
    white-space: nowrap;
  }

  /* the instrument cluster (.cluster/.clhead/.cbig/.cgrid/.cg/.cldrawer live in base.css). Drives
     puts Miles in the hero slot — the same weight as Mileage's Claim $, inked in the
     accent — over a Drives · Time row, dropping a second row of Avg/Top/Hwy when the
     drawer at the bottom is pulled. The cluster is no longer one big tap target: only
     the .cldrawer bar toggles, so tapping a stat can't collapse the block by accident. */
  .dcluster .clhead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    background: linear-gradient(180deg, var(--accent-soft), transparent);
    /* Shut, the head runs straight into the drawer line with no rule between them — that is what
       makes the two read as one object. Open, the cgrid's border-top is the divider. */
    border-bottom: 0;
  }
  .dcluster .cbig {
    color: var(--accent);
  }
  /* Drives · Time: two right-aligned cells with a hairline between them, so the two numbers
     read as a pair of separate readouts instead of running into each other. */
  .dcluster .clside {
    display: flex;
    gap: 0;
    flex: none;
  }
  .dcluster .cs {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 0 var(--sp-3);
    text-align: right;
    white-space: nowrap;
  }
  .dcluster .cs:first-child {
    padding-left: 0;
  }
  .dcluster .cs:last-child {
    padding-right: 0;
  }
  .dcluster .cs + .cs {
    border-left: 1px solid var(--border);
  }
  .dcluster .cs .k {
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-dim);
  }
  .dcluster .cs .v {
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    color: var(--text);
    font-variant-numeric: tabular-nums;
  }
  /* expanded second line: Avg / Top / Hwy as thirds (base .cg borders draw the dividers), under
     its own top hairline that separates it from the head */
  .dcluster .cgrid {
    grid-template-columns: repeat(3, 1fr);
    border-top: 1px solid var(--border);
  }
  .cdelta {
    margin-left: 5px;
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    color: var(--text-mut);
    font-variant-numeric: tabular-nums;
  }
  .cdelta.up {
    color: var(--good);
  }
  .cdelta.down {
    color: var(--bad);
  }

  /* list tools row: count + hidden toggle (left), period/sort/select (right).
     Wraps on a narrow phone rather than overflowing. */
  .listtools {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-bottom: var(--sp-2);
  }
  /* the Select toggle — a square icon button matching the other filter controls;
     a pressed (accent) state while active */
  .seltoggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 38px;
    height: 38px;
    padding: 0;
    border: 1px solid transparent;
    background: var(--surface-3);
    color: var(--text-dim);
    border-radius: var(--r-sm);
    cursor: pointer;
  }
  .seltoggle:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .seltoggle.on {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
    background: var(--accent-soft);
  }
  /* Add-a-drive is the one CREATE in this row of filters, so it carries the accent — but it stays
     the same 38px square as its neighbours rather than becoming a floating button that covers the
     list it is adding to. */
  .addbtn {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 35%, var(--border));
  }
  .addbtn:hover {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  }

  /* Direction A — each day is its own card, with the date sitting OUTSIDE the card on the
     page background (a grouped list). The bold mixed-case date reads as a section label,
     not an uppercase table header, and the per-day cards give clean separation in both
     themes (white cards on grey in light, raised surfaces on near-black in dark). */
  .log {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  /* the "showing 300 of 812" line that closes a capped list */
  .capnote {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-2) 0;
    font-size: var(--fs-13);
    color: var(--text-mut);
  }
  .capbtn {
    min-height: 44px;
    padding: 0 var(--sp-4);
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: var(--r-sm);
    font: inherit;
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .capbtn:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
  .day-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-3);
    padding: 0 var(--sp-2) var(--sp-2);
  }
  .dday {
    font-size: var(--fs-13);
    font-weight: var(--fw-bold);
    letter-spacing: -0.01em;
    color: var(--text);
  }
  .day-head .sum {
    font-size: var(--fs-12);
    font-weight: var(--fw-medium);
    color: var(--text-mut);
    font-variant-numeric: tabular-nums;
  }
  .day-card {
    background: var(--surface-1);
    border: 1px solid transparent;
    box-shadow: var(--sh-sm);
    border-radius: var(--r-sm);
    overflow: hidden;
  }

  /* THE DRIVE ROW — four blocks, each with its own job and its own edge, left to right:
     the departure clock (behind a hairline) · the journey · the tags · the numbers · a chevron.
     It used to be a two-line block of text that happened to be tappable; the point of the rules
     below is that it now reads as one object you press. */
  .drow {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: 10px var(--sp-3) 10px var(--sp-4);
    background: none;
    min-height: 0;
  }
  /* hover ONLY where a pointer can actually hover. Without this guard the Android WebView
     applies :hover on touchstart and never clears it on a drag, so scrolling the list with a
     finger left a lit accent wash (and the ::before rail) stuck on whatever row you pushed off
     from. DriveDetail already guards its hovers the same way. */
  @media (hover: hover) {
    .drow:hover {
      background: color-mix(in srgb, var(--accent) 8%, transparent);
    }
    .drow:hover .ep.to {
      color: var(--accent-strong);
    }
    .drow:hover .rchev {
      color: var(--accent);
      opacity: 1;
    }
  }
  /* pressed: the row acknowledges the touch. :active (unlike :hover) is a real gesture state the
     WebView clears when a press turns into a scroll, so it's safe on the phone. */
  .drow:active {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }
  .drow.hidden-row {
    opacity: 0.5;
  }

  /* THE OUTAGE ROW — a window the tracker itself recorded that it was not running.
     Deliberately NOT a drive: no clock column, no chevron, nothing to open, and no pointer
     cursor, because there is nothing behind it. It is an explanation sitting where the missing
     drives would have been. Muted by default — most outages are benign (you turned tracking
     off, the phone rebooted) and a day full of red for a reboot is the noise this feature is a
     correction of; only a `fault` (the phone killed the tracker) takes the warning colour. */
  .orow {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: 10px var(--sp-3) 10px var(--sp-4);
    background: none;
    cursor: default;
    min-height: 0;
  }
  .oicon {
    flex: none;
    width: 22px;
    text-align: center;
    font-size: var(--fs-13);
    color: var(--text-mut);
  }
  .obody {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .otitle {
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    color: var(--text-dim);
  }
  .ometa {
    font-size: var(--fs-12);
    color: var(--text-mut);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .odur {
    flex: none;
    font-size: var(--fs-12);
    font-weight: var(--fw-medium);
    color: var(--text-mut);
    font-variant-numeric: tabular-nums;
  }
  .orow.fault .oicon,
  .orow.fault .otitle,
  .orow.fault .odur {
    color: var(--warn);
  }
  /* Acknowledge the outage: it's read, hide the row (the ledger fact stays). Muted until touched
     so it doesn't compete with the drive rows; a real 34px target on the phone. */
  .odismiss {
    flex: none;
    width: 34px;
    height: 34px;
    margin: -6px calc(var(--sp-3) * -1 + 2px) -6px 0;
    display: grid;
    place-items: center;
    background: none;
    border: 0;
    border-radius: var(--r-sm);
    color: var(--text-mut);
    cursor: pointer;
  }
  .odismiss:hover {
    color: var(--text);
    background: var(--surface-2);
  }

  /* departure clock — the row's left anchor, held in a fixed-width column behind a hairline so
     the times line up down the list and read as a column, not as the first word of the route.
     Primary tier: "when did I drive" is a headline fact here, not a caption. */
  .rtime {
    display: flex;
    align-items: center;
    flex: none;
    align-self: stretch;
    min-width: 60px;
    padding-right: var(--sp-3);
    border-right: 1px solid var(--border);
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  /* THE JOURNEY — origin above destination on a dot-and-line rail. Stacking them is what buys
     the endpoints their width back: side by side they shrank each other (a long origin ellipsed
     the destination down to nothing), and each now gets the full column. The rail is what makes
     the two lines read as one trip rather than two unrelated place names. */
  .rroute {
    display: grid;
    grid-template-columns: 13px minmax(0, 1fr);
    align-items: center;
    column-gap: var(--sp-2);
    row-gap: 1px;
    flex: 1 1 auto;
    min-width: 0;
  }
  /* no known endpoints (the corridor fallback): one centered line, no rail to draw */
  .rroute.one {
    grid-template-columns: minmax(0, 1fr);
  }
  .rrail {
    display: flex;
    flex-direction: column;
    align-items: center;
    grid-column: 1;
    grid-row: 1 / span 2;
    align-self: stretch;
    padding: 6px 0;
  }
  .rrail .d1 {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-mut);
  }
  .rrail .ln {
    flex: 1;
    width: 2px;
    min-height: 6px;
    margin: 2px 0;
    border-radius: 1px;
    background: var(--border-strong);
  }
  /* the destination is a ring, not a dot — an arrival, and the accent-inked end of the line */
  .rrail .d2 {
    flex: none;
    box-sizing: border-box;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    border: 2px solid var(--accent);
    background: var(--surface-1);
  }
  /* still driving: the rail's far end is the live pulse, so the drive is unfinished at a glance */
  .rrail .d2.live {
    border-color: var(--good);
    background: var(--good);
    animation: pulse 1.8s infinite;
  }
  .ep {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-place);
    letter-spacing: -0.01em;
  }
  /* where it started: context, so the secondary tier */
  .ep.from {
    grid-column: 2;
    grid-row: 1;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    color: var(--text-dim);
  }
  /* where it ENDED: the headline. Where you went is the thing you scan a drive log for. */
  .ep.to {
    grid-column: 2;
    grid-row: 2;
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    color: var(--text);
  }
  .rroute.one .ep.to {
    grid-column: 1;
    grid-row: 1;
  }
  .liveslot {
    grid-column: 2;
    grid-row: 2;
    justify-self: start;
  }

  /* TAGS — icons in their own column, stacked and right-justified against the numbers. They sat
     on line 2 under the route before, which is the line the endpoints now want. `overflow` is the
     guard that keeps a wordy vehicle name from ever eating the journey's width. */
  .rmarks {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    justify-content: center;
    gap: 4px;
    flex: none;
    max-width: 92px;
    overflow: hidden;
  }
  /* the chevron: the row says out loud that it opens. Hidden while selecting (a tap picks the
     drive, it doesn't open it) and on the live row (there's nothing to open yet). */
  .rchev {
    flex: none;
    width: 7px;
    height: 7px;
    margin-left: 2px;
    border-top: 2px solid currentColor;
    border-right: 2px solid currentColor;
    transform: rotate(45deg);
    color: var(--text-mut);
    opacity: 0.5;
  }
  .drow.sel .rchev,
  .drow.inprog .rchev {
    display: none;
  }
  /* mileage tag as a colour-keyed letter (B/M/…) — legible where the bare dot wasn't */
  .tagchip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 3px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--pc) 20%, transparent);
    color: var(--pc);
    font-size: var(--fs-11);
    font-weight: var(--fw-bold);
    line-height: 1;
    flex: none;
    /* no align-self: the .rmarks column right-justifies every icon in it */
  }
  /* auto-tagged (by a rule): a tiny outlined dot on the chip's corner marks provenance. */
  .tagchip.auto {
    position: relative;
    gap: 2px;
  }
  .tagchip .autodot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--pc);
    outline: 1.5px solid var(--surface-1);
  }
  /* a row mark — drawn, not typed (lib/icons.js), so it takes the row's muted colour and the
     theme instead of the OS's idea of an emoji */
  .mk {
    display: inline-flex;
    color: var(--text-mut);
    flex: none;
  }
  /* Live drive: an "In progress" pill until the drive finalizes into an ordinary row. */
  .pill-live {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 8px;
    border-radius: var(--r-pill);
    background: color-mix(in srgb, var(--good) 15%, transparent);
    color: var(--good);
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.03em;
    vertical-align: middle;
  }
  .pill-live .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--good);
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--good) 60%, transparent);
    animation: pulse 1.8s infinite;
  }
  @keyframes pulse {
    0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--good) 55%, transparent); }
    70% { box-shadow: 0 0 0 6px transparent; }
    100% { box-shadow: 0 0 0 0 transparent; }
  }
  .drow.inprog {
    cursor: default;
  }
  /* THE NUMBERS: distance over duration, right-aligned in a fixed-width column so they line up
     down the list (the far edge of the row is a column of figures, not a ragged margin). */
  .rright {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    justify-content: center;
    gap: 2px;
    flex: none;
    min-width: 66px;
    text-align: right;
  }
  .dist {
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .dist .u {
    font-family: var(--font-ui);
    color: var(--text-mut);
    font-weight: var(--fw-normal);
  }
  /* how long it took — a headline fact, so the secondary tier, not the caption tier it was in */
  .rdur {
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  /* ---- the cluster in the desktop rail (styles/base.css → THE WEB PAGE) ----
     The head's one-line shape (hero left, Drives/Time hard right) is the wide page's problem
     in miniature once it's in a 340px column, so at width it stacks: the distance hero on its
     own line, then Drives/Time as two cells on the same divided grid as the Avg/Top/Hwy row
     that drops in below. The rail reads as one instrument panel, top to bottom. */
  @media (min-width: 1024px) and (pointer: fine) {
    .dcluster .clhead {
      flex-direction: column;
      align-items: stretch;
      gap: var(--sp-3);
      padding-bottom: var(--sp-3);
    }
    .dcluster .cbig {
      font-size: var(--fs-46);
    }
    .dcluster .clside {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0;
      padding-top: var(--sp-3);
      border-top: 1px solid var(--border);
    }
    .dcluster .cs {
      text-align: left;
    }
    .dcluster .cs + .cs {
      padding-left: var(--sp-3);
      border-left: 1px solid var(--border);
    }
    /* the tools panel wraps at 340px: let the caption hold the line above the search field
       rather than being squeezed to an ellipsis beside it */
    .filterlbl {
      flex: 1 0 auto;
    }
  }

  /* loading skeleton widths (the shimmer itself is shared, styles/base.css) — two stacked
     endpoint bars, matching the journey the real row draws */
  .sk .w-time {
    width: 46px;
    height: 10px;
  }
  .sk .w-loc {
    height: 11px;
  }
  .sk .w-dist {
    width: 52px;
    height: 12px;
  }
  .sk .w-dur {
    width: 40px;
    height: 10px;
  }
</style>
