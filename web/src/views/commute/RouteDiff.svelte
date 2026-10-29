<script>
  import { hms, spd, speedUnit, distMi1, distUnit } from '../../lib/format.js'
  import LegThumb from '../../components/LegThumb.svelte'
  import Self from './RouteDiff.svelte'

  // one diverge→reconverge fork: its two named anchors (treated like stops) and a table
  // comparing each way between them — a leg thumbnail, avg time (median small), avg speed,
  // avg stopped time, n. A way that is itself a corridor with an inner fork renders that
  // sub-fork indented beneath it. Clicking a way isolates + zooms its leg(s) on the map.
  let { choice, palette = [], selected = null, onselect = () => {}, onhover = () => {}, depth = 0 } = $props()

  let ctxGeoms = $derived(choice.variants.map((v) => v.geom).filter((g) => g && g.length))
  let rows = $derived.by(() => {
    const vs = choice.variants
    const means = vs.map((v) => v.stats.mean_s).filter((x) => x != null)
    const best = means.length ? Math.min(...means) : null
    const slow = Math.max(1, ...means)
    return vs.map((v) => ({
      ...v,
      col: palette[(v.color || 0) % (palette.length || 1)] || 'var(--accent)',
      pct: Math.max(3, (100 * (v.stats.mean_s || 0)) / slow),
      fastest: best != null && v.stats.mean_s === best,
      delta: best != null && v.stats.mean_s != null ? v.stats.mean_s - best : null,
    }))
  })
  const isSel = (v) => selected && v.leg_ids.length === selected.size && v.leg_ids.every((x) => selected.has(x))
</script>

