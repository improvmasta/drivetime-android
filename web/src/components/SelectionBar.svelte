<script>
  // Contextual multi-select action bar, shared verbatim by Drives and Mileage so the two
  // feel identical. It's one connected card pinned above the mobile tab bar: a persistent
  // action row (close · count · All · Merge · + Tag · ⋯) with the Tag and More panels
  // sliding UP from the same card (no separate pop-over sheet) so the options read as part
  // of the selection, not a modal on top of it.
  //
  // Exclude lives inside the Tag panel (it's just another way to classify a drive), and
  // "Clear" sits at the top of that panel and wipes both tag and exclusion — so clearing a
  // tag also un-excludes. The tag chips sit at the bottom (thumb-reachable) and can be
  // dragged into a remembered order (onreorder).
  import { fly, slide } from 'svelte/transition'
  import { flip } from 'svelte/animate'
  import { pushOverlay } from '../lib/backstack.js'
  import { softly } from '../lib/motion.js'
  import Icon from './Icon.svelte'

  // Reduced motion: the card and its panels cross-fade instead of travelling (lib/motion.js).
  const cardT = softly(fly, { y: 80, duration: 180 })
  const panelT = softly(slide, { duration: 160 })

  let {
    count = 0,
    total = 0,
    allSelected = false,
    tags = [], // already in the user's remembered order (orderedTags)
    showHidden = false,
    canMerge = false,
    onclose = null,
    onselectall = null,
    onmerge = null, // omit → no Merge button
    ontag = null, // (tagId | null) → apply / clear tag; omit → no Tag button
    onexclude = null,
    onhide = null,
    onunhide = null,
    ondelete = null,
    onclear = null, // reset classification (clear tag + include)
    onreorder = null, // (ids[]) → persist a new tag order
  } = $props()

  let mode = $state(null) // null | 'tag' | 'more' — which panel is slid up
  const toggle = (m) => (mode = mode === m ? null : m)
  const collapse = () => (mode = null)

  // hardware/browser BACK closes an open panel first (before it exits selection)
  $effect(() => {
    if (mode) return pushOverlay(collapse)
  })

  // run an action then close the panel
  const run = (fn, arg) => {
    fn?.(arg)
    collapse()
  }

  // ---- tag chips: tap = apply · press-and-hold = pick up and reorder ----
  // A chip is both a tap target (apply the tag) and, on a press-and-hold, a drag
  // handle. A quick tap classifies; holding lifts the chip so it floats under the
  // finger while the rest of the grid realigns live (animate:flip) around the gap it
  // leaves. Dropping commits the new order. `order` is our local, reorder-able view of
  // the tags; it re-syncs from the prop whenever we're not mid-drag.
  let order = $state([...tags])
  $effect(() => {
    // re-sync from the prop whenever the tag list changes, except mid-drag (when
    // `order` is our own reorder-in-progress and the prop must not clobber it)
    if (dragId == null) order = [...tags]
  })

  const HOLD_MS = 260 // press this long → pick the chip up (vs a tap)
  const SLOP = 8 // finger travel before the hold arms counts as a scroll, not a hold

  let dragId = $state(null) // chip currently lifted (null = none)
  let ghost = $state(null) // { name, color } floating copy shown under the finger
  let gx = $state(0)
  let gy = $state(0) // floating-copy position (viewport coords)
  let holdTimer = null
  let sx = 0
  let sy = 0
  let armed = null // { id, name, color, pointerId } — pressed, hold not yet fired

  function chipDown(e, t) {
    if (e.button != null && e.button > 0) return
    armed = { id: t.id, name: t.name, color: t.color, pointerId: e.pointerId }
    sx = gx = e.clientX
    sy = gy = e.clientY
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId)
    } catch (err) {}
    clearTimeout(holdTimer)
    holdTimer = setTimeout(() => {
      holdTimer = null
      if (!armed) return
      // lift it: the chip in the grid becomes a placeholder, a floating copy follows
      dragId = armed.id
      ghost = { name: armed.name, color: armed.color }
      try {
        navigator.vibrate?.(14)
      } catch (err) {}
    }, HOLD_MS)
  }

  function chipMove(e) {
    if (dragId != null) {
      // dragging: float the copy and let the finger's target chip pull the gap over
      gx = e.clientX
      gy = e.clientY
      const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-tagid]')
      const overId = over ? Number(over.dataset.tagid) : null
      if (overId != null && overId !== dragId) {
        const from = order.findIndex((x) => x.id === dragId)
        const to = order.findIndex((x) => x.id === overId)
        if (from >= 0 && to >= 0) {
          const next = [...order]
          next.splice(to, 0, next.splice(from, 1)[0])
          order = next
        }
      }
      return
    }
    // not yet lifted: a real move before the hold fires means the user is scrolling —
    // disarm so it neither taps nor drags.
    if (armed && (Math.abs(e.clientX - sx) > SLOP || Math.abs(e.clientY - sy) > SLOP)) {
      clearTimeout(holdTimer)
      holdTimer = null
      armed = null
    }
  }

  function chipUp(e) {
    clearTimeout(holdTimer)
    holdTimer = null
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId)
    } catch (err) {}
    if (dragId != null) {
      onreorder?.(order.map((x) => x.id)) // commit the new order
      dragId = null
      ghost = null
      armed = null
      return
    }
    const tapId = armed?.id
    armed = null
    if (tapId != null) run(ontag, tapId) // a clean tap → apply the tag
  }
