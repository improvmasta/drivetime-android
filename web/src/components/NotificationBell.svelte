<script>
  // The header bell + its badge. The badge counts ACTIONABLE items only (noticeCount) — a
  // coverage gap is worth reading, not worth a red dot nagging you to do something about it.
  //
  // The .hdr-btn rules are duplicated here rather than inherited: Svelte scopes <style> to the
  // component, so App.svelte's .hdr-btn cannot reach this markup. ThemeToggle/ConnectionPill
  // carry their own copies for the same reason.
  import { noticeCount, notices } from '../lib/notify.js'

  let { onclick = null, open = false } = $props()

  // An empty feed means the bell has nothing to open — so it isn't there. A permanent bell that
  // only ever says "you're all caught up" is a control that lies about having something behind
  // it. It reappears the moment anything does. (`notices`, not `noticeCount`: the badge counts
  // ACTIONABLE items only, but a plain notice is still worth a bell to read it from.)
</script>

{#if $notices.length > 0 || open}
  <button
    class="hdr-btn bell"
    class:on={open}
    class:has={$noticeCount > 0}
    {onclick}
    aria-label={$noticeCount > 0
      ? `Notifications — ${$noticeCount} need attention`
      : 'Notifications'}
    title="Notifications"
  >
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6v-5a6 6 0 0 0-5-5.91V4a1 1 0 0 0-2 0v1.09A6 6 0 0 0 6 11v5l-1.7 1.7a1 1 0 0 0 .7 1.3h14a1 1 0 0 0 .7-1.7z" />
    </svg>
    {#if $noticeCount > 0}
      <span class="count">{$noticeCount > 9 ? '9+' : $noticeCount}</span>
    {/if}
  </button>
{/if}

<style>
  .hdr-btn {
    position: relative;
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    flex: none;
    padding: 0;
    border: 1px solid var(--border);
    background: var(--surface-3);
    border-radius: var(--r-md);
    color: var(--text-dim);
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease),
      border-color var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
  }
  .hdr-btn svg {
    width: 20px;
    height: 20px;
    fill: currentColor;
    display: block;
  }
  .hdr-btn:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 10%, var(--surface-3));
    border-color: var(--border-strong);
  }
  .hdr-btn:active {
    transform: scale(0.95);
  }
  /* something is waiting on you → accent, like the manual-mode control */
  .hdr-btn.has {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }
  /* panel open → hold the pressed state so the bell reads as the thing that opened it */
  .hdr-btn.on {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 18%, var(--surface-3));
    border-color: var(--border-strong);
  }
  .count {
    position: absolute;
    top: -5px;
    right: -5px;
    min-width: 17px;
    height: 17px;
    padding: 0 4px;
    display: grid;
    place-items: center;
    box-sizing: border-box;
    /* a REAL pill: the global --r-pill is the 8px squircle of the instrument theme, which on a
       17px badge reads as a rounded square, not a count. */
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-contrast);
    font-size: 10px;
    font-weight: var(--fw-bold);
    font-variant-numeric: tabular-nums;
    line-height: 1;
    border: 1.5px solid var(--surface-1);
  }
</style>
