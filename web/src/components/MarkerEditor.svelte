<script>
  // Name a marker (MARKERS.md §4). A centered Modal, in the app's dialog language (the same
  // surface as the manual-drive and tag editors) — not the bottom Sheet it used to be. It opens
  // over the whole page rather than pointing at the 15px dot on the map, so panning the route out
  // from under it can't leave it anchored to nothing.
  //
  // Two modes:
  //  • edit  — `marker` (already stored): change its name/address, or delete it.
  //  • create — `draft` ({ ts, lat, lon, index }): a marker that does NOT exist yet. Nothing is
  //    written until Save; Cancel leaves the map exactly as it was. The Name and Address fields
  //    open pre-filled from the neighbourhood/geocoder (previewMarker), both editable.
  //
  // Any edit here sets label_src='user', which inheritance and geocoding then never overwrite:
  // a name the driver typed outranks anything a map knows. The `intersection` a coordinate sits
  // on is kept on the marker (it seeds the default name when there's no street address) but is no
  // longer a field of its own — address is the identity a job site is looked up by.
  import Modal from './Modal.svelte'
  import TextField from './TextField.svelte'
  import Button from './Button.svelte'
  import { createMarker, updateMarker, deleteMarker, previewMarker } from '../lib/markers.js'
  import { toast } from '../lib/stores.js'

  let { marker = null, draft = null, onclose = () => {}, onchanged = () => {}, oncreated = () => {} } = $props()

  const isNew = !!draft
  const at = marker || draft
  // A new marker opens named "Marker NN" (sequential, zero-padded) — a stable default the driver
  // can keep, edit, or clear. Deliberately NOT the street address: the address is its own field.
  const defaultName = `Marker ${String((draft?.index ?? 0) + 1).padStart(2, '0')}`

  let edit = $state({
    label: marker?.label || (isNew ? defaultName : ''),
    address: marker?.address || '',
  })
  let intersection = marker?.intersection || null // carried onto the marker, not shown
  let cands = $state([])
  let busy = $state(false)
  // Don't let a late geocoder response clobber what the driver has started typing.
  let touchedLabel = false
  let touchedAddr = false

  // Pre-fill the defaults (create) and offer nearby addresses (both modes). Best-effort: no
  // server, no suggestions, no problem — the marker still saves with whatever's in the fields.
  $effect(() => {
    let live = true
    previewMarker({ lat: at.lat, lon: at.lon })
      .then((d) => {
        if (!live || !d) return
        cands = d.candidates || []
        if (isNew) {
          // A nearby named marker carries its name over (the job-site inheritance rule); a bare
          // geocoded ADDRESS never becomes the name — that's what defaultName + the Address field
          // are for. Only upgrade if the driver hasn't started typing over the default.
          if (!touchedLabel && edit.label === defaultName && d.label_src === 'inherited' && d.label) edit.label = d.label
          if (!touchedAddr && !edit.address && d.address) edit.address = d.address
        }
        if (!intersection && d.intersection) intersection = d.intersection
      })
      .catch(() => {})
    return () => (live = false)
  })

  function pick(e) {
    const o = e.target.selectedOptions[0]
    if (!o) return
    if (o.dataset.addr) { edit.address = o.dataset.addr; touchedAddr = true }
    if (o.dataset.name && !edit.label.trim()) { edit.label = o.dataset.name; touchedLabel = true }
    e.target.selectedIndex = 0
  }

  async function save() {
    busy = true
    const label = edit.label.trim() || null
    const address = edit.address.trim() || null
    if (isNew) {
      const m = await createMarker({
        ts: draft.ts, lat: draft.lat, lon: draft.lon, origin: 'detail',
        fields: { label, address, intersection: intersection || null, label_src: label ? 'user' : null },
      })
      busy = false
      toast('Marker added', 'good')
      oncreated(m)
    } else {
      await updateMarker(marker.id, { label, address, intersection: intersection || null, label_src: 'user' })
      busy = false
      toast('Marker saved', 'good')
      onchanged()
    }
    onclose()
  }

  async function remove() {
    busy = true
    await deleteMarker(marker.id)
    busy = false
    toast('Marker deleted', 'good')
    onchanged()
    onclose()
  }
</script>

<Modal title={isNew ? 'Add marker' : 'Name this marker'} {onclose}>
  <div class="mform">
    <TextField label="Name" placeholder={defaultName} clearable bind:value={edit.label} oninput={() => (touchedLabel = true)} />
    <TextField label="Address" placeholder="street address…" clearable bind:value={edit.address} oninput={() => (touchedAddr = true)} />
    {#if cands.length}
      <select class="dt-select" onchange={pick}>
        <option value="">↧ pick nearby address…</option>
        {#each cands as c}
          <option data-name={c.name} data-addr={c.address}>
            {[c.name, c.address].filter(Boolean).join(' — ')}
          </option>
        {/each}
      </select>
    {/if}
    <div class="macts">
      <Button variant="primary" disabled={busy} onclick={save}>{isNew ? 'Add marker' : 'Save'}</Button>
      <Button variant="ghost" disabled={busy} onclick={onclose}>Cancel</Button>
    </div>
    {#if !isNew}
      <button class="marker-del danger" disabled={busy} onclick={remove}>Delete marker</button>
    {/if}
  </div>
</Modal>

<style>
  .mform {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .macts {
    display: flex;
    gap: var(--sp-2);
    margin-top: var(--sp-1);
  }
  .macts :global(button) {
    flex: 1;
  }
  .marker-del.danger {
    width: 100%;
    min-height: 44px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--bad);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    cursor: pointer;
  }
  .marker-del.danger:hover {
    border-color: var(--bad);
    background: var(--bad-soft);
  }
</style>
