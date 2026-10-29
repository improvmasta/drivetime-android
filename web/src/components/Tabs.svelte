<script>
  // Inline segmented tab strip. tabs: [{value, label, badge?, icon?}]; value is bindable.
  // `badge` marks a tab that needs attention: 'warn' | 'bad' | true (→ bad) render a dot.
  //
  // Two shapes:
  //   default  — a row of text pills (Drive detail, Tags, Modal).
  //   stack    — icon over label, for a strip that has to carry MANY tabs on a phone
  //              (Settings). `icon` is an array of 24×24 path `d` strings, stroked in
  //              currentColor. The strip scrolls horizontally rather than crushing the
  //              labels, so adding a 6th/7th tab degrades instead of breaking.
  let { tabs = [], value = $bindable(), onchange = null, variant = 'default' } = $props()
  function pick(v) {
    value = v
    onchange?.(v)
  }
  const dotKind = (b) => (b === 'warn' ? 'warn' : b ? 'bad' : null)
</script>

<div class="tabstrip" class:stack={variant === 'stack'} role="tablist">
  {#each tabs as t}
    <button
      class:on={value === t.value}
      role="tab"
      aria-selected={value === t.value}
      onclick={() => pick(t.value)}>
      {#if variant === 'stack' && t.icon}
        <svg class="ticon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
             stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          {#each t.icon as d}<path {d} />{/each}
        </svg>
      {/if}
      <span class="tlabel">{t.label}</span>
      {#if dotKind(t.badge)}<span class="dot {dotKind(t.badge)}" aria-label="needs attention"></span>{/if}
    </button>
  {/each}
</div>

<style>
  .dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    margin-left: 5px;
    vertical-align: middle;
    border-radius: 50%;
    background: var(--bad, #d3455b);
  }
  .dot.warn {
    background: var(--warn, #c98a12);
  }

  /* ---- stacked variant: icon over label, many tabs, scrolls before it crushes ---- */
  .tabstrip.stack {
    overflow-x: auto;
    scrollbar-width: none;
    -ms-overflow-style: none;
  }
  .tabstrip.stack::-webkit-scrollbar {
    display: none;
  }
  .tabstrip.stack button {
    /* grow to share the strip when they fit; never shrink below legibility — past that the
       strip scrolls instead */
    flex: 1 0 auto;
    min-width: 54px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    padding: 6px 4px;
    position: relative;
  }
  .tabstrip.stack .ticon {
    width: 19px;
    height: 19px;
    flex: none;
  }
  .tabstrip.stack .tlabel {
    font-size: var(--fs-11);
    line-height: 1.1;
    white-space: nowrap;
  }
  /* stacked: the badge can't ride the label line (no room) — float it over the icon */
  .tabstrip.stack .dot {
    position: absolute;
    top: 6px;
    right: 50%;
    margin-right: -13px;
    margin-left: 0;
  }
</style>
