<script>
  // One comparable leg (INSIGHTS P2): map of its ways (click to isolate + zoom), the fork
  // tables between its diverge/reconverge anchors — the good bones of Compare/RouteDiff,
  // fed by the on-device fork analysis — and the per-traversal checklist. Every number here
  // comes from drive_stats slices; the server is not involved.
  import { push } from 'svelte-spa-router'
  import Card from '../../components/Card.svelte'
  import Chip from '../../components/Chip.svelte'
  import EmptyState from '../../components/EmptyState.svelte'
  import MapView from '../../components/MapView.svelte'
  import RouteDiff from '../commute/RouteDiff.svelte'
  import { analyzeLeg, nameChoices } from '../../lib/leggraph.js'
  import { toggleTraversalExcluded } from '../../lib/drivestats.js'
  import { theme } from '../../lib/theme.js'
  import { hms, fmtWhen } from '../../lib/format.js'

  let { legId } = $props()

  const cv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()
  const palette = () => [cv('--good'), cv('--warn'), cv('--bad'), '#a371f7', '#4ca3ff', cv('--accent')]

  let a = $state(null)
  let missing = $state(false)
  let mapRef = $state(null)
  let selected = $state(null) // Set<way hash> | null
  let hovered = $state(null)
  let wayLayers = {}

  async function load() {
    const res = await analyzeLeg(legId).catch(() => null)
    if (!res) { missing = true; return }
    a = res
    // best-effort road names for the fork rows (cached Nominatim; offline keeps letters)
    nameChoices(res.choices).then((n) => { if (n) a = { ...res } }).catch(() => {})
    // an unnamed junction endpoint gets its cross-street name lazily (cached Overpass)
    const { junctionCached } = await import('../../lib/geonames.js')
    for (const [named, pt, key] of [[res.aNamed, res.aPt, 'aLabel'], [res.bNamed, res.bPt, 'bLabel']]) {
      if (named || !pt) continue
      junctionCached(pt[0], pt[1])
        .then((j) => { if (j?.intersection && a?.id === res.id) a = { ...a, [key]: j.intersection } })
        .catch(() => {})
    }
  }
  $effect(() => { legId; load() })

  function selectSet(ids) {
    const s = new Set(ids)
    const same = selected && selected.size === s.size && [...s].every((x) => selected.has(x))
    selected = same ? null : s
  }

  let pal = $derived.by(() => { $theme; return palette() })

  function drawWays(group, L) {
    wayLayers = {}
    if (!a?.ways?.length) return null
    const all = []
    for (const w of a.ways) {
      if (!w.geom?.length) continue
      const base = { color: pal[w.color % pal.length], weight: 5, opacity: 0.9 }
      const pl = L.polyline(w.geom, base).addTo(group)
      pl.bindTooltip(`${w.stats.median_s != null ? hms(w.stats.median_s) : '?'} · ${w.n}×`)
      pl.on('click', () => selectSet([w.way]))
      pl.on('mouseover', () => (hovered = new Set([w.way])))
      pl.on('mouseout', () => (hovered = null))
      wayLayers[w.way] = { pl, base }
      w.geom.forEach((p) => all.push(p))
    }
    if (a.aPt) L.circleMarker(a.aPt, { radius: 6, color: cv('--good'), fillColor: cv('--good'), fillOpacity: 0.9 }).addTo(group).bindTooltip(a.aLabel)
    if (a.bPt) L.circleMarker(a.bPt, { radius: 6, color: cv('--bad'), fillColor: cv('--bad'), fillOpacity: 0.9 }).addTo(group).bindTooltip(a.bLabel)
    return all.length ? all : null
  }

  // restyle in place on selection/hover — no redraw (the Compare pattern)
  $effect(() => {
    const focus = hovered ?? selected
    const live = focus && [...focus].some((id) => wayLayers[id])
    for (const [id, { pl, base }] of Object.entries(wayLayers)) {
      if (!live) pl.setStyle(base)
      else if (focus.has(id)) { pl.setStyle({ ...base, weight: base.weight + 3, opacity: 1 }); pl.bringToFront?.() }
      else pl.setStyle({ ...base, opacity: 0.12 })
    }
  })

  // click-to-zoom: fit to the selected ways, or the whole leg
  $effect(() => {
    const sel = selected
    if (!mapRef || !a?.ways?.length) return
    const pts = a.ways.filter((w) => (sel ? sel.has(w.way) : true)).flatMap((w) => w.geom || [])
    if (pts.length < 2) return
    const lats = pts.map((p) => p[0])
    const lons = pts.map((p) => p[1])
    mapRef.fitBounds([[Math.min(...lats), Math.min(...lons)], [Math.max(...lats), Math.max(...lons)]], { padding: [30, 30] })
  })

  async function toggleExclude(t, ev) {
    ev.preventDefault()
    await toggleTraversalExcluded(t.ts, legId)
    await load()
  }
</script>

