<script>
  // The Insights home: the comparable-legs list (the anchor section — legs lead, stats
  // support) + perf stat cards, all read from the on-device leg graph and drive_stats.
  // No server involved anywhere on this page (INSIGHTS rule 1).
  import { onMount } from 'svelte'
  import { push } from 'svelte-spa-router'
  import Card from '../../components/Card.svelte'
  import EmptyState from '../../components/EmptyState.svelte'
  import SegmentedControl from '../../components/SegmentedControl.svelte'
  import Chip from '../../components/Chip.svelte'
  import { listLegs } from '../../lib/leggraph.js'
  import { ensureDriveStats, statsBackfill, perfSummary } from '../../lib/drivestats.js'
  import { drivesRev } from '../../lib/stores.js'
  import { hms, distMi1, distUnit } from '../../lib/format.js'
  import { getPref, setPref } from '../../lib/prefs.js'

  const SORTS = [
    { value: 'recent', label: 'Recent' },
    { value: 'driven', label: 'Most driven' },
    { value: 'value', label: 'Decision value' },
  ]
  let sort = $state(getPref('dt_insights_sort', 'recent'))
  let legs = $state(null)
  let perf = $state(null)

  async function load() {
    try {
      const [l, p] = await Promise.all([listLegs({ sort }), perfSummary()])
      legs = l
      perf = p
    } catch (e) {
      legs = []
      perf = null
    }
  }

  onMount(() => {
    // Kick the seal-time extraction so a first visit starts the historical backfill
    // (automatic, chunked, resumable — INSIGHTS §8.4); the progress note below tracks it.
    ensureDriveStats().then(load).catch(() => {})
  })
  $effect(() => { sort; setPref('dt_insights_sort', sort); load() })
  $effect(() => { $drivesRev; load() })
  // repaint as backfill slices land, so legs fill in while it runs
  let lastPending = 0
  $effect(() => {
    const b = $statsBackfill
    if (b == null && lastPending) { lastPending = 0; load() }
    else if (b && b.pending !== lastPending) lastPending = b.pending
  })

  const when = (ts) =>
    new Date(ts * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  const methodTag = { 'gps-1s': '1s GPS', gps: 'GPS', 'series-interp': 'approx', accel: 'sensor' }
</script>

<h1 class="page-title">Insights</h1>

{#if $statsBackfill}
  <p class="backfill">Building Insights from your driving history — {$statsBackfill.pending}
    of {$statsBackfill.total} drives to go. Legs fill in as it runs.</p>
{/if}

{#if perf && (perf.z60 || perf.z40 || perf.brake)}
  <div class="cards">
    {#if perf.z60}
      <div class="stat accent">
        <span class="k">Fastest 0–60</span>
        <span class="v num">{perf.z60.s}<small>s</small></span>
        <span class="sub">{methodTag[perf.z60.method] || perf.z60.method} · {when(perf.z60.start_ts)}</span>
      </div>
    {/if}
    {#if perf.z40}
      <div class="stat">
        <span class="k">Fastest 0–40</span>
        <span class="v num">{perf.z40.s}<small>s</small></span>
        <span class="sub">{methodTag[perf.z40.method] || perf.z40.method} · {when(perf.z40.start_ts)}</span>
      </div>
    {/if}
    {#if perf.brake}
      <div class="stat">
        <span class="k">Hardest braking</span>
        <span class="v num">{Math.abs(perf.brake.mphs)}<small>mph/s</small></span>
        <span class="sub">{perf.brake.from != null ? `${Math.round(perf.brake.from)}→${Math.round(perf.brake.to)} mph · ` : ''}{when(perf.brake.start_ts)}</span>
      </div>
    {/if}
  </div>
{/if}

<div class="listhead">
  <h2 class="sec">Comparable legs</h2>
  <SegmentedControl options={SORTS} bind:value={sort} size="sm" />
</div>
<p class="mut hint">A leg is two points you drive between — your places, and any markers
  you set. It lists here once you've genuinely gone more than one way between them.
  Tap one to compare the ways.</p>

{#if legs == null}
  <div class="mut pad">Reading your legs…</div>
{:else if !legs.length}
  <Card>
    <EmptyState icon="🔀" title="No comparable legs yet">
      Drive between two of your places a different way and the pair appears here — every
      distinct way you've taken between them gets collected and compared.{#if $statsBackfill}&nbsp;Your history is still
      being indexed, check back in a minute.{/if}
    </EmptyState>
  </Card>
{:else}
  <div class="legs">
    {#each legs as l (l.id)}
      <button class="leg" onclick={() => push(`/insights/${l.id}`)}>
        <span class="route">
          <span class="anchor">{l.aLabel}</span>
          <span class="arrow" aria-hidden="true">→</span>
          <span class="anchor">{l.bLabel}</span>
        </span>
        <span class="meta">
          <Chip tone="accent">{l.ways} ways</Chip>
          <span class="m num">{l.n} traversals</span>
          {#if l.dist_mi}<span class="m num">{distMi1(l.dist_mi)} {distUnit()}</span>{/if}
          <span class="m num">~{hms(l.median_s)}</span>
          {#if l.spread_s > 0}<span class="m num spread">Δ {hms(l.spread_s)}</span>{/if}
          <span class="m last">{when(l.lastTs)}</span>
        </span>
      </button>
    {/each}
  </div>
{/if}

<style>
  .page-title {
    font-size: var(--fs-26);
    letter-spacing: -0.01em;
    margin-bottom: var(--sp-3);
  }
  .backfill {
    font-size: var(--fs-13);
    color: var(--text-dim);
    background: var(--accent-soft);
    border-radius: var(--r-sm);
    padding: var(--sp-2) var(--sp-3);
    margin-bottom: var(--sp-3);
  }
  /* the Compare-page stat strip, reused */
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 1px;
    margin-bottom: var(--sp-4);
    background: var(--border);
    border: 1px solid transparent;
    box-shadow: var(--sh-sm);
    border-radius: var(--r-sm);
    overflow: hidden;
  }
  .stat {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: var(--sp-3) var(--sp-4);
    background: var(--surface-1);
  }
  .stat .k {
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-dim);
  }
  .stat .v {
    font-size: var(--fs-20);
    font-weight: var(--fw-bold);
    color: var(--text);
  }
  .stat.accent .v {
    color: var(--accent);
  }
  .stat .v small {
    font-size: var(--fs-12);
    font-weight: var(--fw-medium);
    color: var(--text-mut);
    margin-left: 3px;
  }
  .stat .sub {
    font-size: var(--fs-12);
    color: var(--text-mut);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .listhead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    flex-wrap: wrap;
    margin: var(--sp-5) 0 var(--sp-2);
  }
  .sec {
    font-size: var(--fs-16);
    margin: 0;
  }
  .hint {
    font-size: var(--fs-13);
    margin: 0 0 var(--sp-3);
  }
  .legs {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .leg {
    display: flex;
    flex-direction: column;
    gap: 6px;
    text-align: left;
    padding: var(--sp-3) var(--sp-4);
    background: var(--surface-1);
    border: 1px solid var(--border);
    box-shadow: var(--sh-sm);
    border-radius: var(--r-md);
    cursor: pointer;
    transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .leg:hover {
    border-color: var(--accent);
  }
  .route {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    flex-wrap: wrap;
    min-width: 0;
  }
  .anchor {
    font-weight: var(--fw-bold);
    font-size: var(--fs-15);
    color: var(--text);
  }
  .arrow {
    color: var(--text-mut);
  }
  .meta {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    flex-wrap: wrap;
  }
  .m {
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .m.spread {
    color: var(--warn);
    font-weight: var(--fw-medium);
  }
  .m.last {
    color: var(--text-mut);
    margin-left: auto;
  }
  .pad {
    padding: var(--sp-5);
  }
</style>
