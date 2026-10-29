<script>
  // Tag one drive — the pop-up behind every "+ Tag" button in the app (Mileage's ledger rows, the
  // drive page's tag badge). Was `RowTagSheet`: a bottom sheet, which meant tapping a tag chip
  // half-way up a long ledger threw a panel up from the bottom of the phone with no visual tie to
  // the row you'd touched — on a list of near-identical rows, that's a real "did I just tag the
  // right drive?" moment. It opens against the button now (Popover), so the drive it's about is
  // the one it's pointing at.
  //
  // Presentational: the host owns the row and the writes.
  import Popover from './Popover.svelte'
  import Icon from './Icon.svelte'

  let {
    anchor = null, // the tag button that opened it
    row, // { tag_id, excluded, note, start_label, dest_label }
    tags = [],
    onclassify = null, // (tagId | null)
    onexclude = null, // (excluded: bool)
    onnote = null, // (text)
    onclose = null,
    // Pure chooser: no exclude, no note, no clear-button — just "which tag". The manual-drive
    // form opens it this way, where the drive isn't saved yet (nothing to exclude) and the note
    // is its own field. It gains an explicit "Unclassified" row so a tag can still be un-picked.
    pickerOnly = false,
  } = $props()

  let note = $state(row?.note || '')
  let route = $derived([row?.start_label, row?.dest_label].filter(Boolean).join(' → '))
</script>

<Popover {anchor} {onclose} width={288} title="Tag drive">
  {#if route}<p class="tp-route">{route}</p>{/if}

  <!-- One tag per line. A two-up grid of chips fitted the sheet's width; at a pop-up's width it
       would truncate the names, and a tag you can't read is a tag you can't pick. -->
  <div class="tp-tags">
    {#if pickerOnly}
      <button class="tp-tag" class:on={!row.tag_id} style="--pc:var(--text-mut)" onclick={() => onclassify?.(null)}>
        <span class="tp-dot"></span>
        <span class="tp-name">Unclassified</span>
        {#if !row.tag_id}<span class="tp-check" aria-hidden="true">✓</span>{/if}
      </button>
    {/if}
    {#each tags as t}
      <button
        class="tp-tag"
        class:on={row.tag_id === t.id}
        style="--pc:{t.color}"
        onclick={() => onclassify?.(t.id)}
      >
        <span class="tp-dot"></span>
        <span class="tp-name">{t.name}</span>
        {#if row.tag_id === t.id}<span class="tp-check" aria-hidden="true">✓</span>{/if}
      </button>
    {/each}
  </div>

  {#if !pickerOnly && !row.excluded}
    <div class="tp-notewrap">
      <input
        class="tp-note"
        placeholder="purpose / note (for the log)…"
        bind:value={note}
        onblur={() => onnote?.(note)}
        onkeydown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
      />
      <!-- clear the note in one tap, from inside the box. mousedown (not click) so it fires
           BEFORE the input's blur, and preventDefault keeps focus off the button — otherwise
           blur would save the old text a beat before the clear lands. -->
      {#if note}
        <button
          class="tp-noteclear"
          aria-label="Clear note"
          title="Clear note"
          onmousedown={(e) => { e.preventDefault(); note = ''; onnote?.('') }}
        >
          <Icon name="close" size={14} />
        </button>
      {/if}
    </div>
  {/if}

  {#if !pickerOnly}
  <div class="tp-foot">
    {#if row.excluded}
      <button class="tp-act" onclick={() => onexclude?.(false)}>
        <Icon name="undo" size={14} /> Include in log
      </button>
    {:else}
      <button class="tp-act danger" onclick={() => onexclude?.(true)}>
        <Icon name="exclude" size={14} /> Exclude from log
      </button>
    {/if}
    {#if row.tag_id}
      <button class="tp-act" onclick={() => onclassify?.(null)}>
        <Icon name="close" size={14} /> Clear tag
      </button>
    {/if}
  </div>
  {/if}
</Popover>

<style>
  .tp-route {
    margin: calc(-1 * var(--sp-2)) 0 var(--sp-3);
    font-family: var(--font-place);
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tp-tags {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .tp-tag {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    min-height: 42px;
    padding: 8px 11px;
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    background: var(--surface-3);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-14);
    font-weight: var(--fw-medium);
    text-align: left;
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
  }
  .tp-dot {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--pc);
  }
  .tp-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tp-check {
    flex: none;
    color: var(--pc);
    font-weight: var(--fw-bold);
  }
  .tp-tag.on {
    border-color: color-mix(in srgb, var(--pc) 60%, transparent);
    background: color-mix(in srgb, var(--pc) 16%, transparent);
  }
  @media (hover: hover) {
    .tp-tag:hover {
      background: color-mix(in srgb, var(--pc) 12%, var(--surface-3));
    }
  }

  .tp-notewrap {
    position: relative;
    margin-top: var(--sp-3);
  }
  .tp-note {
    width: 100%;
    padding: 9px 36px 9px 11px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-13);
  }
  .tp-note:focus {
    outline: none;
    border-color: var(--accent);
  }
  /* clear button, tucked inside the box on the right */
  .tp-noteclear {
    position: absolute;
    top: 50%;
    right: 6px;
    transform: translateY(-50%);
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: var(--text-mut);
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  @media (hover: hover) {
    .tp-noteclear:hover {
      color: var(--text);
      background: var(--surface-3);
    }
  }
  .tp-noteclear:active {
    color: var(--text);
    background: var(--surface-3);
  }

  .tp-foot {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: var(--sp-3);
    padding-top: var(--sp-3);
    border-top: 1px solid var(--border);
  }
  .tp-act {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 40px;
    padding: 8px 11px;
    border: 0;
    border-radius: var(--r-sm);
    background: none;
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    text-align: left;
    cursor: pointer;
  }
  @media (hover: hover) {
    .tp-act:hover {
      background: var(--surface-3);
      color: var(--text);
    }
    .tp-act.danger:hover {
      background: var(--bad-soft);
      color: var(--bad);
    }
  }
  .tp-act.danger {
    color: var(--bad);
  }
</style>
