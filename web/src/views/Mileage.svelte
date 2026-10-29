<script>
  import { onMount, tick } from 'svelte'
  import { push } from 'svelte-spa-router'
  import { recallScroll, rememberOnScroll } from '../lib/scrollmem.js'
  import { hasServer } from '../lib/api.js'
  import { mileageReportLocal, rangeFor, MILEAGE_RANGES } from '../lib/localmileage.js'
  import { syncNow, trackEditsByTs } from '../lib/sync.js'
  import { toast, tags, orderedTags, loadTags, drivesRev, vehicles, loadVehicles } from '../lib/stores.js'
  import VehicleChip from '../components/VehicleChip.svelte'
  import { dayLabel, timeLabel, num, periodBucket, distMi1, distUnit, hm } from '../lib/format.js'
  import Icon from '../components/Icon.svelte'
  import { usd, tagById } from '../lib/purpose.js'
  import { filterRows } from '../lib/rowfilter.js'
  import Card from '../components/Card.svelte'
  import Dropdown from '../components/Dropdown.svelte'
  import DisplayOptions from '../components/DisplayOptions.svelte'
  import SearchField from '../components/SearchField.svelte'
  import { getPref, setPref } from '../lib/prefs.js'
  import EmptyState from '../components/EmptyState.svelte'
  import TagsModal from '../components/TagsModal.svelte'
  import ExportModal from '../components/ExportModal.svelte'
  import SelectionHost from '../components/SelectionHost.svelte'
  import DriveFormModal from '../components/DriveFormModal.svelte'
  import TagPopover from '../components/TagPopover.svelte'
  import { selectableRow } from '../lib/selectableRow.js'
  import { createSelection } from '../lib/selection.svelte.js'
  import { createBulkActions } from '../lib/bulkActions.svelte.js'
  import { tagDrives, excludeDrives, saveDriveNote } from '../lib/driveActions.js'
  import { activeDrive, synthLiveRow, isLiveRow, IN_PROGRESS_ID } from '../lib/live.js'

  // Period presets live in localmileage.js — the Export pop-up carries this screen's period in
  // and can change it, and two copies of "this quarter" would eventually disagree.
  const RANGES = MILEAGE_RANGES
  const SORTS = [
    { value: 'date_desc', label: 'Newest' },
    { value: 'date_asc', label: 'Oldest' },
    { value: 'dist_desc', label: 'Longest' },
    { value: 'dist_asc', label: 'Shortest' },
    { value: 'untagged', label: 'Needs a tag' },
  ]

  // App's inert second mount of this view, under an open drive card — it stays out of the scroll
  // memory (see Drives.svelte for why).
  let { behind = false } = $props()

  let range = $state(getPref('dt_mileage_range', 'year')) // remembered period
  let sortMode = $state(getPref('dt_mileage_sort', 'date_desc')) // remembered sort
  let from = $state('')
  let to = $state('')
  let filter = $state('') // '' | tag_id (number) | 'unclassified' | 'excluded'
  // Vehicle filter (null = all), parallel to the Drives page.
  let vehFilter = $state(null)
  // client-side search over the loaded ledger rows (no API — every row is local);
  // `search` is raw input, `searchQ` is debounced so keystrokes don't refilter each press.
  let search = $state('')
  let searchQ = $state('')
  let searchTimer
  $effect(() => {
    const v = search
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => (searchQ = v), 150)
    return () => clearTimeout(searchTimer)
  })
  let report = $state(null)
  let loading = $state(true)
  // human label for the active period, for the stat cluster's "Claim · This year" caption
  let rangeLabel = $derived((RANGES.find((r) => r.value === range) || {}).label || '')
  let sortLabel = $derived((SORTS.find((s) => s.value === sortMode) || {}).label || '')
  // the active filter said out loud, so the icon-only Display control doesn't hide it
  let filterLabel = $derived([rangeLabel, sortLabel].filter(Boolean).join(' \u00b7 '))
  let searchOpen = $state(false)

  // The report is pure computation over drives the phone already holds, so the replica is the
  // ONLY thing this view renders (LOCAL_FIRST.md). Revalidating meant fetching the server's
  // own report and assigning it over the painted one — but the two reports are built by two
  // segmenters over two id spaces, so the swap re-keyed every phone-owned row (`L<start_ts>`
  // → numeric id) and re-resolved the sort's ties in the server's arrival order. Rows the
  // server hadn't segmented yet vanished; tied rows swapped places. Both were visible as a
  // flicker a few hundred ms after paint.
  //
  // So: sync, then re-read the replica. The server's drives reach this view the way every
  // other row does — through the replica — which keeps one id space, one sort order, and one
  // producer. A second paint can now only add or update a row, never re-key or re-order one.
  // Versioned so two quick range taps can't resolve out of order.
  let loadSeq = 0
  // `fetch: false` = re-derive the report from the replica and stop — no syncNow(). That is what
  // a `drivesRev` bump asks for, and it must stay that way: sync.js bumps at the end of a tick
  // that changed something, so a repaint that re-synced would start the next tick, which would
  // bump again. The replica is already current when we're bumped — the tick is what updated it.
  // The split/merged marks on a ledger row. Kept OUT of the report (which is a key-for-key mirror
  // of mileage.py — see localmileage.js) and looked up beside it: a mark is a display fact about
  // the drive, not a figure on the claim.
  let edits = $state(new Map())
  const editsFor = (row) => edits.get(row.start_ts) || null

  async function load({ fetch = true } = {}) {
    const seq = ++loadSeq
    loading = true
    const [f, t] = range === 'all' ? [from || null, to || null] : rangeFor(range)
    let painted = false
    trackEditsByTs().then((m) => { if (seq === loadSeq) edits = m }).catch(() => {})
    try {
      const local = await mileageReportLocal(f, t, null)
      if (seq !== loadSeq) return
      // An empty replica (a fresh browser mid first sync) has no report to show — keep the
      // loading card up rather than flashing "no drives" before the first sync lands. A REPAINT
      // is the opposite case: the replica is already authoritative, so an empty report is the
      // truth (you just deleted your last drive of the period) and must land, or the ledger sits
      // on rows that no longer exist.
      if (local.rows?.length || !hasServer() || !fetch) {
        report = local
        loading = false
        painted = true
        pick.prune()
      }
    } catch (e) {}
    if (!hasServer() || !fetch) {
      if (seq === loadSeq) loading = false
      return
    }
    try {
      // `syncNow` never rejects — an offline pull just leaves the replica as it is — so this
      // only ever fails if the replica read itself does.
      await syncNow() // pull the server's drives into the replica, then re-derive from it
      const fresh = await mileageReportLocal(f, t, null)
      if (seq !== loadSeq) return
      report = fresh
      pick.prune()
    } catch (e) {
      // Only a failure with nothing on screen is worth interrupting the user over — a report
      // already painted from the replica stands.
      if (seq === loadSeq && !painted && !report) toast('Could not load mileage report', 'bad')
    } finally {
      if (seq === loadSeq) loading = false
    }
  }
  // Tags feed the chips, not the report — they load alongside it, never in front of it.
  onMount(() => {
    loadTags()
    loadVehicles()
    load()
  })

  // Come back to where you were in the ledger — same machinery as Drives (scrollmem.js). This
  // list is the longer of the two (a whole tax year of drives), so losing your place in it every
  // time you open a drive to check what it was is the more expensive of the two.
  let restored = false
  $effect(() => {
    if (behind) return
    if (!restored) {
      if (loading && !report) return // nothing painted yet — nothing to scroll to
      restored = true
      const y = recallScroll('mileage')
      if (y) tick().then(() => window.scrollTo(0, y))
    }
    return rememberOnScroll('mileage')
  })

  function setRange(v) {
    range = v
    setPref('dt_mileage_range', v)
    if (v !== 'all') {
      const [f, t] = rangeFor(v)
      from = f
      to = t
    }
    load()
  }
  function setSort(v) {
    sortMode = v
    setPref('dt_mileage_sort', v)
  }
  function curRange() {
    return range === 'all' ? [from || null, to || null] : rangeFor(range)
  }

  // Fold the drive in progress into the ledger: pill its real row once segmented, else a
  // synthesized untagged row (only when today is in range), so it shows live with a pill.
  let live = $derived($activeDrive)
  let baseRows = $derived.by(() => {
    const base = report?.rows || []
    if (!live) return base
    const nowS = Date.now() / 1000
    const liveRows = base.filter((r) => isLiveRow(r, live, nowS))
    // Normal case: one real row IS the whole live drive → pill it.
    if (liveRows.length === 1) {
      return base.map((r) => (r === liveRows[0] ? { ...r, _inProgress: true } : r))
    }
    // Zero (before the gate) or a fragmented split → collapse to one live row from the native
    // logger's own totals (correct across the outage) and hide the fragments (see Drives.svelte).
    const rest = base.filter((r) => !isLiveRow(r, live, nowS))
    const synth = synthLiveRow(live, nowS)
    const [lo, hi] = curRange()
    if ((lo && synth.date < lo) || (hi && synth.date > hi)) return rest
    return [synth, ...rest]
  })

  // ledger rows after the client-side state filter + the remembered sort
  let rows = $derived.by(() => {
    let all = baseRows
    if (filter === 'unclassified') all = all.filter((r) => !r.tag_id && !r.excluded)
    else if (filter === 'excluded') all = all.filter((r) => r.excluded)
    else if (filter !== '') all = all.filter((r) => r.tag_id === filter)
    if (vehFilter != null) all = all.filter((r) => r.vehicle_id === vehFilter)
    all = filterRows(all, searchQ, $tags)
    const a = [...all]
    const ts = (r) => new Date(r.start_local).getTime() || 0
    // `start_local` is minute-resolution to the second, so two drives can tie on it, as can
    // two on `miles`. A stable sort then falls back to arrival order — which is not a
    // property of the data. Break every tie on `start_ts`, then `id`, so a row's slot is a
    // function of the row alone and a reload can never re-order the ledger.
    const tie = (x, y) => (y.start_ts || 0) - (x.start_ts || 0) || String(x.id).localeCompare(String(y.id))
    if (sortMode === 'date_asc') a.sort((x, y) => ts(x) - ts(y) || -tie(x, y))
    else if (sortMode === 'dist_desc') a.sort((x, y) => (y.miles || 0) - (x.miles || 0) || tie(x, y))
    else if (sortMode === 'dist_asc') a.sort((x, y) => (x.miles || 0) - (y.miles || 0) || tie(x, y))
    else if (sortMode === 'untagged') {
      const rank = (r) => (!r.tag_id && !r.excluded ? 0 : 1)
      a.sort((x, y) => rank(x) - rank(y) || ts(y) - ts(x) || tie(x, y)) // needs-a-tag first, then newest
    } else a.sort((x, y) => ts(y) - ts(x) || tie(x, y)) // date_desc
    // A live drive is "now" — pin it to the top regardless of the chosen sort.
    const li = a.findIndex((r) => r.id === IN_PROGRESS_ID)
    if (li > 0) a.unshift(a.splice(li, 1)[0])
    return a
  })
  let unclassified = $derived(report?.unclassified || { trips: 0, miles: 0, suggested: 0 })

  // Group the ledger by date for the two date sorts. Recent drives keep their own day header;
  // older ones fold into Last week / Earlier this month / Last month / a month-year, so a
  // year-long ledger reads as a handful of sections rather than hundreds of day rows
  // (periodBucket). The other sorts (Longest, Needs-a-tag) render one flat section so the
  // order the user asked for isn't chopped up by date dividers. Same-key buckets merge, so a
  // pinned live "Today" row can't create a second Today header.
  let grouped = $derived(sortMode === 'date_desc' || sortMode === 'date_asc')
  const GROUP_HEADERS = { dist_desc: 'Longest first', dist_asc: 'Shortest first', untagged: 'Needs a tag first' }
  let groups = $derived.by(() => {
    if (!grouped) {
      let miles = 0, amount = 0
      for (const r of rows) { miles += r.miles || 0; if (r.tag_id) amount += r.amount || 0 }
      return [{ key: 'all', label: GROUP_HEADERS[sortMode] || 'All trips', items: rows, miles, amount }]
    }
    const map = new Map()
    for (const r of rows) {
      const b = periodBucket(r.start_local)
      let g = map.get(b.key)
      if (!g) { g = { key: b.key, label: b.label, items: [], miles: 0, amount: 0 }; map.set(b.key, g) }
      g.items.push(r)
      g.miles += r.miles || 0
      if (r.tag_id) g.amount += r.amount || 0
    }
    return [...map.values()]
  })

  // ---- selection + bulk actions: the shared machinery (identical to Drives) ----
  let tagOpen = $state(null) // ledger row whose tag pop-up is open
  let tagAnchor = $state(null) // …and the button it opened from, so the pop-up points at it
  function openTag(row, e) {
    tagAnchor = e.currentTarget
    tagOpen = row
  }
  let rowIds = $derived(rows.map((r) => r.id).filter((id) => id !== IN_PROGRESS_ID))
  const pick = createSelection(() => rowIds)
  const ba = createBulkActions(pick, { rows: () => rows, reload: load })

  $effect(() => {
    filter
    pick.prune() // a filter change can hide selected rows — drop them from the set
  })
  // The drive data changed under us — a sync tick landed a drive or a delta, a tag's RATE was
  // edited (every dollar figure below is derived from it), an undo fired, the logger finished the
  // drive that was in progress. Re-derive from the replica; do NOT re-sync (load: that would loop
  // the tick).
  let rev0 = true
  $effect(() => {
    $drivesRev
    if (rev0) { rev0 = false; return }
    load({ fetch: false })
  })

  // per-row inline edits route through the same actions, but quietly (reload, no toast)
  function classify(row, tagId) {
    if (tagId === row.tag_id) tagId = null // click active to clear
    tagDrives([row.id], tagId, { note: row.note || '', startTss: [row.start_ts], silent: true, done: load })
  }
  function excludeRow(row, ex) {
    excludeDrives([row.id], ex, { startTss: [row.start_ts], silent: true, done: load })
  }

  // ---- route defaults ----
  // The per-row chip stays: it is contextual, attached to the drive it acts on. The old bulk
  // "Apply N usual" button moved to the notification centre (notify.js `applyUsualTags`) —
  // a decision the app is asking of you belongs in the one place those now live.
  function applyRowSuggestion(row) {
    if (!row.suggested_tag_id) return
    tagDrives([row.id], row.suggested_tag_id, { startTss: [row.start_ts], silent: true, done: load })
  }

  // ---- the two headline features open as pop-ups (big centered boxes over the dimmed page,
  // so Mileage reads as a mini-app). Tags = the tabbed Tags/Auto-rules editor; Export = the
  // robust CSV/PDF builder. All their logic lives in their own components. ----
  let tagsOpen = $state(false)
  let exportOpen = $state(false)
  // The receipt is about MONEY, so it lists exactly the tags that earn some: a deductible tag
  // that actually claims an amount. Non-deductible tags (Personal) and $0-rate tags used to be
  // listed here too — they say nothing about the claim, and a Personal line on a claim receipt is
  // just a row you have to read past. Their miles are still in the stats below, and the ledger
  // rows below that still carry their tags.
  let payItems = $derived((report?.totals || []).filter((b) => b.deductible && b.amount > 0))
  // ONE paying tag means the line item already IS the claim — a "Total" under it would restate it.
  // Two or more, and the total is doing real work (it's the sum you'd otherwise do in your head).
  // None, and it's the only thing left to say.
  let showTotal = $derived(payItems.length !== 1)
  function toggleFilter(id) { filter = filter === id ? '' : id }

  // Add a drive the tracker missed (manual.js) — the ledger is where a missing trip is noticed.
  let adding = $state(false)
