<script>
  // A pop-up that opens WHERE YOU TOUCHED.
  //
  // Modal.svelte is the right shape for something that acts on the whole page, or is a real form
  // (the manual-drive editor, a confirm). It is the wrong shape for editing one small thing you
  // are pointing at: you tap a label at the top of the drive card, the answer to your tap appears
  // in the middle of the phone, and your eye has to leave the label to find out what happened —
  // then travel back to check it landed on the right one. Anchoring the pop-up to its trigger
  // keeps the edit and the thing being edited in one glance, and the little arrow says which
  // one you're editing, which matters a lot when there are two endpoint chips side by side.
  //
  // Same furniture as Modal otherwise: portalled to <body> (so a `fixed` layer means the
  // viewport, even when opened from inside a transformed Modal), scroll locked behind it, focus
  // trapped in it, and registered with the back stack so hardware BACK / Escape pops THIS layer
  // and nothing else.
  import { pushOverlay } from '../lib/backstack.js'
  import { lockScroll } from '../lib/scrolllock.js'
  import { focustrap } from '../lib/focustrap.js'
  import { softly } from '../lib/motion.js'
  import { scale } from 'svelte/transition'
  import Icon from './Icon.svelte'

  let {
    anchor = null, // the element the pop-up belongs to — it opens against this
    title = null,
    width = 300, // preferred width; shrinks on a narrow phone
    onclose = null,
    children,
  } = $props()

  let box = $state(null)
  // `up` = the card sits ABOVE the anchor (no room below); `ax` = where the arrow points, in px
  // from the card's left edge. Rendered invisible on the first frame until it's measured, so it
  // can't flash at 0,0.
  let pos = $state(null)

  const M = 8 // keep this far off every viewport edge
  const GAP = 10 // anchor → card, the space the arrow lives in

  function place() {
    if (!box) return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const bw = box.offsetWidth
    const bh = box.offsetHeight // already capped by max-height in CSS

    // No anchor (a caller that opened this from somewhere with nothing to point at) → centre it
    // and drop the arrow. The card is `visibility: hidden` until it's placed, so the alternative
    // to this branch is an invisible dialog that has trapped focus — a far worse failure than a
    // pop-up that merely isn't pointing at anything.
    if (!anchor) {
      pos = { top: Math.max(M, (vh - bh) / 2), left: Math.max(M, (vw - bw) / 2), up: false, ax: null }
      return
    }

    const a = anchor.getBoundingClientRect()

    // Below the anchor by default — that's where a phone thumb isn't. Flip above only when
    // below genuinely doesn't fit AND above fits better (a chip near the bottom of the screen).
    const roomBelow = vh - a.bottom - GAP - M
    const roomAbove = a.top - GAP - M
    const up = bh > roomBelow && roomAbove > roomBelow
    const top = up
      ? Math.max(M, a.top - GAP - bh)
      : Math.max(M, Math.min(a.bottom + GAP, vh - M - bh))

    // Centred on the anchor, then clamped into the viewport — so a chip at the screen's edge
    // still gets a fully-visible card, and the arrow (not the card) is what shifts to keep
    // pointing at it.
    const bwc = Math.min(bw, vw - 2 * M)
    const left = Math.max(M, Math.min(a.left + a.width / 2 - bwc / 2, vw - M - bwc))
    const ax = Math.max(18, Math.min(a.left + a.width / 2 - left, bwc - 18))

    pos = { top, left, up, ax }
  }

  // Measure once mounted (after the scroll lock has settled the layout), then keep up with
  // anything that moves it: the viewport resizing, the phone keyboard opening, or the card's own
  // content growing (the note field appears the moment a tag is picked).
  $effect(() => {
    place()
    const ro = new ResizeObserver(place)
    if (box) ro.observe(box)
    addEventListener('resize', place)
    addEventListener('orientationchange', place)
    return () => {
      ro.disconnect()
      removeEventListener('resize', place)
      removeEventListener('orientationchange', place)
    }
  })

  const close = () => onclose?.()
  $effect(() => pushOverlay(close))
  $effect(() => lockScroll())

  function portal(node) {
    document.body.appendChild(node)
    return { destroy: () => node.remove() }
  }

  const popT = softly(scale, { start: 0.95, opacity: 0, duration: 140 })
</script>

<div use:portal>
  <!-- A dimmed scrim would be a lie: this pop-up is a small edit to one thing, not a mode you
       have entered. It stays clear, and catches the tap that dismisses it. -->
  <div class="pop-scrim" onclick={close} role="presentation"></div>

  <div
    class="pop"
    class:up={pos?.up}
    class:ready={!!pos}
    role="dialog"
    aria-modal="true"
    aria-label={title || 'Options'}
    bind:this={box}
    use:focustrap
    transition:popT
    style:width="min({width}px, calc(100vw - {2 * M}px))"
    style:top={pos ? `${pos.top}px` : '0'}
    style:left={pos ? `${pos.left}px` : '0'}
    style:--ax={pos?.ax != null ? `${pos.ax}px` : '50%'}
  >
    {#if pos?.ax != null}<span class="pop-arrow" aria-hidden="true"></span>{/if}
    {#if title}
      <div class="pop-head">
        <h3>{title}</h3>
        <button class="pop-x" onclick={close} aria-label="Close">
          <Icon name="close" size={15} />
        </button>
      </div>
    {/if}
    <div class="pop-body">
      {@render children?.()}
    </div>
  </div>
</div>

<style>
  /* Above a Modal (201) and its scrim, since a pop-up is always the newest layer — the same
     tier Modal's `over` takes. Still below UndoBar (1500) and Toasts (2000). */
  .pop-scrim {
    position: fixed;
    inset: 0;
    z-index: 300;
  }
  .pop {
    position: fixed;
    z-index: 301;
    max-height: min(70vh, 520px);
    overflow-y: auto;
    overscroll-behavior: contain;
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: var(--sh-lg);
    padding: var(--sp-3);
    /* invisible until measured, so it can't flash at the top-left corner */
    visibility: hidden;
    /* grow out of the arrow, i.e. out of the thing you touched */
    transform-origin: var(--ax) 0;
  }
  .pop.up {
    transform-origin: var(--ax) 100%;
  }
  .pop.ready {
    visibility: visible;
  }

  /* the arrow: a rotated square tucked under the card's edge, carrying the two border sides
     that face out so the hairline runs unbroken around the whole shape */
  .pop-arrow {
    position: absolute;
    left: var(--ax);
    width: 12px;
    height: 12px;
    margin-left: -6px;
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    transform: rotate(45deg);
  }
  .pop:not(.up) .pop-arrow {
    top: -7px;
    border-right: 0;
    border-bottom: 0;
    border-top-left-radius: 3px;
  }
  .pop.up .pop-arrow {
    bottom: -7px;
    border-left: 0;
    border-top: 0;
    border-bottom-right-radius: 3px;
  }

  .pop-head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
  }
  .pop-head h3 {
    flex: 1 1 auto;
    min-width: 0;
    margin: 0;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text-dim);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .pop-x {
    flex: none;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    margin: -4px -4px -4px 0;
    border: 0;
    border-radius: var(--r-pill);
    background: none;
    color: var(--text-mut);
    cursor: pointer;
  }
  @media (hover: hover) {
    .pop-x:hover {
      color: var(--text);
      background: var(--surface-3);
    }
  }
  .pop-body {
    min-width: 0;
  }
</style>
