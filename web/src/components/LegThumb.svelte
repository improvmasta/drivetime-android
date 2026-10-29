<script>
  // A tiny SVG "map" of one leg: the leg drawn bold over the other ways of the same
  // fork (faint, same bounds) so the divergence is visible at a glance. SVG, not
  // Leaflet — these repeat per row, so no tiles / no map instances.
  let { main = [], ctx = [], color = 'currentColor', size = 60 } = $props()
  const PAD = 6

  let proj = $derived.by(() => {
    const all = [...ctx.flat(), ...main].filter((p) => p && p.length === 2)
    if (all.length < 2) return null
    const midLat = all.reduce((s, p) => s + p[0], 0) / all.length
    const k = Math.cos((midLat * Math.PI) / 180) || 1 // lon→x aspect at this latitude
    const xs = all.map((p) => p[1] * k)
    const ys = all.map((p) => p[0])
    const minx = Math.min(...xs), maxx = Math.max(...xs)
    const miny = Math.min(...ys), maxy = Math.max(...ys)
    const w = maxx - minx || 1e-9, h = maxy - miny || 1e-9
    const s = Math.min((size - 2 * PAD) / w, (size - 2 * PAD) / h)
    const ox = (size - w * s) / 2, oy = (size - h * s) / 2
    const line = (g) =>
      (g || [])
        .filter((p) => p && p.length === 2)
        .map((p) => `${(ox + (p[1] * k - minx) * s).toFixed(1)},${(size - (oy + (p[0] - miny) * s)).toFixed(1)}`)
        .join(' ')
    return { line }
  })
</script>

{#if proj}
  <svg class="thumb" viewBox="0 0 {size} {size}" aria-hidden="true">
    {#each ctx as g}
      <polyline points={proj.line(g)} fill="none" stroke="var(--text-mut)" stroke-width="1" opacity="0.3" stroke-linecap="round" stroke-linejoin="round" />
    {/each}
    <polyline points={proj.line(main)} fill="none" stroke={color} stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
{:else}
  <div class="thumb"></div>
{/if}

<style>
  .thumb {
    display: block;
    width: 100%;
    aspect-ratio: 1;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    flex: none;
  }
</style>
