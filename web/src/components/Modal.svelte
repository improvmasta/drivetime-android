<script>
  // Centered dialog box over the dimmed page — the surface Mileage's Tags & Export pop-ups
  // sit in. Deliberately thin: it reuses the global `.scrim`, the shared `Tabs` strip, and
  // the app's tokens, and (like Settings) rescopes --r-pill to a REAL pill so the switches,
  // segmented controls and tab strip inside read the way they do on the Settings screen.
  // Closes on scrim tap and via the shared back stack (BACK/Escape pop the topmost layer).
  import { pushOverlay } from '../lib/backstack.js'
  import { lockScroll } from '../lib/scrolllock.js'
  import { focustrap } from '../lib/focustrap.js'
  import Tabs from './Tabs.svelte'

  // `head` is a snippet pinned under the title, above the scrolling body — for a dialog whose
  // primary action belongs at the top (Export) rather than at the end of a long scroll.
  // `wide` — a roomier box for a dialog that is a real FORM rather than a short choice (the
  // manual-drive editor pairs its fields two-up: date+start, end+duration, tag+vehicle). Still
  // capped to the viewport, so on a phone it is exactly the same width it always was.
  // `narrow` — the other end: a confirm is one sentence and two buttons, and stretching that
  // across 560px reads as a form with nothing in it.
  // `over` — this dialog was opened FROM another one (a delete confirm inside the edit form, the
  // tag editor inside the Tags pop-up), so it must sit above its opener AND dim it. See the
  // layering note in the styles below.
  let {
    title = null, tabs = null, active = $bindable(null), onclose = null, children,
    head = null, foot = null, wide = false, narrow = false, over = false,
  } = $props()

  function close() { onclose?.() }
  $effect(() => pushOverlay(close))
  // The scrim swallows clicks but not touch-drag scroll chaining — the page scrolled behind
  // every popup in the app. lockScroll is refcounted, so a dialog opened over another keeps it held.
  $effect(() => lockScroll())

  // A dialog is viewport furniture, but it can be opened from inside another dialog. This box is
  // `transform`ed, which makes it the containing block for `position: fixed` descendants, and it
  // clips (`overflow: hidden`) — so a nested dialog rendered in place gets measured against its
  // opener's box and has its edges sliced off. Move the layer to <body> on mount so `fixed`
  // always means the viewport, wherever the dialog was opened from. (Popover portals for the
  // same reason; scrolllock's refcount and the backstack's LIFO both already expect nesting.)
  function portal(node) {
    document.body.appendChild(node)
    return { destroy: () => node.remove() }
  }
</script>

<div use:portal>
<div class="scrim" class:over onclick={close} role="presentation"></div>
<!-- focustrap: Tab stays inside the dialog while it's open, and focus returns to whatever
     opened it on close — the page behind the scrim can't be reached by mouse, so it must not
     be reachable by keyboard either. -->
<div class="modal" class:wide class:narrow class:over role="dialog" aria-modal="true" aria-label={title || 'Dialog'} use:focustrap>
  <header class="mhead" class:has-head={!!head}>
    <div class="mtop">
      <h3>{title}</h3>
      <button class="mx" onclick={close} aria-label="Close">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
             stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>
    {#if tabs}<Tabs {tabs} bind:value={active} />{/if}
    {#if head}<div class="mact">{@render head()}</div>{/if}
  </header>

  <div class="mbody">{@render children?.()}</div>

  {#if foot}<footer class="mfoot">{@render foot()}</footer>{/if}
</div>
</div>

<style>
  /* Settings breaks with the global squared instrument theme for exactly this reason: a
     round switch knob inside an 8px squircle track reads as "a circle in a squircle".
     These boxes host the same controls, so they take the same exception. */
  .modal {
    --r-pill: 999px;

    position: fixed;
    z-index: 201;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    width: min(560px, calc(100vw - 2 * var(--sp-3)));
    max-height: min(86vh, calc(100vh - 2 * var(--sp-4)));
    display: flex;
    flex-direction: column;
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: var(--sh-lg);
    overflow: hidden;
    animation: modal-pop var(--dur) var(--ease);
  }
  /* Only the desktop cap moves — the phone is already viewport-bound, so these are a no-op there. */
  .modal.wide { width: min(680px, calc(100vw - 2 * var(--sp-3))); }
  .modal.narrow { width: min(420px, calc(100vw - 2 * var(--sp-3))); }

  /* Two layers, not N. A dialog opened from another one takes the higher tier so it covers its
     opener AND its opener's scrim — a nested box at the same z would still show through an
     undimmed parent, which reads as "both are live". Two tiers is all the app nests visibly
     (page → dialog → confirm); a third confirm-over-editor lands on this same tier and wins on
     DOM order, because it is portalled later. Both stay below UndoBar (1500) and Toasts (2000). */
  .scrim.over { z-index: 300; }
  .modal.over { z-index: 301; }
  .mhead {
    flex: none;
    padding: var(--sp-4) var(--sp-4) 0;
  }
  .mtop {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    margin-bottom: var(--sp-3);
  }
  /* A pop-up is a moment, not a sub-section — its title carries the weight of a page header
     (h2's step on the ladder) rather than the h3 default it inherits from the markup. */
  .mtop h3 {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-20);
    letter-spacing: -0.01em;
  }
  .mx {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    margin-right: -4px;
    border: 0;
    border-radius: var(--r-pill);
    background: var(--surface-3);
    color: var(--text-dim);
    cursor: pointer;
  }
  .mx:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 12%, var(--surface-3));
  }
  /* the pinned action bar, and the hairline that tells you the body scrolls under it */
  .mact { padding-bottom: var(--sp-3); }
  .mhead.has-head { border-bottom: 1px solid var(--border); }
  .mhead.has-head + .mbody { padding-top: var(--sp-3); }

  .mbody {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 0 var(--sp-4) var(--sp-4);
    -webkit-overflow-scrolling: touch;
  }
  .mfoot {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4) calc(var(--sp-3) + env(safe-area-inset-bottom));
    border-top: 1px solid var(--border);
    background: var(--surface-1);
  }
  @keyframes modal-pop {
    from { transform: translate(-50%, -47%); opacity: 0; }
  }
</style>