<div class="seg" class:nested={depth > 0}>
  <div class="seg-head">
    <span class="anchors">
      <span class="anchor">{choice.from_label}</span>
      <span class="arrow" aria-hidden="true">→</span>
      <span class="anchor">{choice.to_label}</span>
    </span>
    <span class="eyebrow tag">{depth > 0 ? 'sub-fork' : 'diverges · rejoins'}</span>
  </div>

  <div class="row head">
    <span></span><span>Way</span>
    <span class="r">Avg</span><span class="r">Speed</span><span class="r">Stopped</span>
    <span class="r">Drives</span><span class="r" title="vs the fastest way">Δ</span>
  </div>

  {#each rows as v}
    <div
      class="row"
      class:best={v.fastest}
      class:selected={isSel(v)}
      role="button"
      tabindex="0"
      onclick={() => onselect(v.leg_ids)}
      onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onselect(v.leg_ids) } }}
      onmouseenter={() => onhover(v.leg_ids)}
      onmouseleave={() => onhover(null)}
      onfocus={() => onhover(v.leg_ids)}
      onblur={() => onhover(null)}
    >
      <LegThumb main={v.geom} ctx={ctxGeoms} color={v.col} size={56} />
      <span class="way">
        <span class="way-top">
          <span class="swatch" style="background:{v.col}"></span>
          <span class="way-name" title={v.ways?.length ? v.ways.join(' → ') : v.label}>{v.label}</span>
          {#if v.sub?.length}<span class="branch-tag">+ fork</span>{/if}
        </span>
        <span class="way-bot">
          <span class="rbar"><span style="width:{v.pct}%;background:{v.col}"></span></span>
          <span class="dist mut num">{distMi1(v.dist_mi)} {distUnit()}</span>
        </span>
      </span>
      <span class="r avg">
        <span class="big num">{v.stats.mean_s != null ? hms(v.stats.mean_s) : '?'}</span>
        {#if v.stats.n > 1 && v.stats.median_s != null}<span class="sub num">med {hms(v.stats.median_s)}</span>{/if}
      </span>
      <span class="r spd num dim">{spd(v.stats.avg_mph)}<small>{speedUnit()}</small></span>
      <span class="r num dim">{v.stats.stopped_s != null ? hms(v.stats.stopped_s) : '–'}</span>
      <span class="r num dim">{v.stats.n}</span>
      <span class="r delta num">
        {#if v.fastest}<span class="star">★</span>{:else if v.delta != null}+{hms(v.delta)}{:else}–{/if}
      </span>
    </div>
    {#if v.sub?.length}
      <div class="subwrap">
        {#each v.sub as sc}
          <Self choice={sc} {palette} {selected} {onselect} {onhover} depth={depth + 1} />
        {/each}
      </div>
    {/if}
  {/each}
</div>

<style>
  .seg {
    background: var(--surface-1);
    border: 1px solid transparent;
    box-shadow: var(--sh-sm);
    margin-bottom: var(--sp-4);
  }
  .seg.nested {
    box-shadow: none;
    margin-bottom: var(--sp-2);
    background: var(--surface-2);
  }
  /* the two anchors read like a stop pair */
  .seg-head {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4);
    background: var(--surface-2);
    border-bottom: 1px solid var(--border);
  }
  .seg.nested .seg-head {
    padding: var(--sp-2) var(--sp-3);
    background: var(--surface-3);
  }
  .anchors {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    flex-wrap: wrap;
  }
  .anchor {
    font-weight: var(--fw-bold);
    font-size: var(--fs-16);
    color: var(--text);
    letter-spacing: -0.01em;
  }
  .seg.nested .anchor {
    font-size: var(--fs-14);
  }
  .arrow {
    color: var(--text-mut);
  }
  .tag {
    margin-left: auto;
    white-space: nowrap;
  }

  /* table */
  .row {
    display: grid;
    grid-template-columns: 56px minmax(0, 1fr) 84px 60px 70px 52px 54px;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-4);
    border-bottom: 1px solid var(--border);
  }
  .seg.nested .row {
    padding: var(--sp-2) var(--sp-3);
  }
  .row:not(.head) {
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease);
  }
  .row:last-child {
    border-bottom: 0;
  }
  .row.head {
    font-size: var(--fs-12);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-dim);
    font-weight: var(--fw-semibold);
  }
  .row.best {
    background: var(--good-soft);
    box-shadow: inset 3px 0 0 var(--good);
  }
  .row:not(.head):hover {
    background: color-mix(in srgb, var(--accent) 9%, transparent);
  }
  .row.selected {
    background: var(--accent-soft);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .r {
    text-align: right;
    justify-self: end;
  }
  .way {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .way-top {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .swatch {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 0;
  }
  .way-name {
    font-weight: var(--fw-semibold);
    font-size: var(--fs-14);
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .branch-tag {
    flex: none;
    font-size: 10px;
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--accent);
    border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
    padding: 0 5px;
  }
  .way-bot {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .rbar {
    flex: 1 1 auto;
    max-width: 180px;
    height: 4px;
    background: color-mix(in srgb, var(--text) 8%, transparent);
    overflow: hidden;
  }
  .rbar > span {
    display: block;
    height: 100%;
    opacity: 0.75;
  }
  .dist {
    flex: none;
    font-size: var(--fs-12);
  }
  .avg {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
  }
  .avg .big {
    font-weight: var(--fw-semibold);
    font-size: var(--fs-16);
    color: var(--text);
  }
  .row.best .avg .big {
    font-weight: var(--fw-bold);
  }
  .avg .sub {
    font-size: var(--fs-12);
    color: var(--text-mut);
  }
  .spd small {
    font-size: var(--fs-12);
    color: var(--text-mut);
    margin-left: 2px;
  }
  .delta {
    color: var(--warn);
    font-weight: var(--fw-medium);
  }
  .delta .star {
    color: var(--good);
    font-weight: var(--fw-bold);
  }
  /* nested sub-fork: indented, with an accent rail tying it to its parent way */
  .subwrap {
    padding: var(--sp-2) var(--sp-3) var(--sp-3) var(--sp-6);
    border-left: 2px solid color-mix(in srgb, var(--accent) 45%, transparent);
    margin-left: var(--sp-4);
  }
  @media (max-width: 640px) {
    .row {
      grid-template-columns: 40px minmax(0, 1fr) 62px 58px;
    }
    /* keep thumb/Way/Avg + the Δ-vs-fastest (the whole point of the page);
       drop the secondary Speed/Stopped/Drives columns instead */
    .row > :nth-child(4),
    .row > :nth-child(5),
    .row > :nth-child(6) {
      display: none;
    }
    .rbar {
      max-width: none;
    }
    .subwrap {
      margin-left: 0;
      padding-left: var(--sp-3);
    }
  }
</style>