</script>

<div class="ctxbar">
  <h1>Mileage</h1>
</div>

{#if loading && !report}
  <Card>Loading…</Card>
{:else if report}
  <!-- On a desktop browser the receipt + filters sit in a sticky rail and the ledger takes the
       main column; on a phone .webgrid/.web-rail/.web-main are `display: contents` and this lays
       out exactly as it did (styles/base.css → THE WEB PAGE). -->
  <div class="webgrid">
  <div class="web-rail">

  <!-- Claim receipt — the "get paid" hero. One line item per PAYING tag (each taps to filter the
       ledger), then the stats as an instrument row like the one on Drives, then the receipt's own
       two actions. The total only shows up when it's summing more than one line. -->
  <div class="receipt">
    <div class="rc-eyebrow">Claim · {rangeLabel}</div>
    {#if payItems.length}
      <!-- `solo`: one paying tag → there is no total row, so this single line IS the claim hero
           and its amount carries the hero size instead of the subordinate line-item size. -->
      <div class="rc-items" class:solo={!showTotal}>
        {#each payItems as b (b.tag_id)}
          <button class="rc-item" class:on={filter === b.tag_id} style="--pc:{b.color}"
                  title="Filter to {b.label}" onclick={() => toggleFilter(b.tag_id)}>
            <span class="rc-dot"></span>
            <span class="rc-name">{b.label}</span>
            <span class="rc-leader"></span>
            <span class="rc-amt num">{usd(b.amount)}</span>
          </button>
        {/each}
      </div>
    {/if}
    {#if showTotal}
      <div class="rc-total" class:dim={filter !== '' && filter !== 'unclassified'}>
        <span class="rc-total-lbl">{payItems.length ? 'Total claim' : 'Claim'}</span>
        <span class="rc-total-amt num">{usd(report.grand.deductible_amount)}</span>
      </div>
    {/if}

    <!-- the stats, as the same instrument cells Drives uses (label over value, hairline between)
         instead of the run-on "12.3 mi · 45 tagged · 3 untagged" line they were. Untagged is still
         the one that's a button, because it's the only one that's a to-do. -->
    <div class="rc-stats cgrid">
      <div class="cg">
        <span class="k">{distUnit()}</span>
        <span class="v num">{distMi1(report.grand.deductible_miles)}</span>
      </div>
      <div class="cg">
        <span class="k">Tagged</span>
        <span class="v num">{num(report.grand.trips)}</span>
      </div>
      <button type="button" class="cg untag" class:on={filter === 'unclassified'}
              class:warn={unclassified.trips > 0} title="Show untagged drives"
              onclick={() => toggleFilter('unclassified')}>
        <span class="k">Untagged</span>
        <span class="v num">{num(unclassified.trips)}</span>
      </button>
    </div>

    <!-- the two headline features belong TO the claim, so they're the receipt's own action strip
         rather than page chrome floating above it: tag the drives that build the total, then
         export it. Neither outranks the other, so neither is inked louder than the other. -->
    <div class="rc-acts">
      <button class="headbtn" title="Tags & auto-tagging" onclick={() => (tagsOpen = true)}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>
        </svg>Tags
      </button>
      <button class="headbtn" title="Export the mileage log" onclick={() => (exportOpen = true)}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
        </svg>Export
      </button>
    </div>
  </div>

  <!-- toolbar: the utility filters on the left (Display range·order, vehicle, Select, Search),
       then the two headline features — Tagging + Export — as accented primary actions right. -->
  {#snippet vehIcon()}
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M5 13l1.4-4.1A2 2 0 0 1 8.3 7.5h7.4a2 2 0 0 1 1.9 1.4L19 13v4.5a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1V17H8v.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z"/>
      <line x1="5" y1="13" x2="19" y2="13"/><circle cx="7.5" cy="15" r=".6"/><circle cx="16.5" cy="15" r=".6"/>
    </svg>
  {/snippet}
  <div class="listtools">
    <div class="tools-util">
      <DisplayOptions range={range} rangeOptions={RANGES} onrange={setRange} rangeLabel="Show"
                      sort={sortMode} sortOptions={SORTS} onsort={setSort} align="left" />
      {#if $vehicles.length > 1}
        <Dropdown value={vehFilter ?? ''} ariaLabel="Vehicle" align="left" icon={vehIcon}
                  options={[{ value: '', label: 'All vehicles' }, ...$vehicles.map((v) => ({ value: v.id, label: v.name || 'Vehicle' }))]}
                  onchange={(v) => (vehFilter = v || null)} />
      {/if}
      {#if rows.length}
        <button class="seltoggle" class:on={pick.active} aria-pressed={pick.active}
                title="Select drives" aria-label="Select drives"
                onclick={() => (pick.active ? pick.clear() : pick.enter())}>
          <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="9 11 12 14 20 6"/><path d="M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/>
          </svg>
        </button>
      {/if}
      {#if !searchOpen}
        <span class="filterlbl">{filterLabel}</span>
      {/if}
      <SearchField bind:value={search} bind:expanded={searchOpen}
                   placeholder="Search trips" ariaLabel="Search trips" />
      <!-- A drive the tracker missed is most often remembered while looking at THIS page (the
           ledger with a gap in it), so Add lives here too — same control, same place: at the far
           end of the tool row, past search. -->
      <button class="seltoggle addbtn" title="Add a drive" aria-label="Add a drive"
              onclick={() => (adding = true)}>
        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14"/>
        </svg>
      </button>
    </div>
  </div>

  <!-- custom From/To — shown inline when the range is All/custom -->
  {#if range === 'all'}
    <div class="custom">
      <label>From <input type="date" bind:value={from} onchange={load} /></label>
      <label>To <input type="date" bind:value={to} onchange={load} /></label>
      <span class="mut">Blank = all-time.</span>
    </div>
  {/if}

  </div><!-- /web-rail -->
  <div class="web-main">

  <!-- Trips (was the "Ledger") -->
  <div class="trips-head">
    <h2 class="section-title">Trips <span class="lcount mut num">{rows.length}</span></h2>
    {#if filter !== ''}
      <button class="clearf" onclick={() => (filter = '')}>✕ clear filter</button>
    {/if}
  </div>

  {#if !rows.length}
    <Card><EmptyState icon="🧾" title="No drives here">{searchQ.trim() ? `No trips match “${searchQ.trim()}”.` : filter !== '' ? 'Nothing matches this filter.' : 'Drives in this period will appear here to classify.'}</EmptyState></Card>
  {:else}
    <div class="ledger-log" class:selecting={pick.active}>
      {#each groups as g (g.key)}
      <section class="mgroup">
        <div class="day-head">
          <span class="dday">{g.label}</span>
          <span class="sum">{g.items.length} {g.items.length === 1 ? 'drive' : 'drives'} · {distMi1(g.miles)} {distUnit()}{#if g.amount > 0} · {usd(g.amount)}{/if}</span>
        </div>
        <div class="ledger list">
      {#each g.items as row (row.id)}
        {#if row.id === IN_PROGRESS_ID}
          <div class="lrow inprog" title="Drive in progress">
            <div class="ldrive">
              <span class="lroute"><span class="ep">{row.start_label || '—'}</span><span class="ar">→</span><span class="pill-live"><span class="dot"></span>In progress</span></span>
              <span class="lmeta num"><span class="lwhen">{grouped ? timeLabel(row.start_local) : dayLabel(row.start_local)}</span><span class="lsep">·</span>{distMi1(row.miles)} {distUnit()}</span>
            </div>
          </div>
        {:else}
        <!-- whole row is one tap target: tap opens the drive, or toggles in select mode
             (a small inner button shouldn't be the only thing that responds). -->
        <div class="lrow" class:selmode={pick.active} class:untagged={!row.tag_id && !row.excluded} class:excluded={row.excluded} class:picked={pick.has(row.id)}
             use:selectableRow={{ pick, id: row.id, onopen: (id) => push('/drive/' + id + '?from=mileage&tab=trip') }}
             title="Open to tag &amp; detail this drive">
          {#if pick.active}
            <span class="selcheck" class:on={pick.has(row.id)} aria-hidden="true"></span>
          {/if}
          <!-- Endpoints are separate flex children so they shrink in proportion and a long origin
               can't truncate the destination away (same rule as the Drives row). The time is
               lifted OUT of the muted meta run into its own tier: when the drive happened is a
               fact you scan for, not a caption. -->
          <div class="ldrive">
            <span class="lroute"><span class="ep">{row.start_label || '—'}</span><span class="ar">→</span>{#if row._inProgress}<span class="pill-live"><span class="dot"></span>In progress</span>{:else}<span class="ep">{row.dest_label || '—'}</span>{/if}</span>
            <span class="lmeta num"><span class="lwhen">{grouped ? timeLabel(row.start_local) : dayLabel(row.start_local)}</span><span class="lsep">·</span>{distMi1(row.miles)} {distUnit()}{#if row.tag_id && row.amount} <span class="lsep">·</span> {usd(row.amount)}{/if}
              <!-- the track edits: this drive was cut, or joined. The miles you're about to claim
                   for it are miles you decided, not miles the segmenter decided — worth knowing at
                   a glance in the ledger, where every row is a line on a tax form. -->
              {#if editsFor(row)?.split}<span class="lmk" title="Split from a longer drive"><Icon name="split" size={13} /></span>{/if}
              {#if editsFor(row)?.layover_min > 0}<span class="lmk" title="Merged — {hm(editsFor(row).layover_min)} of stops absorbed"><Icon name="merge" size={13} /></span>{/if}
              {#if row.vehicle_id && $vehicles.length > 1} <VehicleChip id={row.vehicle_id} />{/if}</span>
          </div>
          <!-- one tag control per row; opens the tag pop-up AGAINST the button (so on a ledger of
               near-identical rows you can see which drive you're tagging). `data-noselect` makes
               the row's own action ignore presses from this cell, so a tag press never arms the
               long-press or opens the drive — tapping a tag tags, full stop. (Stopping
               propagation here would NOT work: Svelte delegates click/mousedown/touchstart
               to the root, so the row's listener has already run by then.) -->
          {#if !pick.active}
            <div class="ltag-cell" data-noselect>
              {#if row.excluded}
                <button class="ltag excl" onclick={(e) => openTag(row, e)}>
                  <Icon name="exclude" size={13} /> Excluded
                </button>
              {:else if row.tag_id}
                <button class="ltag on" class:auto={String(row.source || '').startsWith('rule:')}
                        style="--pc:{tagById($tags, row.tag_id).color}"
                        title={String(row.source || '').startsWith('rule:') ? 'Auto-tagged by a rule — tap to change' : 'Tap to change'}
                        onclick={(e) => openTag(row, e)}>
                  <span class="dot"></span>{tagById($tags, row.tag_id).name}{#if String(row.source || '').startsWith('rule:')}<span class="autotag" aria-hidden="true">auto</span>{/if}
                </button>
              {:else if row.suggested_tag_id}
                <button class="ltag suggested" style="--pc:{tagById($tags, row.suggested_tag_id).color}"
                        title="Apply this route's usual tag" onclick={() => applyRowSuggestion(row)}>
                  ↩ {tagById($tags, row.suggested_tag_id).name}
                </button>
              {:else}
                <button class="ltag add" onclick={(e) => openTag(row, e)}>+ Tag</button>
              {/if}
            </div>
          {/if}
        </div>
        {/if}
      {/each}
        </div>
      </section>
      {/each}
    </div>
  {/if}

  </div><!-- /web-main -->
  </div><!-- /webgrid -->

  <!-- bottom contextual action bar + delete confirm (shared chrome with Drives) -->
  <SelectionHost {pick} actions={ba} total={rowIds.length} tags={$orderedTags} />

  {#if adding}
    <DriveFormModal onclose={() => (adding = false)} ondone={() => load()} />
  {/if}

  <!-- tagging: tag colours, note + exclude, opened against the row's own tag button -->
  {#if tagOpen}
    <TagPopover
      anchor={tagAnchor}
      row={tagOpen}
      tags={$tags}
      onclassify={(tagId) => { classify(tagOpen, tagId); tagOpen = null }}
      onexclude={(ex) => { excludeRow(tagOpen, ex); tagOpen = null }}
      onnote={(note) => saveDriveNote(tagOpen.id, tagOpen.tag_id, note, { startTss: [tagOpen.start_ts], done: load })}
      onclose={() => (tagOpen = null)}
    />
  {/if}

{/if}

<!-- Tags & Export pop-ups: big centered boxes over the dimmed page, each an extension of
     the Mileage page. All their logic lives in their own components. -->
{#if tagsOpen}
  <TagsModal onclose={() => (tagsOpen = false)} />
{/if}
{#if exportOpen}
  <!-- The export opens on whatever the ledger is currently showing — period, card filter,
       vehicle, search, selection — and is free to change any of it WITHOUT writing it back. -->
  <ExportModal report={report} tags={$orderedTags} vehicles={$vehicles}
               rangeKey={range} from={from} to={to}
               filter={filter} vehFilter={vehFilter} search={searchQ} pick={pick}
               onclose={() => (exportOpen = false)} />
{/if}

<style>
  .custom {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    margin-bottom: var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    font-size: var(--fs-13);
    color: var(--text-dim);
    flex-wrap: wrap;
  }
  .custom input {
    border-radius: var(--r-sm);
  }
  .custom label {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .custom input {
    background: var(--surface-1);
    border: 1px solid var(--border);
    color: var(--text);
    padding: 4px 8px;
    font: inherit;
  }

  /* the two headline features (Tags & Export), as the receipt's own action strip */
  .headbtn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 34px;
    padding: 0 13px;
    border: 1px solid var(--border-strong);
    background: var(--surface-2);
    color: var(--text);
    border-radius: var(--r-pill);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    white-space: nowrap;
  }
  .headbtn svg { color: var(--text-mut); }
  .headbtn:hover { border-color: var(--accent); color: var(--accent); }
  .headbtn:hover svg { color: var(--accent); }
  /* (No `.primary` variant. Export used to carry an accent wash that made it look like the
     receipt's recommended action, which is not a claim either button has: Tags is how the total
     gets built, Export is how it leaves. They're peers, so they're inked as peers.) */

  /* the active filter, stated in the row's dead space: centered between the filter controls and
     the search field, italic so it reads as a caption ON the controls rather than as another
     control. (Svelte styles are component-scoped, so this rule has to exist here as well as in
     Drives — one copy does not cover both.) */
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

  /* ---- the desktop rail (styles/base.css → THE WEB PAGE) ----
     The receipt already reads correctly in a narrow column (it IS a receipt: line items with
     leader dots, a total, an action strip), so it only has to stop stretching. The filter panel
     wraps at 340px, so the caption takes the line above the search field instead of being
     squeezed to an ellipsis beside it. */
  @media (min-width: 1024px) and (pointer: fine) {
    .filterlbl {
      flex: 1 0 auto;
    }
    .tools-util {
      flex: 1 0 auto;
    }
  }

  /* toolbar: the utility filters (Display range·order, vehicle, Select, Search) */
  .listtools {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-bottom: var(--sp-2);
  }
  .tools-util {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
    flex: 1 1 auto;
    min-width: 0;
  }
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
  /* the one CREATE among the filters — accented, but the same square as its neighbours */
  .addbtn {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 35%, var(--border));
  }
  .addbtn:hover {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  }

  /* Claim receipt — the "get paid" hero. Line items rule off into the total; each taps to
     filter the Trips list. A faint green wash marks it as the money surface. */
  .receipt {
    padding: 14px var(--sp-4) 12px;
    margin-bottom: var(--sp-3);
    border: 1px solid color-mix(in srgb, var(--good) 24%, var(--border));
    border-radius: var(--r-md);
    box-shadow: var(--sh-sm);
    background: linear-gradient(180deg, color-mix(in srgb, var(--good) 8%, var(--surface-1)), var(--surface-1));
  }
  .rc-eyebrow {
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-dim);
    margin-bottom: var(--sp-2);
  }
  /* bleed out to the receipt's edges (it pads 14px/--sp-4/12px) so the rule spans the full
     card and the strip sits flush on the bottom edge — the receipt's foot, not a row inside it */
  .rc-acts {
    display: flex;
    gap: var(--sp-2);
    margin: 12px calc(-1 * var(--sp-4)) -12px;
    padding: 10px var(--sp-4) 12px;
    border-top: 1px solid color-mix(in srgb, var(--good) 20%, var(--border));
  }
  .rc-acts .headbtn {
    flex: 1;
    justify-content: center;
  }
  .rc-items {
    display: flex;
    flex-direction: column;
  }
  .rc-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 6px;
    margin: 0 -6px;
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: var(--text);
    font: inherit;
    cursor: pointer;
    text-align: left;
  }
  .rc-item:hover { background: color-mix(in srgb, var(--accent) 7%, transparent); }
  .rc-item.on { background: color-mix(in srgb, var(--pc) 14%, transparent); }
  .rc-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--pc, var(--text-mut));
    flex: none;
  }
  .rc-name {
    font-size: var(--fs-14);
    font-weight: var(--fw-medium);
    color: var(--text-dim);
    white-space: nowrap;
  }
  .rc-item.on .rc-name { color: var(--text); }
  .rc-leader {
    flex: 1 1 auto;
    min-width: 12px;
    align-self: center;
    border-bottom: 1px dotted var(--border-strong);
  }
  /* A line item's money is the receipt's BREAKDOWN, not its headline — the total below carries the
     headline. So it sits a clear step under the hero: smaller and semibold, still green so it reads
     as money. The one exception is `.solo` (a single paying tag, no total row): then this line IS
     the claim, so it takes the hero size the total would have. */
  .rc-amt {
    font-size: var(--fs-18);
    font-weight: var(--fw-semibold);
    letter-spacing: -0.01em;
    color: var(--good);
    font-variant-numeric: tabular-nums;
  }
  .rc-items.solo .rc-amt {
    font-size: var(--fs-34);
    font-weight: var(--fw-bold);
    letter-spacing: -0.02em;
  }
  /* The total. NO rule above it — the 2px receipt line drawn across the whole card was the
     loudest mark on the page and it was decorating an addition you can do at a glance. Weight and
     a little air separate it instead. */
  .rc-total {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-3);
    margin-top: 6px;
    padding: 0 6px;
  }
  .rc-total.dim { opacity: 0.5; }
  .rc-total-lbl {
    font-size: var(--fs-12);
    font-weight: var(--fw-bold);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-dim);
  }
  /* THE HEADLINE. This is the number the whole page exists to produce ("get paid"), so it's the
     hero readout — the same weight as the Drives Distance hero (fs-34) — with everything else on
     the receipt sitting a visible step below it. That contrast is what makes the block read as a
     header instead of a stack of same-weight rows. */
  .rc-total-amt {
    font-size: var(--fs-34);
    font-weight: var(--fw-bold);
    letter-spacing: -0.02em;
    line-height: 1;
    color: var(--good);
    font-variant-numeric: tabular-nums;
  }

  /* the stats row — Drives' instrument cells (.cgrid/.cg live in base.css): label over value,
     a hairline BETWEEN the cells rather than a long line across the card. Deliberately kept as
     quiet SUPPORT under the hero total: shorter cells and a smaller value (fs-14, not the base
     fs-16), so three tiny counts don't read at the same weight as the money above them. */
  .rc-stats {
    grid-template-columns: repeat(3, 1fr);
    margin-top: var(--sp-2);
  }
  .rc-stats .cg {
    gap: 1px;
    padding-top: var(--sp-1);
    padding-bottom: var(--sp-1);
  }
  .rc-stats .cg .v {
    font-size: var(--fs-14);
  }
  .rc-stats .cg:first-child {
    padding-left: 0;
  }
  /* Untagged is a control (it filters the ledger), so it's a <button> — reset it back to a cell */
  .rc-stats button.cg {
    font: inherit;
    background: none;
    cursor: pointer;
    border-radius: var(--r-sm);
  }
  .rc-stats button.cg:hover {
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  .rc-stats .untag.warn .v {
    color: var(--warn);
  }
  .rc-stats .untag.on {
    background: var(--accent-soft);
  }
  .rc-stats .untag.on .k,
  .rc-stats .untag.on .v {
    color: var(--accent);
  }

  .trips-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin: var(--sp-3) 0 var(--sp-2);
  }

  /* date-grouped ledger: each bucket is its own card with the date label sitting OUTSIDE it
     on the page background — the same grouped-list language as the Drives day cards. */
  .ledger-log {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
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
  .section-title {
    font-size: var(--fs-18);
    font-weight: var(--fw-bold);
    color: var(--text);
  }
  .clearf {
    background: none;
    border: 0;
    color: var(--accent);
    cursor: pointer;
    font: inherit;
    font-size: var(--fs-13);
    padding: 0;
  }

  .lcount {
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    margin-left: 4px;
  }

  .lrow {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--sp-3);
    padding: 9px var(--sp-4);
    border-bottom: 1px solid var(--border);
  }
  .lrow.selmode {
    grid-template-columns: 22px minmax(0, 1fr);
  }
  .lrow:last-child {
    border-bottom: 0;
  }
  .lrow.untagged {
    background: color-mix(in srgb, var(--warn) 6%, transparent);
  }
  .lrow.excluded {
    opacity: 0.55;
  }
  .lrow.picked {
    background: var(--accent-soft);
  }
  .ldrive {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    text-align: left;
    background: none;
    border: 0;
    cursor: pointer;
    padding: 0;
  }
  /* the route is the row's headline; endpoints shrink in proportion (see .ep) so a long origin
     ellipsizes itself instead of pushing the destination off the edge. */
  .lroute {
    display: flex;
    align-items: baseline;
    min-width: 0;
    font-family: var(--font-place);
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    color: var(--text);
    white-space: nowrap;
  }
  .lroute .ep {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* hover only where a pointer exists — on touch it latches during a scroll-drag and sticks */
  @media (hover: hover) {
    .ldrive:hover .lroute {
      color: var(--accent-strong);
    }
  }
  .lroute .ar {
    flex: none;
    color: var(--text-mut);
    margin: 0 6px;
  }
  .lrow.inprog {
    cursor: default;
  }
  /* Live drive: an "In progress" pill until the drive finalizes into an ordinary ledger row. */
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
  /* The meta run used to be one 11px muted string with the TIME buried inside it — the least
     readable text on the page carrying one of its most-scanned facts. The time is now its own
     span in the secondary tier; the rest stays meta, but at 12px on the repaired --text-mut. */
  .lmeta {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: var(--fs-12);
    color: var(--text-mut);
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .lmeta .lwhen {
    color: var(--text-dim);
    font-weight: var(--fw-medium);
    font-variant-numeric: tabular-nums;
  }
  .lmeta .lsep {
    color: var(--text-mut);
  }
  /* the track-edit marks (split / merged) — same family and same meaning as the Drives list's,
     riding the meta line rather than claiming a column the ledger doesn't have */
  .lmeta .lmk {
    display: inline-flex;
    color: var(--text-mut);
  }
  /* the tag control fills its cell so the whole right edge of the row is one big,
     unmissable tap target (a small button here got mis-tapped onto the row, opening
     the drive instead of the tags) */
  .ltag-cell {
    display: flex;
    align-self: stretch;
    align-items: stretch;
    margin: -9px calc(var(--sp-4) * -1) -9px 0;
    padding: 5px var(--sp-4) 5px var(--sp-2);
  }
  /* one per-row tag control — opens the tagging pop-up */
  .ltag {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 40px;
    max-width: 46vw;
    padding: 6px 13px;
    border: 1px solid transparent;
    background: var(--surface-3);
    color: var(--text-dim);
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ltag:hover {
    border-color: var(--border-strong);
    color: var(--text);
  }
  .ltag .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--pc, currentColor);
    flex: none;
  }
  .ltag.on {
    color: var(--text);
    border-color: color-mix(in srgb, var(--pc) 50%, var(--border));
    background: color-mix(in srgb, var(--pc) 16%, transparent);
  }
  /* auto-tagged (by a rule): a small muted "auto" pill trailing the tag name. */
  .ltag.on .autotag {
    margin-left: 5px;
    padding: 1px 5px;
    border-radius: var(--r-pill);
    background: color-mix(in srgb, var(--pc) 22%, transparent);
    color: var(--text-mut);
    font-size: var(--fs-10, 10px);
    font-weight: var(--fw-semibold);
    letter-spacing: 0.02em;
  }
  .ltag.suggested {
    border-style: dashed;
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--accent);
  }
  .ltag.add {
    color: var(--text-mut);
  }
  .ltag.excl {
    color: var(--text-mut);
    font-style: italic;
  }

</style>
