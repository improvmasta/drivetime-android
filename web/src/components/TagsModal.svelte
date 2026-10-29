<script>
  // The shared Tags pop-up — the shared TagsPanel in a Modal, with the app's Tabs strip riding
  // in the Modal header. Opened from Mileage (Tags & auto-tagging) and from the Places tab
  // ("＋ Tag" → the Auto-tagging tab, editor-first). `openRule` pre-fills a new rule; when that
  // externally-opened editor closes, the whole pop-up closes (so Places lands back on Places).
  import Modal from './Modal.svelte'
  import TagsPanel from './TagsPanel.svelte'

  let { onclose = null, initialTab = 'tags', openRule = null } = $props()
  let tab = $state(initialTab)
  const TABS = [
    { value: 'tags', label: 'Tags' },
    { value: 'rules', label: 'Auto-tagging' },
  ]
</script>

<Modal title="Tags" tabs={TABS} bind:active={tab} {onclose}>
  <TagsPanel {tab} showTabs={false} initialRule={openRule} oneditordone={onclose} />
</Modal>
