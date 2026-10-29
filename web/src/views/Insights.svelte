<script>
  // Insights (INSIGHTS P2) — the Commute tab's replacement, phone-complete: comparable legs
  // lead, stat cards support. /insights is the leg list; /insights/:legId a leg's fork page.
  import Home from './insights/InsightsHome.svelte'
  import LegPage from './insights/LegPage.svelte'

  let { params } = $props()
  let legId = $derived(params?.legId || null)
</script>

{#if legId}
  <LegPage {legId} />
{:else}
  <Home />
{/if}
