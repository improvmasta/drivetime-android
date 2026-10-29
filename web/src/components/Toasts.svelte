<script>
  import { toasts } from '../lib/stores.js'
  import { fly } from 'svelte/transition'
  import { softly } from '../lib/motion.js'

  const toastT = softly(fly, { y: 12, duration: 180 })
</script>

<!-- A toast is the app's confirmation that something happened ("Tagged", "Copied"), and it is
     the only confirmation — so it has to reach a screen reader too. `polite`, never `assertive`:
     it must not interrupt what the user is reading, and atomic so the whole message is spoken. -->
<div class="wrap" role="status" aria-live="polite" aria-atomic="true">
  {#each $toasts as t (t.id)}
    <div class="toast {t.kind}" transition:toastT>{t.message}</div>
  {/each}
</div>

<style>
  .wrap {
    position: fixed;
    left: 50%;
    bottom: calc(var(--sp-6) + env(safe-area-inset-bottom));
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    z-index: 2000;
    pointer-events: none;
  }
  .toast {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid transparent;
    border-radius: var(--r-pill);
    padding: 9px 16px;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    box-shadow: var(--sh-lg);
  }
  .toast.good {
    border-color: var(--good);
    color: var(--good);
  }
  .toast.bad {
    border-color: var(--bad);
    color: var(--bad);
  }
</style>
