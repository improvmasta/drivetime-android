<script>
  let { title = null, pad = true, children, header, ...rest } = $props()
</script>

<section class="card" {...rest}>
  {#if title || header}
    <div class="card-head">
      {#if title}<h3>{title}</h3>{/if}
      {@render header?.()}
    </div>
  {/if}
  <div class="card-body" class:pad>
    {@render children?.()}
  </div>
</section>

<style>
  .card {
    background: var(--surface-1);
    /* D2 layered: no border; separation from the surface tint + soft shadow */
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    box-shadow: var(--sh-sm);
    overflow: hidden;
  }
  .card-head {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-4) var(--sp-4) 0;
  }
  .card-head h3 {
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    letter-spacing: -0.01em;
    color: var(--text);
  }
  /* when a card leads with a title, tighten the gap to its body */
  .card-head + .card-body.pad {
    padding-top: var(--sp-3);
  }
  .card-body.pad {
    padding: var(--sp-4);
  }
</style>
