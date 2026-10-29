<script>
  // The notification centre: a DROPDOWN hanging off the bell that opened it.
  //
  // It used to be a full-width shade that flew 400px down from the top of the screen, with a
  // grab handle and a swipe-up to close — the Android notification shade, rebuilt inside the app.
  // Wrong idiom: it's a menu belonging to a button in our own header, and the long fly read as an
  // animation happening TO the page rather than a panel opening from the control you pressed. So
  // it now grows out of the bell's corner (transform-origin: top right) and closes the way every
  // menu does — tap outside, BACK, or Escape.
  import { fade, scale } from 'svelte/transition'
  import { push } from 'svelte-spa-router'
  import { pushOverlay } from '../lib/backstack.js'
  import {
    notices, markNoticesSeen, dismissNotice, dismissAllNotices, mergeNotice, applyNoticeTag,
    applyUsualTags, refreshNotices,
  } from '../lib/notify.js'
  import { openOemPage, dismissKillWarning } from '../lib/native.js'
  import { lockScroll } from '../lib/scrolllock.js'
  import EmptyState from './EmptyState.svelte'

  let { onclose = null } = $props()

  // BACK / Escape / browser-back close the topmost layer — this one, while it's mounted.
  $effect(() => pushOverlay(close))
  // Pin the page while the dropdown is open. A scrim stops clicks but not touch-drag scroll
  // chaining, so the app used to slide around underneath it.
  $effect(() => lockScroll())
  // Opening the centre is what "reading" the notices half means.
  $effect(() => { markNoticesSeen() })

  // Reduced-motion (Lindsay runs it ON): a menu still has to read as arriving, so keep a
  // transition — but degrade the growth to a plain cross-fade rather than killing it.
  const rm = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  const panelT = (node) =>
    rm ? fade(node, { duration: 140 }) : scale(node, { start: 0.94, opacity: 0, duration: 160 })

  function close() { onclose?.() }

  // Clear all → the feed empties, so there is nothing left to look at: close with it.
  async function clearAll() {
    close()
    await dismissAllNotices()
  }

  let attention = $derived($notices.filter((i) => i.actionable))
  let info = $derived($notices.filter((i) => !i.actionable))

  function go(item) {
    if (!item.route) return
    close()
    push(item.route)
  }

  /** Straight to the Notifications tab, not to Settings' front door — `?tab=` is the explicit
   *  destination Settings honours (views/Settings.svelte). */
  function openSettings() {
    close()
    push('/settings?tab=notifications')
  }

  // The primary action per kind. Merge/tag/apply all go through driveActions, so each already
  // toasts, queues when offline, and refreshes the drive views.
  async function primary(item) {
    if (item.kind === 'gas_stop') return mergeNotice(item)
    if (item.kind === 'apply_usual') { close(); return applyUsualTags() }
    if (item.kind === 'tracking_interrupted') {
      dismissKillWarning()
      openOemPage()
      return refreshNotices({ force: true })
    }
    return go(item)
  }

  // (The swipe-up-to-dismiss gesture is gone with the shade it belonged to. A dropdown is
  // dismissed by tapping outside it — which the scrim below already does — so the gesture was
  // both an extra thing to learn and a fight with the list's own scrolling.)

  // The caret that points back at the bell. Its x is MEASURED from the bell rather than hardcoded
  // as an inset from the panel's right edge, because the bell is not the rightmost header button:
  // the native shell hangs tracking + mode buttons beside it and the theme toggle after those, so
  // any fixed offset would point at the wrong control (or at nothing) depending on the build.
  let caretX = $state(null)
  $effect(() => {
    const b = document.querySelector('.hdr-btn.bell')?.getBoundingClientRect()
    if (b?.width) caretX = b.left + b.width / 2 - 5
  })
</script>

