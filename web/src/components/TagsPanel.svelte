<script>
  // Tags + Auto-tagging, shared by the /tagging route and Mileage's Tags pop-up.
  //
  // Built from the app's own primitives (Card/Button/Switch/TextField/Modal/.list rows +
  // .selcheck), in the Settings screen's language: a LIST of hairline rows, and tapping one
  // opens a dialog to edit it with full-width controls. The previous version crammed
  // colour+name+rate+deductible+delete into a single 5-control grid row, which is what
  // overlapped and read as foreign on a phone.
  import { onMount } from 'svelte'
  import { get } from 'svelte/store'
  import { tags, orderedTags, loadTags, toast, drivesRev, vehicles, tagPalette, bumpDrives } from '../lib/stores.js'
  import { loadVehicles } from '../lib/vehicles.js'
  import { tagById } from '../lib/purpose.js'
  import { api } from '../lib/api.js'
  import { writeOrQueue, tempId } from '../lib/sync.js'
  import * as idb from '../lib/idb.js'
  import {
    loadRules, createRule, updateRule, deleteRule, reorderRules,
    ruleMatchesDrive, evaluateAndApply, parseConditions,
  } from '../lib/tagrules.js'
  import { derivePlaces } from '../lib/placesDerive.js'
  import Button from './Button.svelte'
  import Switch from './Switch.svelte'
  import TextField from './TextField.svelte'
  import Tabs from './Tabs.svelte'
  import Modal from './Modal.svelte'
  import Dropdown from './Dropdown.svelte'
  import ConfirmDialog from './ConfirmDialog.svelte'
  import EmptyState from './EmptyState.svelte'

  // `initialRule` (a {name, tag_id, conditions} draft) opens the rule editor pre-filled on mount
  // — the Places tab's "＋ Tag" handoff. `oneditordone` fires when that externally-opened editor
  // closes, so the pop-up that carried us here can dismiss back to where it came from.
  let { tab = 'tags', showTabs = true, initialRule = null, oneditordone = null } = $props()
  let innerTab = $state('tags')
  let curTab = $derived(showTabs ? innerTab : tab)
  const TABS = [{ value: 'tags', label: 'Tags' }, { value: 'rules', label: 'Auto-tagging' }]

  let rules = $state([])
  let loading = $state(true)
  let drives = $state([])
  let purposeByTs = $state(new Map())
  let placesList = $state([]) // for the rule editor's place picker (most-visited first)

  const PREVIEW_DAYS = 90
  const DAYS = [
    { v: 0, l: 'Sun' }, { v: 1, l: 'Mon' }, { v: 2, l: 'Tue' }, { v: 3, l: 'Wed' },
    { v: 4, l: 'Thu' }, { v: 5, l: 'Fri' }, { v: 6, l: 'Sat' },
  ]

  // "$0.70/mi" — keep the half-cent (0.725) exact, but don't show a trailing zero.
  const rateLabel = (r) => {
    if (!r) return 'No rate'
    const s = Number(r).toFixed(3)
    return `$${s.endsWith('0') ? s.slice(0, -1) : s}/mi`
  }

  async function load() {
    loading = true
    await loadTags()
    await loadVehicles()
    rules = await loadRules()
    const [d, purposes, tvs, pl, pm, gc] = await Promise.all([
      idb.getAll('detail_trips'), idb.getAll('trip_purpose'), idb.getAll('trip_vehicle'),
      idb.getAll('places'), idb.getAll('place_meta'), idb.getAll('geo_cache')])
    const vehById = new Map(tvs.map((t) => [t.start_ts, t.vehicle_id]))
    drives = d.map((row) => ({ ...row, vehicle_id: vehById.get(row.start_ts) ?? null }))
    const m = new Map()
    for (const p of purposes) m.set(p.start_ts, p)
    purposeByTs = m
    // The places a rule can point at — same on-device derivation the Places tab uses, ordered
    // busiest-first so the picker's top entries are the ones worth a rule.
    placesList = derivePlaces({ drives: d, places: pl, placeMeta: pm, geoCache: gc, rules })
      .filter((p) => p.visits > 0 || p.place_id != null)
      .sort((a, b) => b.visits - a.visits)
    loading = false
  }
  onMount(async () => {
    await load()
    // A handoff from the Places tab: open the rule editor pre-filled, and remember it was
    // opened externally so dismissing it closes the whole pop-up (back to Places).
    if (initialRule) {
      fromExternal = true
      openRuleFromDraft(initialRule)
    }
  })

  // The rule editor's single close path. When it was opened from outside (Places), closing it
  // (cancel, save, or delete) bubbles up so the carrying pop-up dismisses too.
  let fromExternal = false
  function closeRuleEditor() {
    ruleDraft = null
    if (fromExternal) { fromExternal = false; oneditordone?.() }
  }
  let rev0 = true
  $effect(() => {
    $drivesRev
    if (rev0) { rev0 = false; return }
    load()
  })

  // how many drives carry each tag — powers the delete confirmation's warning
  let tagUsage = $derived.by(() => {
    const m = new Map()
    for (const p of purposeByTs.values()) if (p.tag_id != null) m.set(p.tag_id, (m.get(p.tag_id) || 0) + 1)
    return m
  })

  // ---- tag editor (a dialog, so every control is full-width and thumb-sized) ----
  let tagDraft = $state(null) // { id|null, name, rate, deductible, color }
  let confirmTag = $state(null)

  // When the "＋" inside the rule editor opens this, the just-created tag is auto-selected back
  // into the rule (so you can make a missing tag without leaving the rule you're building).
  let tagForRule = $state(false)
  function newTag() {
    tagForRule = !!ruleDraft
    tagDraft = { id: null, name: '', rate: 0, deductible: true, color: $tagPalette[0] || '#8b98a8' }
  }
  function openTag(t) {
    tagDraft = { id: t.id, name: t.name, rate: t.rate || 0, deductible: !!t.deductible, color: t.color }
  }
  async function saveTagDraft() {
    const name = (tagDraft.name || '').trim()
    if (!name) return toast('Name the tag', 'bad')
    const body = {
      name, rate: Number(tagDraft.rate) || 0,
      deductible: !!tagDraft.deductible, color: tagDraft.color || null,
    }
    const r = tagDraft.id
      ? await writeOrQueue(() => api.updateTag(tagDraft.id, body), 'tagUpdate', { id: tagDraft.id, patch: body })
      : await writeOrQueue(() => api.createTag(body), 'tagCreate', { body, tempId: tempId() })
    if (r.ok) {
      tagDraft = null
      await loadTags()
      // If this tag was created from the "＋" inside the rule editor, select it into the rule.
      if (tagForRule) {
        tagForRule = false
        if (ruleDraft) {
          const created = get(tags).find((t) => t.name === body.name)
          if (created) ruleDraft.tag_id = created.id
        }
      }
      // A tag is not just a chip: Mileage folds its RATE and its deductible flag into every row's
      // amount and into each per-tag total. Editing "Business" from $0.67 to $0.70 changes every
      // dollar figure on the ledger — and used to change none of them until you navigated away
      // and back, because only the `tags` store was refreshed. The renames and colours are the
      // same story on the Drives chips.
      bumpDrives()
      toast(`Tag saved${r.offline ? ' (offline — will sync)' : ''}`, 'good')
    } else toast('Could not save tag', 'bad')
  }
  async function reallyDeleteTag() {
    const t = confirmTag
    confirmTag = null
    const r = await writeOrQueue(() => api.deleteTag(t.id), 'tagDelete', { id: t.id })
    if (r.ok) {
      tagDraft = null
      await loadTags()
      await load()
      bumpDrives() // the deleted tag's drives fall back to unclassified — on every open list
      toast(`Tag deleted${r.offline ? ' (offline — will sync)' : ''}`, 'good')
    } else toast('Could not delete', 'bad')
  }

  // ---- rules ----
  let ruleDraft = $state(null)
  const minToTime = (m) => {
    if (m == null) return ''
    const h = Math.floor(m / 60), mm = m % 60
    return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
  }
  const timeToMin = (t) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(t || '')
    return m ? +m[1] * 60 + +m[2] : null
  }

  let recentDrives = $derived.by(() => {
    const cut = new Date(); cut.setDate(cut.getDate() - PREVIEW_DAYS)
    const cutISO = cut.toISOString().slice(0, 10)
    return drives.filter((d) => (d.start_local || '').slice(0, 10) >= cutISO)
  })
  function preview(rule) {
    let matched = 0, untagged = 0
    for (const d of recentDrives) {
      if (!ruleMatchesDrive(rule, d)) continue
      matched++
      const tp = purposeByTs.get(d.start_ts)
      if (!(tp && (tp.tag_id != null || tp.excluded))) untagged++
    }
    return { matched, untagged }
  }

  // Per-rule stats over the display order, in ONE pass so priority is visible: `matched`/
  // `untagged` like preview(), plus `shadowed` — matches a HIGHER rule already claims (this
  // rule would never tag them). A rule with matches but all-shadowed is doing nothing.
  const EMPTY_STAT = { matched: 0, untagged: 0, shadowed: 0 }
  let ruleStats = $derived.by(() => {
    const stats = new Map(rules.map((r) => [r.id, { matched: 0, untagged: 0, shadowed: 0 }]))
    for (const d of recentDrives) {
      let winner = -1
      for (let i = 0; i < rules.length; i++) {
        const r = rules[i]
        if (!r.enabled || r.tag_id == null) continue
        if (!ruleMatchesDrive(r, d)) continue
        const s = stats.get(r.id)
        s.matched++
        if (winner === -1) {
          winner = i
          const tp = purposeByTs.get(d.start_ts)
          if (!(tp && (tp.tag_id != null || tp.excluded))) s.untagged++
        } else {
          s.shadowed++
        }
      }
    }
    return stats
  })

  const roleWord = (role) => (role === 'start' ? 'From' : role === 'end' ? 'To' : 'To/from')
  const placeLabelOf = (place) => (place && (place.label || 'a place')) || 'a place'

  function summary(rule) {
    const c = parseConditions(rule.conditions)
    const bits = []
    if (c.place) bits.push(`${roleWord(c.place.role)} ${c.place.label || 'a place'}`)
    if (c.days.length && c.days.length < 7) {
      bits.push(c.days.slice().sort((a, b) => a - b).map((d) => DAYS[d].l).join(' '))
    }
    if (c.start_min != null && c.end_min != null) bits.push(`${minToTime(c.start_min)}–${minToTime(c.end_min)}`)
    if (c.vehicle_id != null) {
      const v = $vehicles.find((x) => x.id === c.vehicle_id)
      if (v) bits.push(v.name || 'a vehicle')
    }
    return bits.length ? bits.join(' · ') : 'Every untagged drive'
  }

  function blankDraft() {
    return {
      id: null, name: '', tag_id: $orderedTags[0]?.id ?? null, days: [], useWindow: false,
      fromT: '08:00', toT: '17:00', vehicle_id: null, place: null, placeRole: 'either',
    }
  }
  function newRule() {
    ruleDraft = blankDraft()
  }
  function openRule(rule) {
    const c = parseConditions(rule.conditions)
    ruleDraft = {
      id: rule.id, name: rule.name || '', tag_id: rule.tag_id ?? null,
      days: c.days.slice(),
      useWindow: c.start_min != null && c.end_min != null,
      fromT: minToTime(c.start_min) || '08:00', toT: minToTime(c.end_min) || '17:00',
      vehicle_id: c.vehicle_id ?? null,
      place: c.place ? { lat: c.place.lat, lon: c.place.lon, label: c.place.label ?? null, place_id: c.place.place_id ?? null } : null,
      placeRole: c.place?.role || 'either',
    }
  }
  // A place-tag handoff from the Places tab → a pre-filled NEW rule, editor open.
  function openRuleFromDraft(draft) {
    const p = draft?.conditions?.place
    ruleDraft = {
      ...blankDraft(),
      name: draft?.name || '',
      tag_id: draft?.tag_id ?? $orderedTags[0]?.id ?? null,
      place: p ? { lat: p.lat, lon: p.lon, label: p.label ?? null, place_id: p.place_id ?? null } : null,
      placeRole: p?.role || 'either',
    }
  }
  function toggleDay(v) {
    ruleDraft.days = ruleDraft.days.includes(v)
      ? ruleDraft.days.filter((d) => d !== v)
      : [...ruleDraft.days, v]
  }
  // Turn the place condition on/off: on → default to the busiest place if none chosen yet.
  function togglePlace(on) {
    ruleDraft.place = on ? (ruleDraft.place || placesList[0] || null) : null
  }
  // Themed place picker (Dropdown) keyed by coordinate — the busiest places first, plus the
  // pre-filled place itself if it isn't in the visited list (an unnamed spot tagged from Places).
  const placeKey = (p) => (p ? `${p.lat},${p.lon}` : '')
  let placeOptions = $derived.by(() => {
    const opts = placesList.map((p) => ({ value: placeKey(p), label: `${p.label || 'Unnamed place'}${p.visits ? ` · ${p.visits} visit${p.visits === 1 ? '' : 's'}` : ''}` }))
    if (ruleDraft?.place && !placesList.some((p) => placeKey(p) === placeKey(ruleDraft.place))) {
      opts.unshift({ value: placeKey(ruleDraft.place), label: ruleDraft.place.label || 'This place' })
    }
    return opts
  })
  function pickPlace(key) {
    const p = placesList.find((x) => placeKey(x) === key)
    if (p) ruleDraft.place = p
  }
  function draftConditions() {
    const c = {
      days: ruleDraft.days,
      start_min: ruleDraft.useWindow ? timeToMin(ruleDraft.fromT) : null,
      end_min: ruleDraft.useWindow ? timeToMin(ruleDraft.toT) : null,
      vehicle_id: ruleDraft.vehicle_id ?? null,
    }
    if (ruleDraft.place) {
      c.place = {
        lat: ruleDraft.place.lat, lon: ruleDraft.place.lon, role: ruleDraft.placeRole,
        label: ruleDraft.place.label ?? null, place_id: ruleDraft.place.place_id ?? null,
      }
    }
    return c
  }
  let draftPreview = $derived.by(() => {
    if (!ruleDraft || ruleDraft.tag_id == null) return { matched: 0, untagged: 0 }
    return preview({ tag_id: ruleDraft.tag_id, conditions: draftConditions() })
  })
  async function saveRuleDraft() {
    if (ruleDraft.tag_id == null) return toast('Pick a tag for the rule', 'bad')
    const patch = { name: ruleDraft.name, tag_id: ruleDraft.tag_id, conditions: draftConditions() }
    if (ruleDraft.id) await updateRule(ruleDraft.id, patch)
    else await createRule({ ...patch, enabled: true })
    const ext = fromExternal
    closeRuleEditor()
    if (!ext) await load() // an external editor is unmounting with the pop-up — don't re-read into it
    const n = await evaluateAndApply()
    toast(n ? `Rule saved · auto-tagged ${n} drive${n === 1 ? '' : 's'}` : 'Rule saved', 'good')
  }
  async function removeRuleDraft() {
    const id = ruleDraft?.id
    const ext = fromExternal
    if (!id) { closeRuleEditor(); return }
    await deleteRule(id)
    closeRuleEditor()
    if (!ext) await load()
    toast('Rule deleted', 'good')
  }
  async function toggleEnabled(rule) {
    await updateRule(rule.id, { enabled: !rule.enabled })
    await load()
    if (!rule.enabled) {
      const n = await evaluateAndApply()
      if (n) toast(`Auto-tagged ${n} drive${n === 1 ? '' : 's'}`, 'good')
    }
  }
  async function move(i, dir) {
    const j = i + dir
    if (j < 0 || j >= rules.length) return
    const order = rules.map((r) => r.id)
    ;[order[i], order[j]] = [order[j], order[i]]
    await reorderRules(order)
    await load()
  }

  // Drag-to-reorder (pointer events cover touch + mouse). The list reorders live under the
  // finger; the new order is persisted on release. The ▲▼ arrows above stay as the a11y path.
  let dragId = $state(null)
  const rowRefs = new Map() // rule.id → row element, for hit-testing the pointer's Y
  function onDragStart(e, rule) {
    dragId = rule.id
    try { e.target.setPointerCapture?.(e.pointerId) } catch (err) {}
    window.addEventListener('pointermove', onDragMove)
    window.addEventListener('pointerup', onDragEnd)
  }
  function onDragMove(e) {
    if (!dragId) return
    const y = e.clientY
    let target = rules.length - 1
    for (let i = 0; i < rules.length; i++) {
      const el = rowRefs.get(rules[i].id)
      if (!el) continue
      const r = el.getBoundingClientRect()
      if (y < r.top + r.height / 2) { target = i; break }
    }
    const from = rules.findIndex((r) => r.id === dragId)
    if (from === -1 || from === target) return
    const arr = rules.slice()
    const [m] = arr.splice(from, 1)
    arr.splice(target, 0, m)
    rules = arr
  }
  async function onDragEnd() {
    window.removeEventListener('pointermove', onDragMove)
    window.removeEventListener('pointerup', onDragEnd)
    const id = dragId
    dragId = null
    if (id) { await reorderRules(rules.map((r) => r.id)); await load() }
  }
  // Register each rule row so the drag can hit-test the pointer against real row rects.
  function rowRef(node, id) {
    rowRefs.set(id, node)
    return { destroy() { rowRefs.delete(id) } }
  }
  async function applyAll() {
    const n = await evaluateAndApply()
    toast(n ? `Auto-tagged ${n} untagged drive${n === 1 ? '' : 's'}` : 'Nothing new to tag', n ? 'good' : 'info')
  }
