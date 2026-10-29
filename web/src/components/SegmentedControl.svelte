<script>
  // options: [{value, label}]; value is bindable
  let { options = [], value = $bindable(), onchange = null, size = 'md' } = $props()
  function pick(v) {
    value = v
    onchange?.(v)
  }
</script>

<div class="seg {size}" role="tablist">
  {#each options as o}
    <button
      class="seg-item"
      class:active={value === o.value}
      role="tab"
      aria-selected={value === o.value}
      onclick={() => pick(o.value)}
    >
      {o.label}
    </button>
  {/each}
</div>

<style>
  /* D2: segmented track reads by fill, not border */
  .seg {
    display: inline-flex;
    background: var(--surface-3);
    border: 1px solid transparent;
    border-radius: var(--r-pill);
    padding: 3px;
    gap: 2px;
  }
  .seg-item {
    border: 0;
    background: transparent;
    color: var(--text-dim);
    border-radius: var(--r-pill);
    cursor: pointer;
    font-weight: var(--fw-medium);
    white-space: nowrap;
    transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
  }
  .seg.md .seg-item {
    padding: 6px 14px;
    font-size: var(--fs-13);
  }
  .seg.sm .seg-item {
    padding: 4px 10px;
    font-size: var(--fs-12);
  }
  .seg-item:hover {
    color: var(--text);
  }
  .seg-item.active {
    background: var(--accent);
    color: var(--accent-contrast);
    box-shadow: var(--sh-sm);
  }
</style>