<div class="scrim" transition:fade={{ duration: 140 }} onclick={close} role="presentation"></div>
{#if caretX != null}
  <span class="caret" style="left: {caretX}px" transition:fade={{ duration: 140 }} aria-hidden="true"></span>
{/if}
<div class="panel" transition:panelT role="dialog" aria-modal="true" aria-label="Notifications">
  <!-- the menu's own header: what this is, and the one bulk decision it offers -->
  <div class="phead">
    <span class="ptitle">Notifications</span>
    {#if $notices.length}
      <button class="clear" onclick={clearAll}>Clear all</button>
    {/if}
  </div>

  <div class="list">
    {#if !$notices.length}
      <EmptyState icon="🔔" title="You're all caught up">
        Drives to tag, gas-stop splits and tracking notices show up here.
      </EmptyState>
    {:else}
      {#if attention.length}
        <div class="eyebrow">Needs attention</div>
        <ul class="rows">
          {#each attention as item (item.key)}
            <li class="row">
              <span class="ic" aria-hidden="true">{item.icon}</span>
              <div class="body">
                <div class="t">{item.title}</div>
                <div class="m">{item.meta}</div>
                <div class="acts">
                  <button class="act primary" onclick={() => primary(item)}>{item.primary}</button>
                  {#if item.secondary}
                    <button class="act" onclick={() => applyNoticeTag(item)}>{item.secondary.label}</button>
                  {:else if item.kind === 'gas_stop' || item.kind === 'apply_usual'}
                    <button class="act" onclick={() => go(item)}>View</button>
                  {/if}
                </div>
              </div>
              <button class="x" onclick={() => dismissNotice(item)} aria-label="Dismiss">✕</button>
            </li>
          {/each}
        </ul>
      {/if}

      {#if info.length}
        <div class="eyebrow">Notices</div>
        <ul class="rows">
          {#each info as item (item.key)}
            <li class="row quiet">
              <span class="ic" aria-hidden="true">{item.icon}</span>
              <div class="body">
                <div class="t">{item.title}</div>
                <div class="m">{item.meta}</div>
                {#if item.primary}
                  <div class="acts">
                    <button class="act" onclick={() => primary(item)}>{item.primary}</button>
                  </div>
                {/if}
              </div>
              <button class="x" onclick={() => dismissNotice(item)} aria-label="Dismiss">✕</button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </div>

  <!-- The way out to the switches that decide what lands in here. Deliberately in a FOOTER and
       shown unconditionally: the panel's one existing control ("Clear all") is hidden when the
       feed is empty, so an empty notification centre used to offer nothing at all — which is
       exactly when someone is most likely to be looking for "why am I not getting these?". -->
  <div class="pfoot">
    <button class="settings" onclick={openSettings}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"
           stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </svg>
      Notification settings
    </button>
  </div>
</div>

<style>
  /* The scrim covers the WHOLE viewport and sits above the header (z 50) and the tab bar (z 60).
     It used to start at `top: var(--header-h)` at z-index 48 — below both — to keep the header
     lit, which meant taps up there landed on the topbar instead of the scrim and the shade
     simply would not close. (Taps below it worked, which is exactly the "closes at the bottom,
     not at the top" behaviour.) The look is preserved without the dead zone: the tint is painted
     by a gradient with a hard stop at the header line, so the header still reads as unshaded
     while the element underneath it is still there to catch the tap.
     `touch-action: none` keeps a drag on the scrim from chaining its scroll into the page. */
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 100;
    touch-action: none;
    background: linear-gradient(
      to bottom,
      transparent 0,
      transparent var(--header-h, 56px),
      color-mix(in srgb, var(--text) 42%, transparent) var(--header-h, 56px)
    );
  }
  /* A DROPDOWN, at every width — it hangs off the right edge of the header's action row, where
     the bell is, and grows out of that corner. (The old full-bleed shade spanned the whole
     --maxw column and flew in from off-screen, which is why it read as a page-level event rather
     than as this button's menu.) The right offset is the same expression the header's own column
     uses, so the panel's right edge lines up with the bell's. */
  .panel {
    position: fixed;
    top: calc(var(--header-h, 56px) + 6px);
    right: max(var(--sp-3), calc(50vw - var(--maxw) / 2));
    z-index: 101;
    width: min(380px, calc(100vw - 2 * var(--sp-3)));
    max-height: min(70dvh, 560px);
    display: flex;
    flex-direction: column;
    padding: var(--sp-2) var(--sp-3) var(--sp-3);
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: 0 16px 44px var(--shadow-color);
    /* grow from the bell's corner, not from the middle of the box */
    transform-origin: 100% 0;
  }
  /* the little arrow aiming back at the bell — the thing that makes this read as "that button's
     menu" rather than "a card that appeared". Fixed-positioned and placed by the measured bell
     centre (see the script), so it points at the bell wherever the header put it. Its top is the
     same expression as the panel's, so the two always meet. */
  .caret {
    position: fixed;
    top: calc(var(--header-h, 56px) + 1px);
    z-index: 102;
    width: 10px;
    height: 10px;
    background: var(--surface-1);
    border-left: 1px solid var(--border-strong);
    border-top: 1px solid var(--border-strong);
    transform: rotate(45deg);
  }
  /* the menu header: title left, the bulk action right */
  .phead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    padding: 4px 4px 8px;
    flex: none;
  }
  .ptitle {
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text);
  }
  .clear {
    padding: 4px 8px;
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: var(--accent);
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
  }
  /* The footer link. `flex: none` like .phead — the list between them is the only thing that
     scrolls, so the way out stays put while the feed moves under it. */
  .pfoot {
    flex: none;
    padding-top: 6px;
    margin-top: 2px;
    border-top: 1px solid var(--border);
  }
  .settings {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    min-height: 36px;
    padding: 6px 8px;
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
  }
  .settings:hover {
    background: var(--surface-2);
    color: var(--text);
  }
  .clear:hover {
    background: var(--accent-soft);
  }
  /* the list scrolls, not the panel — so the header stays put however long the feed gets */
  .list {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
  }

  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .row {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-3);
    padding: var(--sp-3);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
  }
  .row.quiet {
    background: transparent;
  }
  .ic {
    flex: none;
    font-size: var(--fs-16);
    line-height: 1.3;
  }
  .body {
    flex: 1;
    min-width: 0;
  }
  .t {
    color: var(--text);
    font-weight: var(--fw-semibold);
  }
  /* The endpoint/meta line ("Home -> Depot, 12.3 mi") is DATA, not a caption — the token
     contract in tokens.css puts data columns in --text-dim and reserves --text-mut for
     timestamps and units. It was in --text-mut, which scored 2.95:1 on this surface: below even
     the 3:1 large-text floor, so the title read fine and the line under it did not. --text-dim
     clears 4.5:1 here. */
  .m {
    color: var(--text-dim);
    font-size: var(--fs-13);
    margin-top: 2px;
    overflow-wrap: anywhere;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
  .act {
    padding: 5px 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-sm);
    background: var(--surface-3);
    color: var(--text);
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
  }
  .act:hover {
    border-color: var(--accent);
  }
  .act.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-contrast);
  }
  /* the dismiss control has to be findable before it can be pressed — it was 2.95:1 too */
  .x {
    flex: none;
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text-dim);
    font-size: var(--fs-14);
    cursor: pointer;
  }
  .x:hover {
    color: var(--text);
    background: var(--surface-3);
  }
</style>