</script>

<div class="selwrap">
  <!-- transparent tap-catcher: an outside tap collapses the panel without a modal dim -->
  {#if mode}
    <button class="dismiss" aria-label="Close" onclick={collapse}></button>
  {/if}

  <div class="selcard" transition:cardT>
    {#if mode === 'tag'}
      <div class="panel" transition:panelT>
        <!-- Clear sits at the top: it wipes the tag AND any exclusion (one reset) -->
        <button class="pact clear" onclick={() => run(onclear)}>
          <Icon name="undo" size={14} /> Clear tag
        </button>
        {#if onexclude}
          <button class="pact excl" onclick={() => run(onexclude)}>
            <Icon name="exclude" size={14} /> Exclude from log
          </button>
        {/if}
        <!-- the tags themselves, nearest the thumb; tap to apply, press-and-hold to reorder -->
        <div class="panel-tags">
          {#each order as t (t.id)}
            <button
              class="chip"
              class:placeholder={dragId === t.id}
              data-tagid={t.id}
              style="--pc:{t.color}"
              animate:flip={{ duration: 190 }}
              onpointerdown={(e) => chipDown(e, t)}
              onpointermove={chipMove}
              onpointerup={chipUp}
              onpointercancel={chipUp}
            >
              <span class="grip" aria-hidden="true">⋮⋮</span>
              <span class="dot"></span>{t.name}
            </button>
          {/each}
        </div>
      </div>
    {:else if mode === 'more'}
      <div class="panel" transition:panelT>
        <div class="panel-row col">
          {#if onhide}<button class="pact" onclick={() => run(onhide)}>Hide from list</button>{/if}
          {#if showHidden && onunhide}<button class="pact" onclick={() => run(onunhide)}>Unhide</button>{/if}
          {#if ondelete}<button class="pact danger" onclick={() => run(ondelete)}>Delete permanently</button>{/if}
        </div>
      </div>
    {/if}

    <div class="selbar-inner" role="toolbar" aria-label="Selection actions">
      <button class="sb-close" onclick={onclose} aria-label="Cancel selection">
        <Icon name="close" size={15} />
      </button>
      <span class="sb-count num">{count}</span>
      <button class="sb-all" class:on={allSelected} onclick={onselectall} disabled={!total} aria-pressed={allSelected}>
        <span class="box" aria-hidden="true">{allSelected ? '☑' : '☐'}</span>All
      </button>
      <span class="sb-spacer"></span>
      {#if onmerge}
        <button class="sb-act" disabled={!canMerge} onclick={onmerge}>
          <Icon name="merge" size={15} /> Merge
        </button>
      {/if}
      {#if ontag}
        <button class="sb-act tagbtn" class:on={mode === 'tag'} disabled={!count} onclick={() => toggle('tag')}>
          + Tag
          <svg class="chev" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 10l4-4 4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      {/if}
      <button class="sb-act moreicon" class:on={mode === 'more'} disabled={!count} onclick={() => toggle('more')} aria-label="More actions">
        <Icon name="more" size={17} stroke={2.4} />
      </button>
    </div>
  </div>

  <!-- the lifted chip, floating under the finger while the grid realigns behind it -->
  {#if ghost}
    <div class="chip-ghost" style="--pc:{ghost.color}; left:{gx}px; top:{gy}px" aria-hidden="true">
      <span class="dot"></span>{ghost.name}
    </div>
  {/if}
</div>

<style>
  .selwrap {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 70;
    padding: 0 var(--sp-5) max(var(--sp-3), env(safe-area-inset-bottom));
    pointer-events: none;
  }
  .dismiss {
    position: fixed;
    inset: 0;
    z-index: -1;
    background: none;
    border: 0;
    padding: 0;
    pointer-events: auto;
    cursor: default;
  }
  /* the one connected card: panel (optional, on top) + action row (bottom) */
  .selcard {
    max-width: var(--maxw);
    margin: 0 auto;
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: 0 8px 28px var(--shadow-color), 0 2px 8px var(--shadow-color);
    overflow: hidden;
    pointer-events: auto;
  }
  .selbar-inner {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-2) var(--sp-2) var(--sp-3);
  }
  .sb-close {
    flex: none;
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    background: none;
    border: 0;
    color: var(--text-dim);
    font-size: 16px;
    cursor: pointer;
  }
  .sb-close:hover {
    color: var(--text);
  }
  .sb-count {
    font-size: var(--fs-15);
    font-weight: var(--fw-bold);
    color: var(--text);
    min-width: 18px;
    text-align: center;
  }
  /* All → an obvious checkbox toggle, not a text link */
  .sb-all {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: 34px;
    padding: 6px 11px;
    background: var(--surface-3);
    border: 1px solid transparent;
    border-radius: var(--r-pill);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .sb-all .box {
    font-size: 14px;
    line-height: 1;
  }
  .sb-all:hover:not(:disabled) {
    border-color: var(--border-strong);
    color: var(--text);
  }
  .sb-all.on {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
  }
  .sb-all:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .sb-spacer {
    flex: 1 1 auto;
  }
  .sb-act {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: 36px;
    padding: 7px 13px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text-dim);
    border-radius: var(--r-sm);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    white-space: nowrap;
    cursor: pointer;
  }
  .sb-act:hover:not(:disabled) {
    color: var(--text);
    border-color: var(--border-strong);
  }
  .sb-act:disabled {
    opacity: 0.4;
    cursor: default;
  }
  /* + Tag: a normal action that clearly opens a panel (the chevron points to the slide-up) */
  .tagbtn .chev {
    width: 13px;
    height: 13px;
    flex: none;
    color: var(--text-mut);
    transition: transform var(--dur-fast) var(--ease);
  }
  .tagbtn.on .chev {
    transform: rotate(180deg);
  }
  .moreicon {
    font-size: 18px;
    line-height: 1;
    padding: 7px 12px;
  }
  .sb-act.on {
    border-color: var(--accent);
    color: var(--accent);
    background: var(--accent-soft);
  }
  .tagbtn.on .chev {
    color: var(--accent);
  }

  /* the slid-up panel — same surface as the bar, a hairline between them */
  .panel {
    border-bottom: 1px solid var(--border);
    padding: var(--sp-3);
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .panel-tags {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--sp-2);
    margin-top: 2px;
  }
  .chip {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    padding: 10px 12px;
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    background: var(--surface-3);
    color: var(--text);
    font-size: var(--fs-14);
    font-weight: var(--fw-medium);
    cursor: grab;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }
  .chip:hover {
    border-color: var(--border-strong);
  }
  /* the lifted chip's slot — a dashed gap the realigned chips flow around */
  .chip.placeholder {
    background: color-mix(in srgb, var(--accent) 8%, var(--surface-2));
    border-style: dashed;
    border-color: var(--accent);
    color: transparent;
  }
  .chip.placeholder .dot,
  .chip.placeholder .grip {
    opacity: 0;
  }
  /* the floating copy that tracks the finger during a hold-drag */
  .chip-ghost {
    position: fixed;
    z-index: 90;
    transform: translate(-50%, -50%) scale(1.06);
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border: 1px solid var(--accent);
    border-radius: var(--r-sm);
    background: var(--surface-1);
    color: var(--text);
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    box-shadow: var(--sh-lg);
    pointer-events: none;
    white-space: nowrap;
  }
  .chip-ghost .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--pc);
    flex: none;
  }
  .chip .grip {
    flex: none;
    color: var(--text-mut);
    font-size: 11px;
    letter-spacing: -2px;
    line-height: 1;
  }
  .chip .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--pc);
    flex: none;
  }
  .panel-row {
    display: flex;
    gap: var(--sp-2);
    flex-wrap: wrap;
  }
  .panel-row.col {
    flex-direction: column;
  }
  .pact {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: 44px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
  }
  .pact:hover {
    color: var(--text);
    border-color: var(--border-strong);
  }
  /* Clear + Exclude read as full-width rows above the tag grid */
  .pact.clear,
  .pact.excl {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    text-align: center;
  }
  .pact.excl {
    color: var(--text-dim);
  }
  .pact.excl:hover {
    border-color: var(--warn);
    color: var(--warn);
  }
  .pact.danger {
    color: var(--bad);
  }
  .pact.danger:hover {
    border-color: var(--bad);
    background: var(--bad-soft);
  }

  @media (max-width: 720px) {
    .selwrap {
      padding: 0 var(--sp-3) 0;
      bottom: calc(56px + env(safe-area-inset-bottom));
    }
    .sb-act {
      padding: 7px 11px;
    }
  }
</style>
