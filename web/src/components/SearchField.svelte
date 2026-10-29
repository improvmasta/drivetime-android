<script>
  // Collapsible search: a magnifier icon button that expands sideways into a text field
  // (filling the rest of the filter row), and collapses again when blurred empty, on Escape,
  // or on a hardware/browser BACK press. Shared by Drives + Mileage so the filter row stays
  // one compact line. Two-way `value`, a drop-in for the raw <input> it replaces.
  import { tick } from 'svelte'
  import { pushOverlay } from '../lib/backstack.js'

  let {
    value = $bindable(''),
    // bindable so the filter row can yield its flavor text to the field when it expands
    expanded = $bindable(false),
    placeholder = 'Search',
    ariaLabel = 'Search',
  } = $props()

  let input
  let root

  async function open() {
    expanded = true
    await tick()
    input?.focus()
  }
  // Leaving search always CLEARS it. A collapsed field that still holds a query filters the
  // list from behind the magnifier, with nothing on screen to say why half the drives are
  // missing — so exit and clear are the same act, whichever way you leave (✕, Escape, BACK,
  // or a tap outside).
  function close() {
    value = ''
    expanded = false
    input?.blur()
  }
  function onkey(e) {
    if (e.key === 'Escape') close()
  }

  // A tap anywhere outside the field exits search — and does NOTHING ELSE. Intercepted in the
  // CAPTURE phase at the window so it lands before the list rows' own click listeners: tapping
  // "away" to dismiss used to fall through onto the drive row underneath and open that drive.
  // (Click, not pointerdown — a scroll gesture must not count as tapping away, and only a real
  // tap produces a click.)
  function onOutsideClick(e) {
    if (root?.contains(e.target)) return
    e.stopPropagation()
    e.preventDefault()
    close()
  }
  $effect(() => {
    if (!expanded) return
    window.addEventListener('click', onOutsideClick, true)
    return () => window.removeEventListener('click', onOutsideClick, true)
  })

  // Hardware/browser BACK gets out of search first before it does anything else —
  // registered as an overlay while expanded.
  $effect(() => {
    if (!expanded) return
    return pushOverlay(close)
  })
</script>

{#if expanded}
  <div class="sf" bind:this={root}>
    <svg class="sf-ic" viewBox="0 0 18 18" width="16" height="16" aria-hidden="true"
         fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
      <circle cx="8" cy="8" r="5" /><line x1="12" y1="12" x2="16" y2="16" />
    </svg>
    <input bind:this={input} class="sf-in" type="search" bind:value {placeholder}
           aria-label={ariaLabel} autocomplete="off" spellcheck="false"
           onkeydown={onkey} />
    <!-- always there, pinned to the right edge: the way out of search is a visible control,
         not a guess about where "outside" is -->
    <button class="sf-x" title="Close search" aria-label="Close search" onclick={close}>✕</button>
  </div>
{:else}
  <button class="sf-btn" title={ariaLabel} aria-label={ariaLabel} onclick={open}>
    <svg viewBox="0 0 18 18" width="19" height="19" aria-hidden="true"
         fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
      <circle cx="8" cy="8" r="5" /><line x1="12" y1="12" x2="16" y2="16" />
    </svg>
  </button>
{/if}

<style>
  /* collapsed: a plain square icon button matching the row's other icon controls */
  .sf-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 38px;
    height: 38px;
    border: 1px solid transparent;
    background: var(--surface-3);
    color: var(--text-dim);
    border-radius: var(--r-sm);
    cursor: pointer;
  }
  .sf-btn:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }

  /* expanded: grows sideways out of the icon, but only so far — it takes the row's slack up to
     `max-width` and no further, then parks against the right edge (`margin-left: auto`) rather
     than stretching the full width of the row. A search box that swallows the whole toolbar is
     louder than the search it's running. */
  .sf {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1 1 130px;
    min-width: 130px;
    max-width: 240px;
    margin-left: auto;
    height: 38px;
    padding: 0 4px 0 11px;
    border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--border));
    background: var(--surface-2);
    border-radius: var(--r-sm);
  }
  .sf-ic {
    flex: none;
    color: var(--text-mut);
  }
  .sf-in {
    flex: 1;
    min-width: 0;
    height: 100%;
    border: 0;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: var(--fs-14);
  }
  .sf-in:focus {
    outline: none;
  }
  .sf-in::placeholder {
    color: var(--text-mut);
  }
  /* the close button: a real 30px tap target sitting flush against the field's right edge */
  .sf-x {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: var(--text-mut);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
  }
  .sf-x:hover {
    color: var(--text);
    background: var(--surface-3);
  }
</style>
