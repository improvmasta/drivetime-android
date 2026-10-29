<script>
  let { value = $bindable(''), label = null, type = 'text', placeholder = '', mono = false, clearable = false, ...rest } = $props()

  // Clear the line without stealing focus back into the input (pointerdown-preventDefault keeps
  // the phone keyboard from popping just because you tapped the ✕).
  function clear() { value = '' }
</script>

<label class="wrap">
  {#if label}<span class="lbl">{label}</span>{/if}
  <span class="field">
    <input class="dt-input" class:mono class:hasclear={clearable} {type} {placeholder} bind:value {...rest} />
    {#if clearable && value}
      <button type="button" class="clearbtn" onpointerdown={(e) => e.preventDefault()} onclick={clear} aria-label="Clear" tabindex="-1">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
             stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    {/if}
  </span>
</label>

<style>
  .wrap {
    display: block;
  }
  .lbl {
    display: block;
    font-size: var(--fs-12);
    color: var(--text-dim);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    font-weight: var(--fw-semibold);
    margin-bottom: 5px;
  }
  .field {
    position: relative;
    display: block;
  }
  .mono {
    font-family: var(--font-mono);
    letter-spacing: 0.02em;
  }
  /* leave room for the ✕ so a long value never runs under it */
  .hasclear {
    padding-right: 38px;
  }
  .clearbtn {
    position: absolute;
    top: 50%;
    right: 6px;
    transform: translateY(-50%);
    display: inline-grid;
    place-items: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-mut);
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  @media (hover: hover) {
    .clearbtn:hover {
      color: var(--text);
      background: var(--surface-3);
    }
  }
  .clearbtn:active {
    background: var(--accent-soft);
  }
</style>
