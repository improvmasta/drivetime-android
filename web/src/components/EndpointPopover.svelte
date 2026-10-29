<script>
  // Rename one endpoint of a drive (its start or its destination). Opens against the endpoint
  // chip you tapped — with two chips side by side on the title line, a pop-up that appeared at
  // the bottom of the screen made you re-read its heading to find out WHICH one you were about
  // to rename. The arrow answers that before you read anything.
  //
  // Presentational: the host owns the `edit` state and the pick/save writes (pickCand →
  // applyCandidate, saveStop → savePlaceLabel), so an in-flight rename survives server
  // revalidation the same way it did as a sheet.
  import Popover from './Popover.svelte'
  import TextField from './TextField.svelte'
  import Button from './Button.svelte'

  let {
    anchor = null, // the endpoint chip that opened it
    role, // 'start' | 'end'
    stop = null, // the stop object — carries candidates + a geocoded address
    edit = $bindable(), // { label, address } — bound to the host's stopEdits[role]
    onpick = null, // (event) — apply a picked candidate into `edit`
    onsave = null, // ()
    onclose = null,
  } = $props()

  let title = $derived(role === 'start' ? 'Rename start' : 'Rename destination')
  let hasCands = $derived(stop && ((stop.candidates && stop.candidates.length) || stop.address))
</script>

<Popover {anchor} {title} {onclose} width={320}>
  <div class="epform">
    <TextField label="Label" placeholder="label this stop…" bind:value={edit.label} />
    <TextField label="Address" placeholder="street address…" bind:value={edit.address} />
    {#if hasCands}
      <select class="dt-select" onchange={(e) => onpick?.(e)}>
        <option value="">↧ pick nearby address…</option>
        {#if stop.address}<option data-name="" data-addr={stop.address}>{stop.address}</option>{/if}
        {#each stop.candidates || [] as c}
          <option data-name={c.name || ''} data-addr={c.address || ''}>
            {[c.name, c.address].filter(Boolean).join(' — ')}{c.dist_m != null ? ` (${c.dist_m}m)` : ''}
          </option>
        {/each}
      </select>
    {/if}
    <div class="epacts">
      <Button variant="primary" onclick={() => onsave?.()}>Save</Button>
      <Button variant="ghost" onclick={() => onclose?.()}>Cancel</Button>
    </div>
  </div>
</Popover>

<style>
  .epform {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .epacts {
    display: flex;
    gap: var(--sp-2);
    margin-top: var(--sp-1);
  }
  .epacts :global(button) {
    flex: 1;
  }
</style>
