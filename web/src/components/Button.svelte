<script>
  let {
    variant = 'default', // default | primary | outline | ghost | danger
    size = 'md', // sm | md
    active = false,
    children,
    ...rest
  } = $props()
</script>

<button class="btn {variant} {size}" class:active {...rest}>
  {@render children?.()}
</button>

<style>
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: var(--r-sm);
    cursor: pointer;
    font-weight: var(--fw-medium);
    line-height: 1;
    white-space: nowrap;
    transition: background var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease),
      color var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
  }
  .btn.md {
    padding: 9px 14px;
    font-size: var(--fs-14);
  }
  .btn.sm {
    padding: 6px 10px;
    font-size: var(--fs-13);
  }
  .btn:hover {
    border-color: var(--border-strong);
    background: var(--surface-3);
  }
  .btn:active {
    transform: translateY(1px);
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-contrast);
  }
  .btn.primary:hover {
    background: var(--accent-strong);
    border-color: var(--accent-strong);
  }
  /* The lead action in a row of peers. `primary`'s solid accent fill reads as a *held* state
     when it sits next to plain buttons (Back Up Now looked permanently pressed) — outline
     gives it the same rank without the pressed look. */
  .btn.outline {
    background: transparent;
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
    color: var(--accent);
  }
  .btn.outline:hover {
    background: var(--accent-soft);
    border-color: var(--accent);
  }
  .btn.ghost {
    background: transparent;
    border-color: transparent;
    color: var(--text-dim);
  }
  .btn.ghost:hover {
    background: var(--surface-2);
    color: var(--text);
  }
  .btn.danger {
    color: var(--bad);
    border-color: var(--border);
  }
  .btn.danger:hover {
    background: var(--bad-soft);
    border-color: var(--bad);
  }
  .btn.active {
    border-color: var(--accent);
    color: var(--accent);
  }
</style>
