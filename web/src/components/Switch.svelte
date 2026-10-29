<script>
  // The app's toggle switch (Settings rows, nav editor). One implementation —
  // it was a per-view snippet + duplicated CSS before.
  let { on = false, label = 'Toggle', onchange = null } = $props()
</script>

<button
  class="sw"
  class:on={!!on}
  role="switch"
  aria-checked={!!on}
  aria-label={label}
  onclick={() => onchange?.(!on)}
><span class="knob"></span></button>

<style>
  /* A stadium track with a round knob, and NOT via --r-pill (which is an 8px squircle in this
     theme — a round knob inside it reads as a circle in a box). A switch is the one control
     whose shape is its affordance, so it states the radius itself and every surface it lands
     on gets the same switch. */
  .sw {
    position: relative;
    width: 42px;
    height: 24px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface-3);
    cursor: pointer;
    padding: 0;
    transition: background var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
    flex: none;
  }
  .sw.on {
    background: var(--accent);
    border-color: var(--accent);
  }
  .sw .knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: #fff;
    box-shadow: var(--sh-sm);
    transition: transform var(--dur-fast) var(--ease);
  }
  .sw.on .knob {
    transform: translateX(18px);
  }
</style>
