<script>
  import { onMount } from 'svelte'
  import * as idb from '../lib/idb.js'
  import { derivePlaces } from '../lib/placesDerive.js'
  import { toast, tags, drivesRev } from '../lib/stores.js'
  import { tagById } from '../lib/purpose.js'
  import { theme, cssVar as cv } from '../lib/theme.js'
  import { num } from '../lib/format.js'
  import { getPref, setPref } from '../lib/prefs.js'
  import { pushOverlay } from '../lib/backstack.js'
  import { savePlaceLabel } from '../lib/placeLabel.js'
  import { fetchNearby } from '../lib/nearby.js'
  import Button from '../components/Button.svelte'
  import Chip from '../components/Chip.svelte'
  import EmptyState from '../components/EmptyState.svelte'
  import Card from '../components/Card.svelte'
  import MapView from '../components/MapView.svelte'
  import DisplayOptions from '../components/DisplayOptions.svelte'
  import SearchField from '../components/SearchField.svelte'
  import TagsModal from '../components/TagsModal.svelte'
  import Popover from '../components/Popover.svelte'

  let places = $state(null)
  let edits = $state({})
  let openId = $state(null) // accordion: the one row whose editor is expanded
  let mapModal = $state(null) // the place shown in the big-map lightbox, or null

  // Filter (All / Named / Unnamed) + sort, in the shared DisplayOptions menu the other tabs
  // use; plus a name/address search. All persisted, like the Drives/Mileage filter row.
  const FILTERS = [{ value: 'all', label: 'All' }, { value: 'named', label: 'Named' }, { value: 'unnamed', label: 'Unnamed' }]
  const SORTS = [{ value: 'visits', label: 'Most visited' }, { value: 'recent', label: 'Recent' }, { value: 'name', label: 'Name' }]
  let filterMode = $state(getPref('dt_places_filter', 'all'))
  let sortMode = $state(getPref('dt_places_sort', 'visits'))
  let search = $state('')
  let searchOpen = $state(false)
  function setFilter(v) { filterMode = v; setPref('dt_places_filter', v) }
  function setSort(v) { sortMode = v; setPref('dt_places_sort', v) }

  // `unnamed` comes from the derivation (no user/geocoded label — still a stub).
  const isUnnamed = (p) => p.unnamed
  const displayName = (p) => (p.unnamed ? 'Unnamed place' : p.label)
  // a one-line "where" under the name: address (or geocoded name) + category.
  function subline(p) {
    const bits = []
    if (p.address) bits.push(p.address)
    else if (p.name && p.name !== p.label) bits.push(p.name)
    if (p.category) bits.push(p.category)
    return bits.join(' · ')
  }
  // the auto-tag a rule already applies to this place (null if none).
  const placeTag = (p) => (p.rule ? tagById($tags, p.rule.tag_id) : null)

  let base = $derived(places || [])
  let sorted = $derived.by(() => {
    const arr = [...base]
    if (sortMode === 'recent') arr.sort((a, b) => (b.lastVisit || 0) - (a.lastVisit || 0) || (b.visits || 0) - (a.visits || 0))
    else if (sortMode === 'name') arr.sort((a, b) => (a.unnamed === b.unnamed ? displayName(a).localeCompare(displayName(b)) : a.unnamed ? 1 : -1))
    else arr.sort((a, b) => (b.visits || 0) - (a.visits || 0))
    return arr
  })
  let shown = $derived.by(() => {
    let arr = sorted
    if (filterMode === 'named') arr = arr.filter((p) => !p.unnamed)
    else if (filterMode === 'unnamed') arr = arr.filter((p) => p.unnamed)
    const q = search.trim().toLowerCase()
    if (q) arr = arr.filter((p) => [displayName(p), p.address, p.name, p.category].filter(Boolean).join(' ').toLowerCase().includes(q))
    return arr
  })
  let unnamedCount = $derived(base.filter((p) => p.unnamed).length)
  let totalVisits = $derived(base.reduce((s, p) => s + (p.visits || 0), 0))
  let maxVisits = $derived(Math.max(1, ...shown.map((p) => p.visits || 0)))
  let filterLabel = $derived([FILTERS.find((f) => f.value === filterMode)?.label, SORTS.find((s) => s.value === sortMode)?.label].filter(Boolean).join(' · '))

  // The whole list is derived on-device from the replica — the phone's own drives, snapped to
  // the places you've named and clustered into new ones where you haven't. No server needed;
  // the visit counts are real (they used to come off a retired table and read 0 on the phone).
  function apply(list) {
    places = list
    const e = {}
    for (const p of list) e[p.id] = { label: p.user_label || '', address: p.address || '' }
    edits = e
  }
  async function load() {
    const [drives, pls, pm, gc, rules] = await Promise.all([
      idb.getAll('detail_trips'), idb.getAll('places'), idb.getAll('place_meta'),
      idb.getAll('geo_cache'), idb.getAll('tag_rules'),
    ])
    apply(derivePlaces({ drives, places: pls, placeMeta: pm, geoCache: gc, rules }))
  }
  onMount(load)
  // A rename, a new rule (auto-tag), or a synced edit bumps drivesRev — repaint in place.
  let rev0 = true
  $effect(() => {
    $drivesRev
    if (rev0) { rev0 = false; return }
    load()
  })

  // (No server "refresh names" button any more — the phone's own geocode worker
  // (geonames.nameNewEndpoints, run off every sync tick) walks unnamed places itself.)

  function toggle(p) {
    openId = openId === p.id ? null : p.id
    if (openId === p.id) ensureNearby(p)
  }

  // Nearby POIs the PHONE looks up itself (Overpass, keyless) when you open a place to name it —
  // so the "pick a nearby address" list works with no server. Fetched once per place, merged
  // with any server-side (TomTom) candidates the place already carries.
  let nearbyById = $state({})
  let nearbyLoading = $state(new Set())
  async function ensureNearby(p) {
    if (nearbyById[p.id] || nearbyLoading.has(p.id)) return
    nearbyLoading = new Set(nearbyLoading).add(p.id)
    const cs = await fetchNearby(p.lat, p.lon)
    nearbyById = { ...nearbyById, [p.id]: cs }
    const s = new Set(nearbyLoading); s.delete(p.id); nearbyLoading = s
  }
  // Server candidates + the phone's own Overpass hits, de-duped by name, nearest first.
  function allCands(p) {
    const byName = new Map()
    for (const c of [...(p.candidates || []), ...(nearbyById[p.id] || [])]) {
      if (!c.name) continue
      const k = c.name.toLowerCase()
      const prev = byName.get(k)
      if (!prev || (c.dist_m ?? 1e9) < (prev.dist_m ?? 1e9)) byName.set(k, c)
    }
    return [...byName.values()].sort((a, b) => (a.dist_m ?? 1e9) - (b.dist_m ?? 1e9))
  }

  // "Tag this place" → the auto-tag rules, in the shared Tags pop-up (the same one Mileage
  // opens), on its Auto-tagging tab. A place with no rule opens the New-rule editor pre-filled
  // (a place condition + a suggested name); one that already has a rule opens the rules list so
  // you can edit it. Closing the pop-up returns here — it's an overlay over Places, not a route.
  let tagsOpen = $state(false)
  let ruleForModal = $state(null)
  function tagPlace(p, e) {
    e?.stopPropagation()
    ruleForModal = p.rule ? null : {
      name: p.label ? `Trips to/from ${p.label}` : 'Trips to/from this place',
      conditions: { place: { lat: p.lat, lon: p.lon, role: 'either', label: p.label ?? null, place_id: p.place_id } },
    }
    tagsOpen = true
  }
  function closeTags() {
    tagsOpen = false
    ruleForModal = null
    load() // the new rule's tag chip should appear on the row
  }

  // the thumbnail opens a big interactive map of the place (separate from the
  // row's edit-expand, so a click on the map zooms instead of editing)
  function openMap(p) {
    mapModal = p
  }
  function closeMap() {
    mapModal = null
  }
  // the lightbox is a dismissable layer: Escape (via App) + hardware BACK close it
  $effect(() => {
    if (mapModal) return pushOverlay(closeMap)
  })

  async function save(p) {
    // p.place_id names the exact rename target (null for a derived cluster, which
    // rightly falls back to the mint-a-place path) — without it, re-editing a label
    // hit the neighbour guard and silently minted a duplicate instead of saving.
    const r = await savePlaceLabel(p.lat, p.lon, edits[p.id], p.place_id)
    if (r.ok) {
      toast(`Saved${r.offline ? ' (offline — will sync)' : ''}`, 'good')
      openId = null
      load()
    } else toast('Save failed (' + r.status + ')', 'bad')
  }
  // The "pick a nearby address" options for a place: a placeholder, the place's own address,
  // The "pick a nearby place" pop-up: tap the trigger → a clean list of candidate rows; tapping
  // one fills the name (when the label's still empty) + address, and closes. It opens against the
  // trigger, which sits inside the row's expanded editor — the fields it is about to fill are
  // right there, so the answer must not land at the far end of the screen.
  let candOpen = $state(null) // the place whose nearby list is open
  let candEl = $state(null) // the trigger it opens against
  function openCands(p, e) {
    e?.stopPropagation()
    candEl = e?.currentTarget || null
    ensureNearby(p)
    candOpen = p
  }
  function pickCand(c) {
    const p = candOpen
    const e = edits[p.id]
    if (c.name && !e.label.trim()) e.label = c.name
    if (c.address) e.address = c.address
    edits = { ...edits }
    candOpen = null
  }

  function drawPlace(p, radius = 6) {
    return (group, L, map) => {
      map.setView([p.lat, p.lon], 15)
      L.circleMarker([p.lat, p.lon], { radius, color: '#fff', weight: 2, fillColor: cv('--bad'), fillOpacity: 1 }).addTo(group)
      return null
    }
  }

  // lazy-mount thumbnails as they scroll into view (one Leaflet instance per row)
  let shownThumbs = $state(new Set())
  function inView(node, id) {
    const obs = new IntersectionObserver(
      (es) => es.forEach((e) => { if (e.isIntersecting) { shownThumbs = new Set(shownThumbs).add(id); obs.disconnect() } }),
      { rootMargin: '300px' },
    )
    obs.observe(node)
    return { destroy: () => obs.disconnect() }
  }