<a class="back" href="#/insights" onclick={(e) => { e.preventDefault(); push('/insights') }}>← All legs</a>

{#if missing}
  <Card><EmptyState icon="🔀" title="This leg is gone">The graph was rebuilt and this leg no
    longer exists — head back to the list.</EmptyState></Card>
{:else if !a}
  <div class="mut pad">Analyzing leg…</div>
{:else}
  <div class="head">
    <h1>{a.aLabel} → {a.bLabel}</h1>
    <Chip>{a.drives} drive{a.drives === 1 ? '' : 's'}</Chip>
    <Chip tone="accent">{a.ways.length} way{a.ways.length === 1 ? '' : 's'}</Chip>
  </div>

  {#if a.ways.some((w) => w.geom?.length)}
    <Card pad={false}>
      <MapView height="320px" bind:map={mapRef} data={{ a, th: $theme }} draw={drawWays} />
    </Card>
  {/if}

  {#if a.choices.length}
    <h2 class="sec">Route choices</h2>
    <p class="mut hint">Each fork compared between where the ways split and rejoin. A way
      driven once competes at full weight — the n column says how much it rests on.</p>
    {#each a.choices as c}
      <RouteDiff choice={c} palette={pal} {selected} onselect={selectSet}
        onhover={(ids) => (hovered = ids ? new Set(ids) : null)} />
    {/each}
  {:else}
    <p class="mut hint">The ways here differ only by tiny wobble — nothing meaningful to compare.</p>
  {/if}

  {#if a.travRows.length}
    <details class="fold">
      <summary>Traversals ({a.travRows.length}) — uncheck to drop one from the stats</summary>
      <div class="travs">
        {#each a.travRows as t (t.ts + '-' + t.ta)}
          <label class="trav" class:excluded={t.excluded}>
            <input type="checkbox" checked={!t.excluded} disabled={t.auto} onchange={(e) => toggleExclude(t, e)} />
            <span class="swatch" style="background:{pal[t.color % pal.length]}"></span>
            <span class="twhen">
              {#if t.drive_id}
                <a href={'#/drive/' + t.drive_id} onclick={(e) => { e.preventDefault(); e.stopPropagation(); push('/drive/' + t.drive_id) }}>
                  {t.when ? fmtWhen(t.when) : new Date(t.ta * 1000).toLocaleString()}</a>
              {:else}
                {t.when ? fmtWhen(t.when) : new Date(t.ta * 1000).toLocaleString()}
              {/if}
              {#if t.quality === 'series-interp'}<span class="approx" title="timed from the drive's saved track, not raw GPS">≈</span>{/if}
            </span>
            <span class="mut num">{hms(t.dur)}</span>
            {#if t.auto}<span class="autotag" title="a long stop sits inside this traversal — an errand, so its time can't speak for the route">errand</span>{/if}
          </label>
        {/each}
      </div>
    </details>
  {/if}
{/if}

<style>
  .back {
    display: inline-block;
    margin-bottom: var(--sp-3);
    color: var(--text-dim);
    font-weight: var(--fw-semibold);
    font-size: var(--fs-13);
  }
  .back:hover {
    color: var(--accent);
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
    flex-wrap: wrap;
  }
  h1 {
    font-size: var(--fs-26);
    letter-spacing: -0.01em;
  }
  :global(.card) {
    margin-bottom: var(--sp-4);
  }
  .sec {
    font-size: var(--fs-16);
    margin: var(--sp-5) 0 var(--sp-3);
  }
  .hint {
    font-size: var(--fs-13);
    margin: 0 0 var(--sp-4);
  }
  .fold {
    background: var(--surface-1);
    border: 1px solid transparent;
    box-shadow: var(--sh-sm);
    border-radius: var(--r-sm);
    padding: 0 var(--sp-4);
    margin-bottom: var(--sp-4);
  }
  .fold > summary {
    cursor: pointer;
    padding: var(--sp-3) 0;
    font-weight: var(--fw-semibold);
    font-size: var(--fs-14);
    color: var(--text-dim);
    list-style-position: inside;
  }
  .fold[open] > summary {
    border-bottom: 1px solid var(--border);
    margin-bottom: var(--sp-3);
  }
  .travs {
    padding-bottom: var(--sp-2);
  }
  .trav {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 6px 0;
    border-bottom: 1px solid var(--border);
    cursor: pointer;
  }
  .trav:last-child {
    border-bottom: 0;
  }
  .trav.excluded {
    opacity: 0.5;
  }
  .swatch {
    flex: none;
    width: 10px;
    height: 10px;
  }
  .twhen {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-13);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .twhen a {
    color: inherit;
  }
  .approx {
    color: var(--text-mut);
    margin-left: 4px;
  }
  .autotag {
    flex: none;
    font-size: var(--fs-11);
    color: var(--text-mut);
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    padding: 1px 7px;
  }
  .pad {
    padding: var(--sp-5);
  }
</style>
