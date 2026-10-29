<script>
  // A compact, native-feeling dropdown: a small button showing the current choice, tapping
  // opens a menu of options below it. Replaces the heavier full-screen "display options"
  // sheet for plain range/sort/vehicle pickers. The caller owns the value + persistence;
  // this is just the trigger + menu. Closes on outside press, Escape, or hardware BACK.
  //
  // Pass an `icon` snippet to render an icon-only square trigger (no label/caret) — used for
  // the vehicle filter, where a vehicle glyph is clearer than the selected name. The button
  // lights up (accent) whenever a non-first option is chosen, so "a filter is on" still reads.
  import { pushOverlay } from '../lib/backstack.js'

  let { value, options = [], onchange = null, ariaLabel = '', align = 'right', icon = null } = $props()

  let open = $state(false)
  let root

  let current = $derived(options.find((o) => o.value === value)?.label || '')
  // icon-only trigger is "active" when a specific (non-first) option is picked
  let active = $derived(!!icon && options.length > 0 && value !== options[0].value)

  function pick(v) {
    open = false
    onchange?.(v)
  }
  // Hardware/browser BACK closes the menu (registers as an overlay while open).
  $effect(() => {
    if (open) return pushOverlay(() => (open = false))
  })
  // Close when a press lands outside, or on Escape. Capture-phase so it fires before the
  // row/list handlers underneath (Svelte delegates to the root), and only while open.
  $effect(() => {
    if (!open) return
    const onDown = (e) => { if (root && !root.contains(e.target)) open = false }
    const onKey = (e) => { if (e.key === 'Escape') open = false }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  })
</script>

<div class="dd" class:left={align === 'left'} bind:this={root}>
  {#if icon}
    <button class="dd-ic" class:on={active} aria-haspopup="listbox" aria-expanded={open}
            aria-label={ariaLabel} title={ariaLabel} onclick={() => (open = !open)}>
      {@render icon()}
    </button>
  {:else}
    <button class="dd-btn" aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel}
            onclick={() => (open = !open)}>
      <span class="dd-cur">{current}</span>
      <span class="dd-car" class:up={open} aria-hidden="true">▾</span>
    </button>
  {/if}
  {#if open}
    <div class="dd-menu" role="listbox">
      {#each options as o}
        <button class="dd-item" class:on={o.value === value} role="option"
                aria-selected={o.value === value} onclick={() => pick(o.value)}>
          <span class="dd-tick" aria-hidden="true">{o.value === value ? '✓' : ''}</span>{o.label}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .dd {
    position: relative;
    display: inline-flex;
    flex: none;
  }
  .dd-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 32px;
    padding: 0 9px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-dim);
    border-radius: var(--r-sm);
    font: inherit;
    font-size: var(--fs-12);
    font-weight: var(--fw-medium);
    cursor: pointer;
    white-space: nowrap;
  }
  .dd-btn:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .dd-car {
    color: var(--text-mut);
    font-size: 9px;
    transition: transform 0.12s ease;
  }
  .dd-car.up {
    transform: rotate(180deg);
  }

  /* icon-only trigger — a square button matching the rest of the filter row */
  .dd-ic {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 38px;
    height: 38px;
    border: 1px solid transparent;
    background: var(--surface-3);
    color: var(--text-dim);
    border-radius: var(--r-sm);
    cursor: pointer;
  }
  .dd-ic:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .dd-ic.on {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
    background: var(--accent-soft);
  }

  .dd-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 40;
    min-width: 100%;
    display: flex;
    flex-direction: column;
    padding: 4px;
    max-height: 260px;
    overflow-y: auto;
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-sm);
    box-shadow: var(--sh-md, 0 6px 20px rgba(0, 0, 0, 0.18));
  }
  .dd.left .dd-menu {
    right: auto;
    left: 0;
  }
  .dd-item {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 36px;
    padding: 6px 10px 6px 4px;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    border-radius: var(--r-sm);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
    text-align: left;
    white-space: nowrap;
  }
  .dd-item:hover {
    background: var(--accent-soft);
    color: var(--text);
  }
  .dd-item.on {
    color: var(--text);
  }
  .dd-tick {
    width: 14px;
    flex: none;
    text-align: center;
    color: var(--accent);
    font-size: var(--fs-12);
  }
</style>
