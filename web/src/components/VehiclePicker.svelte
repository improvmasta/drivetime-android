<script>
  // Pick the vehicle that made a drive — the app's one themed vehicle chooser, opened against the
  // button that asked for it (Popover, like TagPopover). Was inline markup duplicated between the
  // drive page and the manual-drive form; both point here now so a vehicle is picked the same way
  // everywhere. Presentational: the host owns the write.
  import Popover from './Popover.svelte'

  let {
    anchor = null, // the button that opened it
    value = null, // currently-stamped vehicle id (or null)
    vehicles = [],
    onpick = null, // (vehicleId | null)
    onclose = null,
  } = $props()

  const choose = (id) => {
    onpick?.(id)
    onclose?.()
  }
</script>

<Popover {anchor} {onclose} width={288} title="Vehicle">
  <div class="vp-list">
    <button class="vp" class:on={value == null} onclick={() => choose(null)}>None</button>
    {#each vehicles as v (v.id)}
      <button class="vp" class:on={value === v.id} style="--pc:{v.color || '#8b98a8'}"
              onclick={() => choose(v.id)}>
        <span class="dot"></span>{v.name || 'Vehicle'}
      </button>
    {/each}
  </div>
</Popover>

<style>
  .vp-list { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
  .vp {
    display: inline-flex; align-items: center; gap: 6px; min-height: 40px; padding: 0 14px;
    border: 1px solid var(--border); border-radius: var(--r-pill);
    background: var(--surface-2); color: var(--text-dim);
    font: inherit; font-size: var(--fs-13); cursor: pointer;
  }
  .vp .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--pc, var(--text-mut)); }
  .vp.on {
    color: var(--text); border-color: color-mix(in srgb, var(--pc, var(--accent)) 65%, transparent);
    background: color-mix(in srgb, var(--pc, var(--accent)) 14%, transparent);
  }
</style>
