<script>
  let { icon = '🚗', title = '', children } = $props()
</script>

<div class="empty">
  <div class="ico">{icon}</div>
  {#if title}<div class="t">{title}</div>{/if}
  {#if children}<div class="d">{@render children()}</div>{/if}
</div>

<style>
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: var(--sp-2);
    padding: var(--sp-8) var(--sp-4);
    color: var(--text-mut);
  }
  .ico {
    font-size: 34px;
    opacity: 0.7;
  }
  .t {
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    color: var(--text-dim);
  }
  .d {
    max-width: 38ch;
    font-size: var(--fs-13);
  }
</style>
