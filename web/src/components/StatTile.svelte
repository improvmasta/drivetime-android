<script>
  let { label, value, sub = null, accent = false } = $props()
</script>

<div class="tile" class:accent>
  <div class="label">{label}</div>
  <div class="value num">{value}</div>
  {#if sub}<div class="sub">{sub}</div>{/if}
</div>

<style>
  .tile {
    background: var(--surface-1);
    border: 1px solid transparent;
    box-shadow: var(--sh-sm);
    border-radius: var(--r-md);
    padding: var(--sp-3) var(--sp-4);
    min-width: 0;
  }
  .tile.accent {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .label {
    color: var(--text-dim);
    font-size: var(--fs-12);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    font-weight: var(--fw-semibold);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .value {
    font-size: var(--fs-26);
    font-weight: var(--fw-semibold);
    letter-spacing: -0.01em;
    margin-top: 2px;
    line-height: 1.1;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .sub {
    color: var(--text-mut);
    font-size: var(--fs-12);
    margin-top: 2px;
  }
</style>