</script>

{#if showTabs}
  <Tabs tabs={TABS} bind:value={innerTab} />
{/if}

{#if curTab === 'tags'}
  <p class="mut hint">Your categories and their <strong>$/mile</strong> rates. Tap one to edit it,
    or add your own for clients, projects and side-gigs.</p>

  {#if $tags.length}
    <div class="list">
      {#each $tags as tag (tag.id)}
        <button class="list-row trow" onclick={() => openTag(tag)}>
          <span class="swatch" style="--pc:{tag.color}" aria-hidden="true"></span>
          <span class="tmain">
            <span class="tname">{tag.name}</span>
            <span class="tsub mut">{rateLabel(tag.rate)}{tag.deductible ? ' · deductible' : ' · not deductible'}</span>
          </span>
          <span class="chev" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
                 stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>
          </span>
        </button>
      {/each}
    </div>
  {:else}
    <EmptyState icon="🏷️" title="No tags yet">Add a tag to start classifying drives.</EmptyState>
  {/if}

  <div class="acts">
    <Button variant="primary" onclick={newTag}>+ New tag</Button>
  </div>
{:else}
  <p class="mut hint">Rules tag drives for you. They're checked <strong>top&nbsp;to&nbsp;bottom</strong>
    and the <strong>first one that matches wins</strong> — so put the most specific rules higher.
    A tag you set by hand always beats a rule. Drag the ⠿ handle (or use ▲▼) to reorder.</p>

  {#if loading}
    <p class="mut">Loading…</p>
  {:else if !rules.length}
    <EmptyState icon="⚡" title="No rules yet">Create a rule to tag drives automatically — by a
      place you drive to, or by day and time (e.g. weekday mornings as Business).</EmptyState>
  {:else}
    <div class="list rlist">
      {#each rules as rule, i (rule.id)}
        {@const tg = tagById($tags, rule.tag_id)}
        {@const st = ruleStats.get(rule.id) || EMPTY_STAT}
        {@const dead = rule.enabled && st.matched > 0 && st.matched === st.shadowed}
        <div class="list-row rrow" class:off={!rule.enabled} class:drag={dragId === rule.id} use:rowRef={rule.id}>
          <span class="rlead">
            <button class="grip" aria-label="Drag to reorder" title="Drag to reorder"
                    onpointerdown={(e) => onDragStart(e, rule)}>⠿</button>
            <span class="pnum" aria-hidden="true">{i + 1}</span>
          </span>
          <Switch on={rule.enabled} label="Enable rule" onchange={() => toggleEnabled(rule)} />
          <button class="rmain" onclick={() => openRule(rule)}>
            <span class="rtop">
              <span class="rname">{rule.name || 'Rule'}</span>
              <span class="rtag" style="--pc:{tg?.color || '#8b98a8'}">
                <span class="swatch sm" aria-hidden="true"></span>{tg?.name || 'No tag'}
              </span>
            </span>
            <span class="rsub mut">{summary(rule)}</span>
            <span class="rprev mut">{st.matched} match{st.matched === 1 ? '' : 'es'} in {PREVIEW_DAYS}d{st.untagged ? ` · ${st.untagged} still untagged` : ''}</span>
            {#if rule.enabled && st.shadowed > 0}
              <span class="rwarn">⚠ {dead ? 'every match is' : `${st.shadowed} of its matches are`} already claimed by a higher rule</span>
            {/if}
          </button>
          <span class="rord">
            <button class="ord" disabled={i === 0} onclick={() => move(i, -1)} aria-label="Move up">▲</button>
            <button class="ord" disabled={i === rules.length - 1} onclick={() => move(i, 1)} aria-label="Move down">▼</button>
          </span>
        </div>
      {/each}
    </div>
  {/if}

  <div class="acts">
    <Button variant="primary" onclick={newRule}>+ New rule</Button>
    {#if rules.length}<Button onclick={applyAll}>Apply to untagged</Button>{/if}
  </div>
{/if}

<!-- tag editor: full-width controls. `over`, because this panel is itself usually inside
     Mileage's Tags pop-up and the editor has to cover it. -->
{#if tagDraft}
  <Modal title={tagDraft.id ? 'Edit tag' : 'New tag'} over onclose={() => (tagDraft = null)}>
    <div class="field"><TextField label="Name" bind:value={tagDraft.name} placeholder="e.g. Business" /></div>
    <div class="field">
      <TextField label="Rate ($ per mile)" type="number" step="0.005" min="0" bind:value={tagDraft.rate} />
      <p class="mut note">The IRS business rate is $0.70/mi. Use 0 for categories you don't claim.</p>
    </div>
    <div class="field row">
      <span class="lbl">Tax-deductible<small class="mut">Counts toward the Claim total</small></span>
      <Switch on={tagDraft.deductible} label="Tax-deductible"
              onchange={(v) => (tagDraft.deductible = v)} />
    </div>
    <div class="field">
      <span class="eyebrow">Colour</span>
      <div class="swatches">
        {#each $tagPalette as c}
          <button class="sw" class:on={tagDraft.color === c} style="--pc:{c}"
                  aria-label="Pick colour" onclick={() => (tagDraft.color = c)}></button>
        {/each}
      </div>
    </div>

    {#snippet foot()}
      {#if tagDraft.id}
        <Button variant="danger" onclick={() => (confirmTag = $tags.find((t) => t.id === tagDraft.id))}>Delete</Button>
      {/if}
      <span class="grow"></span>
      <Button onclick={() => (tagDraft = null)}>Cancel</Button>
      <Button variant="primary" onclick={saveTagDraft}>Save</Button>
    {/snippet}
  </Modal>
{/if}

{#if confirmTag}
  {@const used = tagUsage.get(confirmTag.id) || 0}
  <ConfirmDialog
    title="Delete “{confirmTag.name}”?"
    message={used ? `${used} drive${used === 1 ? '' : 's'} using it will become unclassified.` : 'This tag isn’t used by any drive.'}
    onconfirm={reallyDeleteTag}
    oncancel={() => (confirmTag = null)} />
{/if}

<!-- rule editor -->
{#if ruleDraft}
  <Modal title={ruleDraft.id ? 'Edit rule' : 'New rule'} over onclose={closeRuleEditor}>
    <div class="field"><TextField label="Name" bind:value={ruleDraft.name} placeholder="e.g. Weekday mornings" /></div>

    <div class="field">
      <span class="eyebrow">Tag to apply</span>
      <div class="picks">
        {#each $orderedTags as t (t.id)}
          <button class="pick" class:on={ruleDraft.tag_id === t.id} style="--pc:{t.color}"
                  onclick={() => (ruleDraft.tag_id = t.id)}>
            <span class="swatch sm" aria-hidden="true"></span>{t.name}
          </button>
        {/each}
        <button class="pick addtag" onclick={newTag} title="Add a new tag" aria-label="Add a new tag">＋</button>
      </div>
    </div>

    {#if placesList.length || ruleDraft.place}
      <div class="field row">
        <span class="lbl">Only trips to/from a place<small class="mut">Match drives that start or end here</small></span>
        <Switch on={!!ruleDraft.place} label="Place condition" onchange={togglePlace} />
      </div>
      {#if ruleDraft.place}
        <div class="field">
          <span class="eyebrow">Place</span>
          <div class="placepick">
            <Dropdown value={placeKey(ruleDraft.place)} options={placeOptions} onchange={pickPlace} ariaLabel="Place" align="left" />
          </div>
          <div class="picks" style="margin-top:var(--sp-2)">
            <button class="pick" class:on={ruleDraft.placeRole === 'either'} onclick={() => (ruleDraft.placeRole = 'either')}>Start or end</button>
            <button class="pick" class:on={ruleDraft.placeRole === 'start'} onclick={() => (ruleDraft.placeRole = 'start')}>Starts here</button>
            <button class="pick" class:on={ruleDraft.placeRole === 'end'} onclick={() => (ruleDraft.placeRole = 'end')}>Ends here</button>
          </div>
        </div>
      {/if}
    {/if}

    <div class="field">
      <span class="eyebrow">Days <span class="mut">{ruleDraft.days.length === 0 ? '· any day' : ''}</span></span>
      <div class="days">
        {#each DAYS as d}
          <button class="day" class:on={ruleDraft.days.includes(d.v)} onclick={() => toggleDay(d.v)}>{d.l}</button>
        {/each}
      </div>
    </div>

    <div class="field row">
      <span class="lbl">Only during a time window</span>
      <Switch on={ruleDraft.useWindow} label="Time window"
              onchange={(v) => (ruleDraft.useWindow = v)} />
    </div>
    {#if ruleDraft.useWindow}
      <div class="field times">
        <input class="dt-input" type="time" bind:value={ruleDraft.fromT} aria-label="From time" />
        <span class="mut">to</span>
        <input class="dt-input" type="time" bind:value={ruleDraft.toT} aria-label="To time" />
      </div>
      <p class="mut note">A start after the end (22:00 → 06:00) is an overnight window.</p>
    {/if}

    {#if $vehicles.length}
      <div class="field">
        <span class="eyebrow">Vehicle <span class="mut">{ruleDraft.vehicle_id == null ? '· any' : ''}</span></span>
        <div class="picks">
          <button class="pick" class:on={ruleDraft.vehicle_id == null} onclick={() => (ruleDraft.vehicle_id = null)}>Any</button>
          {#each $vehicles as v (v.id)}
            <button class="pick" class:on={ruleDraft.vehicle_id === v.id} style="--pc:{v.color || '#8b98a8'}"
                    onclick={() => (ruleDraft.vehicle_id = v.id)}>
              <span class="swatch sm" aria-hidden="true"></span>{v.name || 'Vehicle'}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <p class="mut note">Would match <strong>{draftPreview.matched}</strong> drive{draftPreview.matched === 1 ? '' : 's'}
      in the last {PREVIEW_DAYS} days{draftPreview.untagged ? `, ${draftPreview.untagged} still untagged` : ''}.</p>

    {#snippet foot()}
      {#if ruleDraft.id}<Button variant="danger" onclick={removeRuleDraft}>Delete</Button>{/if}
      <span class="grow"></span>
      <Button onclick={closeRuleEditor}>Cancel</Button>
      <Button variant="primary" onclick={saveRuleDraft}>Save</Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .hint {
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-13);
  }
  .note {
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-12);
  }
  .acts {
    display: flex;
    gap: var(--sp-2);
    margin-top: var(--sp-3);
  }

  /* tag rows — the app's hairline list, one tap opens the editor */
  .trow {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .swatch {
    flex: none;
    width: 14px;
    height: 14px;
    border-radius: var(--r-sm);
    background: var(--pc, var(--text-mut));
  }
  .swatch.sm {
    width: 9px;
    height: 9px;
    border-radius: 50%;
  }
  .tmain {
    display: flex;
    flex-direction: column;
    gap: 1px;
    flex: 1;
    min-width: 0;
  }
  .tname {
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tsub {
    font-size: var(--fs-12);
  }
  .chev {
    flex: none;
    color: var(--text-mut);
    display: inline-flex;
  }

  /* rule rows */
  .rrow {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    cursor: default;
  }
  .rrow.off {
    opacity: 0.55;
  }
  .rmain {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 0;
    border: 0;
    background: none;
    padding: 0;
    text-align: left;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .rtop {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .rname {
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rtag {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--fs-12);
    color: var(--text-dim);
  }
  .rsub,
  .rprev {
    font-size: var(--fs-12);
  }
  .rord {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: none;
  }
  .ord {
    width: 26px;
    height: 22px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-3);
    color: var(--text-dim);
    font-size: 9px;
    cursor: pointer;
  }
  .ord:disabled {
    opacity: 0.3;
    cursor: default;
  }

  /* priority lead: a drag grip + the rule's 1-based position, so order-as-priority is legible */
  .rlead {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1px;
    flex: none;
  }
  .grip {
    border: 0;
    background: none;
    color: var(--text-mut);
    font-size: 15px;
    line-height: 1;
    padding: 2px;
    cursor: grab;
    touch-action: none; /* the handle drives our pointer reorder, not a page scroll */
  }
  .grip:active {
    cursor: grabbing;
  }
  .pnum {
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .rrow.drag {
    background: var(--accent-soft);
    box-shadow: var(--sh-sm);
    border-radius: var(--r-sm);
  }
  .rwarn {
    font-size: var(--fs-12);
    color: var(--warn, var(--bad));
  }

  /* the tag + rule editors */
  .field {
    margin-bottom: var(--sp-4);
  }
  .field.row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    min-height: 40px;
  }
  .lbl {
    font-weight: var(--fw-medium);
  }
  .lbl small {
    display: block;
    margin-top: 3px;
    font-size: var(--fs-12);
    font-weight: var(--fw-normal);
  }
  .swatches {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
  .sw {
    width: 30px;
    height: 30px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--pc);
    cursor: pointer;
    padding: 0;
  }
  .sw.on {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .picks {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
  .pick {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 38px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    cursor: pointer;
  }
  .pick.on {
    color: var(--text);
    border-color: color-mix(in srgb, var(--pc, var(--accent)) 70%, transparent);
    background: color-mix(in srgb, var(--pc, var(--accent)) 16%, transparent);
  }
  /* the "＋" that adds a tag without leaving the rule you're building */
  .pick.addtag {
    color: var(--accent);
    border-style: dashed;
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
    font-weight: var(--fw-bold);
    padding: 0 13px;
  }
  /* the place picker's themed Dropdown fills the field width, matching the inputs above it */
  .placepick {
    margin-top: var(--sp-2);
  }
  .placepick :global(.dd),
  .placepick :global(.dd-btn) {
    width: 100%;
  }
  .placepick :global(.dd-btn) {
    height: 40px;
    justify-content: space-between;
    background: var(--surface-2);
    border-radius: var(--r-sm);
    font-size: var(--fs-13);
  }
  .placepick :global(.dd-menu) {
    width: 100%;
  }
  .days {
    display: flex;
    gap: 4px;
    margin-top: var(--sp-2);
  }
  .day {
    flex: 1 1 0;
    min-width: 0;
    min-height: 38px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-12);
    cursor: pointer;
  }
  .day.on {
    color: var(--accent-contrast);
    border-color: var(--accent);
    background: var(--accent);
  }
  .times {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .times .dt-input {
    width: auto;
    flex: 1;
  }
  .grow {
    flex: 1;
  }
</style>
