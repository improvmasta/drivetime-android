<script>
  // The "Tab Display" editor card — reorder the bottom-bar tabs or hide ones you
  // don't use. Rendered by both Settings surfaces (native app + website).
  import Card from './Card.svelte'
  import Switch from './Switch.svelte'
  import { navConfig, orderedItems, moveTab, toggleTab, resetNav } from '../lib/nav.js'

  // Insights is phone-complete (INSIGHTS P2), so every tab always exists — no server gate.
  let navItems = $derived(orderedItems($navConfig))
  let hidden = $derived(new Set($navConfig.hidden))
</script>

<Card title="Tab Display">
  {#snippet header()}
    <button class="reset" onclick={resetNav}>Reset</button>
  {/snippet}
  <ul class="navlist">
    {#each navItems as n, i (n.id)}
      <li class="navrow" class:off={hidden.has(n.id)}>
        <span class="ico">{n.icon}</span>
        <span class="name">{n.label}</span>
        <div class="ord">
          <button class="ib" disabled={i === 0} aria-label="Move up" onclick={() => moveTab(n.id, -1)}>↑</button>
          <button class="ib" disabled={i === navItems.length - 1} aria-label="Move down" onclick={() => moveTab(n.id, 1)}>↓</button>
        </div>
        <Switch
          on={!hidden.has(n.id)}
          label={hidden.has(n.id) ? 'Show ' + n.label : 'Hide ' + n.label}
          onchange={() => toggleTab(n.id)}
        />
      </li>
    {/each}
  </ul>
  {#if hidden.size}
    <div class="quick">
      {#each navItems.filter((n) => hidden.has(n.id)) as n (n.id)}
        <a class="quicklink" href={'#' + n.href}>{n.icon} {n.label}</a>
      {/each}
    </div>
  {/if}
</Card>

<style>
  .reset {
    margin-left: auto;
    border: 0;
    background: transparent;
    color: var(--accent);
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    padding: 4px 2px;
  }
  .navlist {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .navrow {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-3) 0;
    border-top: 1px solid var(--border);
  }
  .navrow:first-child {
    border-top: 0;
  }
  .navrow.off .name,
  .navrow.off .ico {
    color: var(--text-mut);
  }
  .navrow .ico {
    width: 1.4em;
    text-align: center;
    font-size: var(--fs-16);
    color: var(--text-dim);
  }
  .navrow .name {
    flex: 1;
    font-weight: var(--fw-medium);
    color: var(--text);
  }
  .ord {
    display: inline-flex;
    gap: 2px;
  }
  .ib {
    width: 30px;
    height: 30px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-dim);
    border-radius: var(--r-sm);
    cursor: pointer;
    font-size: var(--fs-14);
    line-height: 1;
    transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
  }
  .ib:hover:not(:disabled) {
    color: var(--text);
    background: var(--surface-3);
  }
  .ib:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .quick {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-top: var(--sp-3);
    padding-top: var(--sp-3);
    border-top: 1px solid var(--border);
  }
  .quicklink {
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text-dim);
    text-decoration: none;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    padding: 5px 12px;
  }
  .quicklink:hover {
    color: var(--text);
  }
</style>
