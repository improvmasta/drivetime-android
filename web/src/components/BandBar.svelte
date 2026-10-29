<script>
  import { hm } from '../lib/format.js'
  // bands: object keyed by band name → minutes. legend: show the key below.
  let { bands = {}, height = 26, legend = false, labels = true } = $props()

  const ORDER = ['stopped', 'local', 'surface', 'arterial', 'highway']
  const NAMES = {
    stopped: 'stopped',
    local: 'local <20',
    surface: 'surface 20–40',
    arterial: 'arterial 40–55',
    highway: 'highway 55+',
  }
  let segs = $derived.by(() => {
    const total = ORDER.reduce((a, k) => a + (bands[k] || 0), 0) || 1
    return ORDER.map((k) => {
      const v = bands[k] || 0
      const pct = (100 * v) / total
      return { k, v, pct, label: pct > 8 ? hm(v) : '' }
    })
  })
</script>

<div class="band" style="height:{height}px">
  {#each segs as s}
    {#if s.pct > 0}
      <div
        class="seg"
        style="width:{s.pct}%;background:var(--band-{s.k})"
        title="{NAMES[s.k]}: {hm(s.v)} ({Math.round(s.pct)}%)"
      >
        {#if labels && s.label}<span>{s.label}</span>{/if}
      </div>
    {/if}
  {/each}
</div>
{#if legend}
  <div class="legend">
    {#each ORDER as k}
      <span><i style="background:var(--band-{k})"></i>{NAMES[k]}</span>
    {/each}
  </div>
{/if}

<style>
  .band {
    display: flex;
    border-radius: var(--r-sm);
    overflow: hidden;
    background: var(--surface-3);
  }
  .seg {
    height: 100%;
    display: flex;
    align-items: center;
    min-width: 2px;
    transition: width var(--dur) var(--ease);
  }
  .seg span {
    font-size: 11px;
    font-weight: var(--fw-semibold);
    padding: 0 6px;
    color: #fff;
    mix-blend-mode: luminosity;
    white-space: nowrap;
  }
  .legend {
    display: flex;
    gap: var(--sp-4);
    flex-wrap: wrap;
    margin-top: var(--sp-2);
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .legend i {
    display: inline-block;
    width: 10px;
    height: 10px;
    border-radius: 0;
    margin-right: 5px;
    vertical-align: -1px;
  }
</style>
