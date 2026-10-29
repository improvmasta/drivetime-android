<script>
  // The "display options" control shared by Drives + Mileage: a single icon button that
  // opens a compact dropdown anchored under it (range · sort · show-hidden). No text on the
  // trigger — it's a sliders glyph sized to match the other icon controls in the filter row.
  // The caller owns the values + persistence (lib/prefs); this is just the trigger + picker.
  // `extra` lets a view drop custom controls (e.g. a From/To range) into the menu.
  // When `onhidden` is supplied the menu also gains a "show hidden" toggle (Drives).
  import Switch from './Switch.svelte'
  import { pushOverlay } from '../lib/backstack.js'

  let {
    range,
    rangeOptions = [],
    onrange = null,
    sort,
    sortOptions = [],
    onsort = null,
    rangeLabel = 'Show',
    hidden = false,
    onhidden = null,
    hiddenLabel = 'Show hidden',
    extra = null,
    align = 'left',
  } = $props()

  let open = $state(false)
  let root

  // the show-hidden toggle is the one genuinely-optional filter (range/sort always hold a
  // value), so it's what lights the trigger — a cue that hidden drives are in the list.
  let active = $derived(!!onhidden && hidden)

  // native BACK / browser back closes the menu (registers as an overlay while open)
  $effect(() => {
    if (open) return pushOverlay(() => (open = false))
  })
  // outside press / Escape close it too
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

<div class="do" class:left={align === 'left'} bind:this={root}>
  <button class="do-btn" class:on={active} onclick={() => (open = !open)}
          aria-haspopup="dialog" aria-expanded={open} title="Display options" aria-label="Display options">
    <svg viewBox="0 0 20 20" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
      <line x1="3" y1="6" x2="17" y2="6" /><circle cx="8" cy="6" r="2.1" fill="var(--surface-2)" />
      <line x1="3" y1="14" x2="17" y2="14" /><circle cx="13" cy="14" r="2.1" fill="var(--surface-2)" />
    </svg>
  </button>

  {#if open}
    <div class="do-menu" role="dialog" aria-label="Display options">
      <div class="do-group">
        <span class="do-glabel">{rangeLabel}</span>
        <div class="do-opts">
          {#each rangeOptions as o}
            <button class="do-opt" class:on={range === o.value} onclick={() => onrange?.(o.value)}>
              <span class="do-tick" aria-hidden="true">{range === o.value ? '✓' : ''}</span>{o.label}
            </button>
          {/each}
        </div>
      </div>

      {#if extra}
        <div class="do-extra">{@render extra()}</div>
      {/if}

      {#if sortOptions.length}
        <div class="do-group">
          <span class="do-glabel">Sort</span>
          <div class="do-opts">
            {#each sortOptions as o}
              <button class="do-opt" class:on={sort === o.value} onclick={() => onsort?.(o.value)}>
                <span class="do-tick" aria-hidden="true">{sort === o.value ? '✓' : ''}</span>{o.label}
              </button>
            {/each}
          </div>
        </div>
      {/if}

      {#if onhidden}
        <div class="do-toggle">
          <button class="do-tlabel" onclick={() => onhidden(!hidden)}>{hiddenLabel}</button>
          <Switch on={hidden} label={hiddenLabel} onchange={(v) => onhidden(v)} />
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .do {
    position: relative;
    display: inline-flex;
    flex: none;
  }
  /* the trigger — a square icon button, sized with the rest of the filter row */
  .do-btn {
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
  .do-btn:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .do-btn.on {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
    background: var(--accent-soft);
  }

  .do-menu {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 40;
    width: 232px;
    max-width: 78vw;
    padding: 10px;
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: var(--sh-md, 0 6px 20px rgba(0, 0, 0, 0.18));
  }
  .do.left .do-menu {
    right: auto;
    left: 0;
  }

  .do-group {
    margin-bottom: var(--sp-2);
  }
  .do-glabel {
    display: block;
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-mut);
    margin-bottom: 4px;
  }
  .do-opts {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .do-opt {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 36px;
    padding: 6px 8px 6px 4px;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    border-radius: var(--r-sm);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
    text-align: left;
  }
  .do-opt:hover {
    background: var(--accent-soft);
    color: var(--text);
  }
  .do-opt.on {
    color: var(--text);
  }
  .do-tick {
    width: 14px;
    flex: none;
    text-align: center;
    color: var(--accent);
    font-size: var(--fs-12);
  }
  .do-extra {
    margin-bottom: var(--sp-2);
  }
  /* the hidden toggle: a full-width row (label + Switch) so it reads like the groups above */
  .do-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    min-height: 40px;
    margin-top: 2px;
    padding: 4px 8px;
    border-top: 1px solid var(--border);
  }
  .do-tlabel {
    flex: 1;
    border: 0;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    text-align: left;
    cursor: pointer;
  }
</style>
