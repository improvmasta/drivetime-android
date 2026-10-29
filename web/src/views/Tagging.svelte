<script>
  // Standalone Tags & Auto-tagging page (reached from Settings; Mileage now opens the same
  // content as a pop-up). The whole UI lives in the shared TagsPanel component.
  import { push } from 'svelte-spa-router'
  import TagsPanel from '../components/TagsPanel.svelte'
</script>

<div class="ctxbar">
  <button class="back" onclick={() => push('/mileage')} aria-label="Back to Mileage">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
    Mileage
  </button>
  <h1>Tagging</h1>
</div>

<TagsPanel />

<style>
  .ctxbar {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    margin-bottom: var(--sp-3);
  }
  .ctxbar h1 {
    font-size: var(--fs-20);
    font-weight: var(--fw-bold);
    margin: 0;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 32px;
    padding: 0 12px 0 8px;
    border: 1px solid var(--border);
    background: var(--surface-3);
    color: var(--text-dim);
    border-radius: var(--r-pill);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .back svg { width: 16px; height: 16px; }
  .back:hover { color: var(--text); border-color: var(--border-strong); }
</style>
