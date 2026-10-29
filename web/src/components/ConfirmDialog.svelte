<script>
  // "Are you sure?" in the app's own dialog language — replaces the browser `confirm()` popups on
  // destructive actions so delete looks like the app, not the browser.
  //
  // Always `over`: a confirm is only ever raised BY something (the edit form's Delete, a row's ⋯
  // menu), so it must sit above whatever asked for it. And always `narrow` — one sentence and two
  // buttons don't need a form's width.
  import Modal from './Modal.svelte'
  let {
    title = 'Are you sure?',
    message = '',
    confirmLabel = 'Delete',
    cancelLabel = 'Cancel',
    danger = true,
    onconfirm = null,
    oncancel = null,
  } = $props()
</script>

<Modal {title} narrow over onclose={oncancel}>
  {#if message}<p class="cf-msg">{message}</p>{/if}

  {#snippet foot()}
    <span class="grow"></span>
    <button class="cf-btn" onclick={oncancel}>{cancelLabel}</button>
    <button class="cf-btn go" class:danger onclick={onconfirm}>{confirmLabel}</button>
  {/snippet}
</Modal>

<style>
  .cf-msg {
    margin: 0;
    font-size: var(--fs-14);
    color: var(--text-dim);
    line-height: 1.45;
  }
  .grow {
    flex: 1;
  }
  /* 44px, not the 40px the other dialog footers use: this is the one button in the app where a
     mis-tap deletes something, and a thumb is the thing pressing it. */
  .cf-btn {
    min-height: 44px;
    padding: 0 var(--sp-4);
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    /* a button, so it rounds like every other button (--r-sm), not like a card */
    border-radius: var(--r-sm);
    cursor: pointer;
  }
  /* hover only where hover exists — on touch the state sticks after a tap */
  @media (hover: hover) {
    .cf-btn:hover {
      color: var(--text);
      border-color: var(--border-strong);
    }
    .cf-btn.go.danger:hover {
      background: var(--bad);
      filter: brightness(1.08);
    }
  }
  .cf-btn.go.danger {
    background: var(--bad);
    border-color: var(--bad);
    color: #fff;
  }
</style>