</script>

<!-- compact title row (matches Drives/Mileage): collapses on mobile, where the app bar
     already names the tab; the controls live in the listtools row below. -->
<div class="ctxbar">
  <h1>Places</h1>
</div>

{#if places && !places.length}
  <Card><EmptyState icon="✦" title="No places yet">Your places build themselves as you drive —
    every trip's start and destination becomes one here that you can name and auto-tag. Take a
    drive (or two) and they'll show up.</EmptyState></Card>
{:else if places}
  <!-- stat cluster — the same instrument (accent-glow card, cell grid) as Drives/Mileage -->
  <div class="cluster tcluster">
    <div class="cgrid">
      <div class="cg"><span class="k">Places</span><span class="v num">{num(base.length)}</span></div>
      <div class="cg"><span class="k">Visits</span><span class="v num">{num(totalVisits)}</span></div>
      <div class="cg"><span class="k">Unnamed</span><span class="v num">{num(unnamedCount)}</span></div>
    </div>
  </div>

  <!-- one control row — the shared Display menu (filter · sort) + search, like Drives/Mileage -->
  <div class="listtools">
    <DisplayOptions range={filterMode} rangeOptions={FILTERS} onrange={setFilter} rangeLabel="Show"
                    sort={sortMode} sortOptions={SORTS} onsort={setSort} align="left" />
    {#if !searchOpen}
      <span class="filterlbl">{filterLabel}</span>
    {/if}
    <SearchField bind:value={search} bind:expanded={searchOpen}
                 placeholder="Search places" ariaLabel="Search places" />
  </div>

  <div class="log">
    <div class="log-head">
      <span></span><span>Place</span>
      <div class="metrics"><span class="r">Visits</span></div>
      <span></span>
    </div>
    {#if !shown.length}
      <div class="empty mut">
        {#if search.trim()}No place matches “{search.trim()}”.
        {:else if filterMode === 'unnamed'}No unnamed places — everything's labeled. Nice.
        {:else if filterMode === 'named'}No named places yet — tap one below to give it a name.
        {:else}No places yet.{/if}
      </div>
    {/if}
    {#each shown as p, i (p.id)}
      {@const tg = placeTag(p)}
      <div class="item" class:open={openId === p.id}>
        <div
          class="drow"
          class:alt={i % 2 === 1}
          onclick={() => toggle(p)}
          onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(p) } }}
          role="button"
          tabindex="0"
          aria-expanded={openId === p.id}
        >
          <button
            class="thumb"
            use:inView={p.id}
            onclick={(e) => { e.stopPropagation(); openMap(p) }}
            onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation() }}
            title="Show larger map"
            aria-label="Show larger map of {displayName(p)}"
          >
            {#if shownThumbs.has(p.id)}
              <MapView height="60px" interactive={false} fit={false} data={{ p, th: $theme }} draw={drawPlace(p)} />
            {/if}
            <span class="zoomhint" aria-hidden="true">⤢</span>
          </button>
          <div class="pinfo">
            <div class="name-line">
              <span class="name" class:unnamed={isUnnamed(p)} title={displayName(p)}>{displayName(p)}</span>
              {#if isUnnamed(p)}<Chip tone="warn">needs a name</Chip>{/if}
              {#if p.user_label}<span class="src mut">labeled</span>{:else if p.geo_source}<span class="src mut">{p.geo_source}</span>{/if}
            </div>
            <div class="vbar" style="--w:{((p.visits || 0) / maxVisits) * 100}%" aria-hidden="true"></div>
            {#if subline(p)}<div class="sub mut">{subline(p)}</div>{/if}
            <div class="tagline">
              {#if tg}
                <button class="ptag on" style="--pc:{tg.color || '#8b98a8'}" onclick={(e) => tagPlace(p, e)}
                        title="Auto-tagged by a rule — tap to edit the rule">
                  <span class="dot" aria-hidden="true"></span>{tg.name}<span class="auto" aria-hidden="true">rule</span>
                </button>
              {:else}
                <button class="ptag add" onclick={(e) => tagPlace(p, e)}
                        title="Auto-tag trips that start or end here">＋ Tag</button>
              {/if}
              <span class="metaline mut">{num(p.visits)} visit{p.visits === 1 ? '' : 's'}</span>
            </div>
          </div>
          <div class="metrics">
            <span class="r visits num">{num(p.visits)}</span>
          </div>
          <div class="rowend"><span class="chev" class:up={openId === p.id} aria-hidden="true">›</span></div>
        </div>

        {#if openId === p.id}
          <!-- click anywhere in the editor without toggling the row shut -->
          <div class="editor" onclick={(e) => e.stopPropagation()} role="presentation">
            <div class="erow">
              <input class="dt-input name-in" placeholder="label this place…" bind:value={edits[p.id].label} />
              <Button size="sm" variant="primary" onclick={() => save(p)}>Save</Button>
            </div>
            <input class="dt-input" placeholder="street address…" bind:value={edits[p.id].address} />
            {#if allCands(p).length}
              <button class="candtrig" onclick={(e) => openCands(p, e)}>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>
                </svg>
                <span>Pick a nearby place</span>
                <span class="ct-n">{allCands(p).length}</span>
              </button>
            {:else if nearbyLoading.has(p.id)}
              <div class="mut candhint">Finding nearby places…</div>
            {/if}
            <div class="erow ejoin">
              {#if tg}
                <span class="mut ehint">Auto-tags as <strong>{tg.name}</strong></span>
                <Button size="sm" onclick={(e) => tagPlace(p, e)}>Edit rule</Button>
              {:else}
                <span class="mut ehint">Tag trips to/from here automatically</span>
                <Button size="sm" onclick={(e) => tagPlace(p, e)}>＋ Auto-tag</Button>
              {/if}
            </div>
            {#if (p.name && p.name !== p.label) || p.category}
              <div class="emeta mut">{[p.name && p.name !== p.label ? p.name : null, p.category].filter(Boolean).join(' · ')}</div>
            {/if}
          </div>
        {/if}
      </div>
    {/each}
  </div>
{:else}
  <!-- loading skeleton — same shape as the Drives/Commute lists -->
  <div class="log" aria-busy="true">
    <div class="log-head">
      <span></span><span>Place</span>
      <div class="metrics"><span class="r">Visits</span></div>
      <span></span>
    </div>
    {#each Array(6) as _, i}
      <div class="item">
        <div class="drow sk">
          <div class="thumb"><span class="shimmer block"></span></div>
          <div class="pinfo"><span class="shimmer" style="width:{45 + ((i * 13) % 35)}%"></span></div>
          <div class="metrics"><span class="r"><span class="shimmer w-num"></span></span></div>
          <div class="rowend"></div>
        </div>
      </div>
    {/each}
  </div>
{/if}

<!-- the shared Tags & auto-tagging pop-up, opened by a row's "＋ Tag" / tag chip -->
{#if tagsOpen}
  <TagsModal initialTab="rules" openRule={ruleForModal} onclose={closeTags} />
{/if}

<!-- "pick a nearby place" pop-up — the phone's own Overpass results as tappable rows -->
{#if candOpen}
  <Popover anchor={candEl} title="Nearby places" width={340} onclose={() => (candOpen = null)}>
    {#if allCands(candOpen).length}
      <div class="cand-list">
        {#each allCands(candOpen) as c (c.name + c.dist_m)}
          <button class="cand" onclick={() => pickCand(c)}>
            <span class="cand-body">
              <span class="cand-name">{c.name}</span>
              {#if c.address || c.category}<span class="cand-addr mut">{[c.category, c.address].filter(Boolean).join(' · ')}</span>{/if}
            </span>
            {#if c.dist_m != null}<span class="cand-dist mut">{c.dist_m}&thinsp;m</span>{/if}
          </button>
        {/each}
      </div>
    {/if}
    {#if nearbyLoading.has(candOpen.id)}<div class="mut candhint pophint">Finding nearby places…</div>{/if}
  </Popover>
{/if}

<!-- big-map lightbox — opened by clicking a row's thumbnail -->
{#if mapModal}
  <div class="map-modal" onclick={closeMap} role="presentation">
    <div class="map-panel" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Map of {displayName(mapModal)}">
      <div class="map-panel-head">
        <div class="mp-title">
          <span class="mp-name">{displayName(mapModal)}</span>
          {#if subline(mapModal)}<span class="mp-sub mut">{subline(mapModal)}</span>{/if}
        </div>
        <button class="mp-close" onclick={closeMap} aria-label="Close map">✕</button>
      </div>
      <MapView height="62vh" interactive={true} fit={false} data={{ p: mapModal, th: $theme }} draw={drawPlace(mapModal, 8)} />
    </div>
  </div>
{/if}

<style>
  /* stat cluster (.cluster/.cgrid/.cg live in base.css) — Places adds the same
     top-down accent shading Drives/Mileage carry, and its three even columns */
  .tcluster {
    background:
      linear-gradient(180deg, var(--accent-soft), transparent),
      var(--hero-grad);
  }
  .tcluster .cgrid {
    grid-template-columns: repeat(3, 1fr);
  }

  /* control row — the shared Display menu + search, like Drives/Mileage's listtools */
  .listtools {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-bottom: var(--sp-2);
  }
  /* the active filter, said out loud in the row's dead space; yields to search when it opens */
  .filterlbl {
    flex: 1;
    min-width: 0;
    text-align: center;
    font-size: var(--fs-12);
    color: var(--text-mut);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .seltoggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    flex: none;
    height: 32px;
    padding: 0 9px;
    border: 1px solid transparent;
    background: var(--surface-3);
    color: var(--text-dim);
    border-radius: var(--r-sm);
    font: inherit;
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    white-space: nowrap;
  }
  .seltoggle:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .seltoggle:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .empty {
    padding: var(--sp-5);
    font-size: var(--fs-13);
  }

  /* log table — same skeleton as the Drives/Commute lists */
  .log {
    background: var(--surface-1);
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    box-shadow: var(--sh-sm);
    --th: 54px;
  }
  .log-head,
  .drow {
    display: grid;
    grid-template-columns: 84px minmax(0, 1fr) auto 40px;
    align-items: center;
    gap: var(--sp-3);
    padding: 0 var(--sp-4);
  }
  .metrics {
    display: grid;
    grid-template-columns: 72px;
    gap: var(--sp-3);
    align-items: center;
    align-self: stretch;
    border-left: 1px solid var(--border);
    padding-left: var(--sp-4);
  }
  .metrics > .r {
    display: flex;
    align-items: center;
    justify-content: flex-end;
  }
  .log-head {
    height: 38px;
    font-size: var(--fs-12);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-dim);
    font-weight: var(--fw-semibold);
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
    position: sticky;
    top: var(--th);
    z-index: 4;
    border-radius: var(--r-sm) var(--r-sm) 0 0;
  }
  .item {
    border-bottom: 1px solid var(--border);
  }
  .item:last-child {
    border-bottom: 0;
  }
  .drow {
    min-height: 72px;
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease);
  }
  .drow.alt {
    background: color-mix(in srgb, var(--text) 3%, transparent);
  }
  .drow:hover {
    background: color-mix(in srgb, var(--accent) 9%, transparent);
  }
  .item.open .drow {
    background: var(--accent-soft);
  }

  /* the retained map thumbnail — small, lazy-mounted, click to enlarge */
  .thumb {
    position: relative;
    width: 84px;
    height: 60px;
    flex: none;
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-3);
    cursor: zoom-in;
  }
  /* the inner Leaflet map is display-only — let clicks fall through to the button */
  .thumb :global(.map) {
    pointer-events: none;
    border: 0;
    border-radius: 0;
  }
  /* a quiet expand glyph, surfaced on hover/focus, hinting the thumb enlarges */
  .zoomhint {
    position: absolute;
    right: 3px;
    bottom: 2px;
    z-index: 1;
    font-size: 12px;
    line-height: 1;
    padding: 2px 3px;
    color: #fff;
    background: color-mix(in srgb, #000 55%, transparent);
    border-radius: var(--r-sm);
    opacity: 0;
    transition: opacity var(--dur-fast) var(--ease);
  }
  .thumb:hover .zoomhint,
  .thumb:focus-visible .zoomhint {
    opacity: 1;
  }

  .pinfo {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 4px;
    min-width: 0;
  }
  .name-line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: var(--fw-semibold);
    font-size: var(--fs-14);
    color: var(--text);
    transition: color var(--dur-fast) var(--ease);
  }
  .drow:hover .name {
    color: var(--accent-strong);
  }
  .name.unnamed {
    color: var(--text-mut);
    font-weight: var(--fw-medium);
    font-style: italic;
  }
  .src {
    font-size: var(--fs-12);
    flex: none;
  }
  /* visits-relative bar — how often a place is a drive endpoint, at a glance */
  .vbar {
    height: 3px;
    width: 100%;
    max-width: 220px;
    background: color-mix(in srgb, var(--text) 8%, transparent);
  }
  .vbar::before {
    content: '';
    display: block;
    height: 100%;
    width: var(--w, 0);
    background: var(--accent);
    opacity: 0.5;
  }
  .sub {
    font-size: var(--fs-12);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* the auto-tag row: a rule's tag chip (or a "＋ Tag" prompt) + the mobile visits figure */
  .tagline {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .ptag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
    height: 24px;
    padding: 0 9px;
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    white-space: nowrap;
  }
  .ptag:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .ptag.on {
    color: var(--text);
    border-color: color-mix(in srgb, var(--pc) 55%, var(--border));
    background: color-mix(in srgb, var(--pc) 14%, transparent);
  }
  .ptag .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--pc, var(--text-mut));
    flex: none;
  }
  .ptag .auto {
    font-size: var(--fs-11);
    font-weight: var(--fw-medium);
    color: var(--text-mut);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .ptag.add {
    color: var(--accent);
    border-style: dashed;
    border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  }
  /* compact visits figure — mobile only (the metric column is hidden there) */
  .metaline {
    display: none;
    font-size: var(--fs-12);
    font-variant-numeric: tabular-nums;
  }
  .r {
    text-align: right;
  }
  .visits {
    font-weight: var(--fw-semibold);
    color: var(--text);
  }
  .rowend {
    display: flex;
    align-items: center;
    justify-content: flex-end;
  }
  .chev {
    color: var(--text-mut);
    font-size: 20px;
    line-height: 1;
    opacity: 0.55;
    transition: transform var(--dur-fast) var(--ease), opacity var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
  }
  .chev.up {
    transform: rotate(90deg);
    opacity: 1;
    color: var(--accent);
  }
  .drow:hover .chev {
    opacity: 1;
    color: var(--accent);
  }

  /* inline editor revealed under the open row */
  .editor {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4) var(--sp-4);
    padding-left: calc(84px + var(--sp-4) + var(--sp-3)); /* align under the name column */
    background: var(--surface-2);
    border-top: 1px solid var(--border);
  }
  .erow {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
  }
  .ejoin {
    justify-content: space-between;
    margin-top: 2px;
  }
  .ehint {
    font-size: var(--fs-12);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name-in {
    font-weight: var(--fw-semibold);
    font-size: var(--fs-15);
  }
  .emeta {
    font-size: var(--fs-12);
  }
  /* "pick a nearby place" — a themed trigger that opens the pop-up (the app's picker
     idiom), instead of a cramped dropdown of run-together strings. */
  .candtrig {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    height: 40px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
  }
  .candtrig:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .candtrig svg {
    flex: none;
    color: var(--accent);
  }
  .ct-n {
    margin-left: auto;
    min-width: 20px;
    padding: 1px 7px;
    border-radius: var(--r-pill);
    background: var(--surface-3);
    color: var(--text-dim);
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    text-align: center;
    font-variant-numeric: tabular-nums;
  }

  /* the pop-up's list of candidate rows: name over category·address, distance right-aligned */
  .cand-list {
    display: flex;
    flex-direction: column;
  }
  .cand {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    width: 100%;
    padding: 11px 2px;
    border: 0;
    border-bottom: 1px solid var(--border);
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .cand:last-child {
    border-bottom: 0;
  }
  .cand:hover,
  .cand:focus-visible {
    background: var(--accent-soft);
  }
  .cand-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  .cand-name {
    font-size: var(--fs-15);
    font-weight: var(--fw-semibold);
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cand-addr {
    font-size: var(--fs-12);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cand-dist {
    flex: none;
    font-size: var(--fs-12);
    font-variant-numeric: tabular-nums;
  }
  .candhint {
    font-size: var(--fs-12);
  }
  .pophint {
    padding: var(--sp-3) 2px 0;
  }

  /* loading skeleton — the shimmer base lives in styles/base.css */
  .sk .shimmer {
    height: 12px;
    width: 100%;
  }
  .sk .shimmer.block {
    height: 100%;
    border-radius: var(--r-sm);
  }
  .sk .w-num {
    width: 70%;
    margin-left: auto;
  }

  /* big-map lightbox */
  .map-modal {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--sp-4);
    background: var(--map-overlay);
    backdrop-filter: blur(4px);
  }
  .map-panel {
    width: min(900px, 100%);
    max-height: calc(100vh - 2 * var(--sp-4));
    display: flex;
    flex-direction: column;
    background: var(--surface-1);
    border: 1px solid transparent;
    border-radius: var(--r-lg);
    box-shadow: var(--sh-lg);
    overflow: hidden;
  }
  .map-panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4);
    border-bottom: 1px solid var(--border);
  }
  .mp-title {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .mp-name {
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mp-sub {
    font-size: var(--fs-12);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mp-close {
    flex: none;
    background: none;
    border: 0;
    color: var(--text-mut);
    cursor: pointer;
    font-size: 17px;
    line-height: 1;
    padding: 6px;
    border-radius: var(--r-sm);
    transition: color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .mp-close:hover {
    color: var(--text);
    background: var(--surface-3);
  }
  /* the modal map fills the panel; drop its own border so the panel frames it */
  .map-panel :global(.map) {
    border: 0;
    border-radius: 0;
  }

  @media (max-width: 640px) {
    .log-head {
      display: none;
    }
    .drow {
      grid-template-columns: 64px 1fr;
      grid-template-areas: 'thumb pinfo';
      padding: var(--sp-3) var(--sp-4);
      min-height: 64px;
    }
    .thumb {
      grid-area: thumb;
      width: 64px;
      height: 48px;
    }
    .pinfo {
      grid-area: pinfo;
    }
    .metrics,
    .rowend {
      display: none;
    }
    .vbar {
      max-width: none;
    }
    .metaline {
      display: block;
    }
    .editor {
      padding-left: var(--sp-4);
    }
  }
</style>
