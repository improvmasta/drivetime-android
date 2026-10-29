<script>
  // The whole selection chrome for a drive list: the bottom SelectionBar wired to a
  // createBulkActions() instance, plus the delete confirm. Drives and Mileage
  // render exactly this — one component so the two tabs can't drift.
  //
  //   <SelectionHost {pick} actions={ba} total={rows.length} tags={$orderedTags} />
  //
  // Escape/BACK handling lives in the shared backstack (selection registers itself);
  // nothing here listens for keys.
  import SelectionBar from './SelectionBar.svelte'
  import ConfirmDialog from './ConfirmDialog.svelte'
  import { setTagOrder } from '../lib/stores.js'

  let {
    pick,
    actions,
    total = 0,
    tags = [], // already in the user's remembered order (orderedTags)
    showHidden = false,
  } = $props()
</script>

{#if pick.active}
  <SelectionBar
    count={pick.size}
    {total}
    allSelected={pick.allSelected}
    {tags}
    {showHidden}
    canMerge={pick.size >= 2}
    onclose={() => pick.clear()}
    onselectall={() => pick.selectAll()}
    onmerge={actions.merge}
    ontag={actions.tag}
    onexclude={() => actions.exclude(true)}
    onhide={() => actions.hide(true)}
    onunhide={() => actions.hide(false)}
    onclear={actions.clear}
    onreorder={setTagOrder}
    ondelete={actions.requestDelete}
  />
{/if}

<!-- delete confirm — the app's own dialog, not a browser popup -->
{#if actions.confirmDel}
  <ConfirmDialog
    title="Delete {actions.confirmDel.ids.length} drive{actions.confirmDel.ids.length === 1 ? '' : 's'}?"
    message="Their raw GPS data is permanently purged. This can't be undone."
    confirmLabel="Delete"
    onconfirm={actions.confirmDelete}
    oncancel={actions.cancelDelete}
  />
{/if}
