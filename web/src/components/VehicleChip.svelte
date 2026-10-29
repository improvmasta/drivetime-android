<script>
  // A small coloured chip naming the vehicle that drove a drive. Reads the shared
  // `vehiclesById` map so it stays in sync as the registry loads. Renders nothing when the
  // drive has no vehicle stamp or the vehicle was deleted (a dangling id).
  import { vehiclesById } from '../lib/stores.js'
  let { id = null, size = 'sm' } = $props()
  let veh = $derived(id == null ? null : $vehiclesById.get(id) || null)
</script>

{#if veh}
  <span class="vchip {size}" style="--vc:{veh.color || '#64748b'}" title={veh.name || 'Vehicle'}>
    <span class="dot"></span>{veh.name || 'Vehicle'}
  </span>
{/if}

<style>
  .vchip {
    display: inline-flex; align-items: center; gap: 5px;
    border: 1px solid color-mix(in srgb, var(--vc) 40%, var(--border));
    background: color-mix(in srgb, var(--vc) 12%, transparent);
    color: var(--text-dim); border-radius: var(--r-pill);
    font-weight: var(--fw-medium); white-space: nowrap;
  }
  .vchip.sm { padding: 1px 8px 1px 6px; font-size: var(--fs-11); }
  .vchip.md { padding: 3px 10px 3px 8px; font-size: var(--fs-12); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vc); flex: none; }
</style>
