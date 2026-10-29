<script>
  let { tone = 'neutral', children, ...rest } = $props() // neutral | accent | good | warn | bad
</script>

<span class="chip {tone}" {...rest}>{@render children?.()}</span>

<style>
  /* D2: chips read by fill, not outline */
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border-radius: var(--r-pill);
    padding: 2px 9px;
    font-size: var(--fs-12);
    font-weight: var(--fw-medium);
    border: 1px solid transparent;
    background: var(--surface-3);
    color: var(--text-dim);
    white-space: nowrap;
    line-height: 1.5;
  }
  .chip.accent {
    color: var(--accent);
    background: var(--accent-soft);
  }
  .chip.good {
    color: var(--good);
    background: var(--good-soft);
  }
  .chip.warn {
    color: var(--warn);
    background: var(--warn-soft);
  }
  .chip.bad {
    color: var(--bad);
    background: var(--bad-soft);
  }
</style>
