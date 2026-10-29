<script>
  // A single global "you just changed something — take it back?" snackbar. Every drive
  // mutation (tag / exclude / reset / hide) registers an undo via pushUndo; this shows it
  // for a few seconds with one big Undo target, then quietly retires. Sits above the tab
  // bar (and above where the selection bar was, which has already closed by now).
  import { undoState, runUndo, clearUndo } from '../lib/stores.js'
  import { fly } from 'svelte/transition'
  import { softly } from '../lib/motion.js'
  import Icon from './Icon.svelte'

  const barT = softly(fly, { y: 24, duration: 180 })
</script>

{#if $undoState}
  <div class="undowrap" transition:barT>
    <div class="undobar">
      <span class="msg">{$undoState.message}</span>
      <button class="undo" onclick={runUndo}>
        <Icon name="undo" size={15} /> Undo
      </button>
      <button class="x" aria-label="Dismiss" onclick={clearUndo}>
        <Icon name="close" size={15} />
      </button>
    </div>
  </div>
{/if}

<style>
  .undowrap {
    position: fixed;
    left: 0;
    right: 0;
    bottom: calc(56px + env(safe-area-inset-bottom) + var(--sp-3));
    z-index: 1500;
    display: flex;
    justify-content: center;
    padding: 0 var(--sp-3);
    pointer-events: none;
  }
  .undobar {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    max-width: var(--maxw);
    width: 100%;
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    box-shadow: var(--sh-lg);
    padding: 8px 8px 8px var(--sp-4);
    pointer-events: auto;
  }
  .msg {
    flex: 1 1 auto;
    min-width: 0;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .undo {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 36px;
    padding: 7px 16px;
    background: var(--accent);
    border: 1px solid var(--accent);
    color: var(--accent-contrast);
    border-radius: var(--r-sm);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .x {
    flex: none;
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    background: none;
    border: 0;
    color: var(--text-mut);
    font-size: 15px;
    cursor: pointer;
  }
  .x:hover {
    color: var(--text);
  }
</style>
