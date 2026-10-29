<script>
  // The vehicles page. Its content is the SAME section Settings → Tracking renders — vehicles
  // are managed inline there now, so this route survives only as a deep-link target (and the
  // desktop's roomier home for the list). One implementation, one behaviour: VehicleSection.
  import { push } from 'svelte-spa-router'
  import VehicleSection from '../components/VehicleSection.svelte'
  import { liveState } from '../lib/native.js'
</script>

<div class="ctxbar">
  <button class="back" onclick={() => push('/settings')} aria-label="Back to Settings">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
    Settings
  </button>
  <h1>Vehicles</h1>
</div>

<p class="lead">Register the cars you drive. A vehicle is recognised in the field by its paired
  Bluetooth and — once its OBD adapter connects — its VIN, so every drive is stamped with the car
  that made it. A vehicle can also be a condition in an <strong>auto-tagging</strong> rule.</p>

<VehicleSection live={liveState()} />

<style>
  .ctxbar { display: flex; align-items: center; gap: var(--sp-3); margin-bottom: var(--sp-3); }
  .ctxbar h1 { font-size: var(--fs-20); font-weight: var(--fw-bold); margin: 0; }
  .back {
    display: inline-flex; align-items: center; gap: 4px; height: 32px;
    padding: 0 12px 0 8px; border: 1px solid var(--border); background: var(--surface-3);
    color: var(--text-dim); border-radius: var(--r-pill); font: inherit;
    font-size: var(--fs-13); font-weight: var(--fw-semibold); cursor: pointer;
  }
  .back svg { width: 16px; height: 16px; }
  .back:hover { color: var(--text); border-color: var(--border-strong); }

  .lead {
    margin: 0 0 var(--sp-4); font-size: var(--fs-13); color: var(--text-dim); line-height: 1.5;
    max-width: 640px;
  }
</style>
