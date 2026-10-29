<script>
  // Mileage's Export pop-up.
  //
  // Shape (top to bottom):
  //   · a PINNED header — [Format ▾] [Send to ▾] [Export] + a live "34 drives · 412.6 mi ·
  //     $276.44" scope line. The primary action never scrolls away, and the two dropdowns
  //     carry the two axes that used to be one confusing flat list ("Google Sheet" is a
  //     format; "Share…" is a place).
  //   · saved presets, as chips.
  //   · THE PREVIEW IS THE BODY — a live table of the real file. Tap a column header to drop
  //     it; tap a ghost chip above the table to put it back. You edit the file by editing the
  //     picture of the file.
  //   · three one-at-a-time rows — Filters · Columns · Format — replacing the old generic
  //     "Customize" accordion. Columns still owns ORDER (▲▼); a drag inside a horizontally
  //     scrolling table fights the scroll on a phone.
  //
  // The dialog OPENS ON THE SCREEN'S FILTERS (period, tag/unclassified/excluded card, vehicle,
  // search, selection) and can change any of them — but it never writes them back: fiddling
  // with an export can't rearrange the ledger you came from.
  //
  // Every path (preview, CSV, PDF) runs the same report + column engine, so the file can never
  // disagree with what was shown.
  import Modal from './Modal.svelte'
  import Button from './Button.svelte'
  import Dropdown from './Dropdown.svelte'
  import { toast } from '../lib/stores.js'
  import { usd } from '../lib/purpose.js'
  import { mileageSummaryPdf } from '../lib/pdf.js'
  import { getPref, setPref } from '../lib/prefs.js'
  import { filterRows } from '../lib/rowfilter.js'
  import { distMi1, distUnit } from '../lib/format.js'
  import {
    buildMileageCsv, reportFromRows, mileageCsvPreview, mileageReportLocal,
    rowClass, rangeFor, MILEAGE_RANGES,
    EXPORT_COLUMNS, EXPORT_COL_LABELS, EXPORT_COL_DEFAULTS,
  } from '../lib/localmileage.js'
  import {
    downloadTextFile, exportSupport, saveFileAs, shareFile, exportToDrive,
    getBackupStatus, connectDrive, hasNative,
  } from '../lib/native.js'

  let {
    report,                       // the ledger's own report — seeds the export, so it opens instantly
    tags = [], vehicles = [],
    rangeKey = 'year', from = '', to = '',   // the screen's period
    filter = '',                  // the screen's card filter: '' | tag_id | 'unclassified' | 'excluded'
    vehFilter = null,
    search = '',
    pick = null,
    onclose = null,
  } = $props()

  const PREVIEW_N = 8
  const vehMap = new Map(vehicles.map((v) => [v.id, v.name || 'Vehicle']))

  // ---- what this shell can actually do ----
  const support = exportSupport()
  const canWebShare = (() => {
    try { return !!navigator.canShare?.({ files: [new File([''], 'x.csv', { type: 'text/csv' })] }) }
    catch (e) { return false }
  })()
  let driveConnected = $state(!!getBackupStatus()?.driveConnected)

  const FORMATS = [
    { value: 'csv', label: 'CSV' },
    { value: 'sheet', label: 'Google Sheet', show: support.drive },
    { value: 'pdf', label: 'PDF summary' },
  ].filter((f) => f.show !== false)
  // Destinations apply to the CSV *and the PDF* — both are just a generated file, and both leave
  // through the same bridge (lib/pdf.js explains why the PDF is ASCII, which is what lets it).
  // Only a Sheet has no choice: it goes to Drive by definition.
  const DESTS = [
    { value: 'share', label: 'Share…', show: support.share || canWebShare },
    { value: 'folder', label: 'Save to folder…', show: support.saveAs },
    { value: 'drive', label: 'Google Drive', show: support.drive },
    { value: 'download', label: 'Download', show: !hasNative() },
  ].filter((d) => d.show !== false)
  const DEST_KEYS = new Set(DESTS.map((d) => d.value))

  let fmt = $state(FORMATS.some((f) => f.value === getPref('dt_export_fmt', '')) ? getPref('dt_export_fmt', '') : 'csv')
  let dest = $state(DEST_KEYS.has(getPref('dt_export_dest', '')) ? getPref('dt_export_dest', '') : (DESTS[0]?.value || 'download'))
  let showDest = $derived(fmt !== 'sheet' && DESTS.length > 1)
  let needsDrive = $derived(fmt === 'sheet' || (fmt !== 'sheet' && dest === 'drive'))

  // ---- the report this export is over (the screen's, until you change the period) ----
  let rng = $state(rangeKey)
  let rFrom = $state(from || '')
  let rTo = $state(to || '')
  let rep = $state(report)
  let busy = $state(false)
  let seq = 0
  function curRange() { return rng === 'all' ? [rFrom || null, rTo || null] : rangeFor(rng) }
  async function reloadReport() {
    const s = ++seq
    const [f, t] = curRange()
    busy = true
    try {
      const r = await mileageReportLocal(f, t, null)
      if (s === seq) rep = r
    } catch (e) {
      if (s === seq) toast('Could not read that period', 'bad')
    } finally {
      if (s === seq) busy = false
    }
  }
  function setRng(v) {
    rng = v
    if (v !== 'all') { const [f, t] = rangeFor(v); rFrom = f; rTo = t }
    reloadReport()
  }
  let rangeLabel = $derived(
    rng === 'all' && (rFrom || rTo) ? `${rFrom || 'start'} → ${rTo || 'today'}`
      : (MILEAGE_RANGES.find((r) => r.value === rng) || {}).label || '')

  // ---- include: carried in from the ledger's card filter, then yours to change ----
  // (An excluded drive has no tag_id either — `rowClass` is the only safe way to tell the
  // three apart, and it's the same gate the CSV writer uses.)
  let exportTags = $state(
    filter === 'unclassified' || filter === 'excluded' ? new Set()
      : filter !== '' && filter != null ? new Set([filter])
      : new Set(tags.map((t) => t.id)))
  let exportUntagged = $state(
    filter === 'unclassified' ? true
      : filter === '' ? getPref('dt_export_untagged', '0') === '1'
      : false)
  let exportExcluded = $state(filter === 'excluded')
  let veh = $state(vehFilter)
  let q = $state(search || '')
  let selectedOnly = $state((pick?.size || 0) > 0)

  function toggleTag(id) {
    const next = new Set(exportTags)
    next.has(id) ? next.delete(id) : next.add(id)
    exportTags = next
  }

  let counts = $derived.by(() => {
    const byTag = new Map()
    let untagged = 0, excluded = 0
    for (const r of rep?.rows || []) {
      const c = rowClass(r)
      if (c === 'excluded') excluded++
      else if (c === 'untagged') untagged++
      else byTag.set(r.tag_id, (byTag.get(r.tag_id) || 0) + 1)
    }
    return { byTag, untagged, excluded }
  })
  // How many of the ledger's selected drives actually fall in this export's period — the honest
  // number, since changing the period here can leave some of them behind.
  let selInRange = $derived.by(() => {
    if (!pick?.size) return 0
    const ids = new Set(pick.ids)
    return (rep?.rows || []).filter((r) => ids.has(r.id)).length
  })

  const VEH_OPTS = [{ value: null, label: 'All vehicles' }, ...vehicles.map((v) => ({ value: v.id, label: v.name || 'Vehicle' }))]

  // ---- format ----
  let dateFmt = $state(getPref('dt_export_datefmt', 'iso'))
  const DATE_FMTS = [
    { value: 'iso', label: 'ISO (2026-07-12)' },
    { value: 'us', label: 'US (07/12/2026)' },
    { value: 'long', label: 'Long (Jul 12, 2026)' },
  ]
  let fname = $state('') // blank = the automatic name
  let colOn = $state(readCols())
  let colOrder = $state(readOrder())
  function readCols() {
    try {
      const v = JSON.parse(getPref('dt_export_columns', '') || 'null')
      if (v && typeof v === 'object') return { ...EXPORT_COL_DEFAULTS, ...v }
    } catch (e) {}
    return { ...EXPORT_COL_DEFAULTS }
  }
  function readOrder() {
    let ord = []
    try {
      const v = JSON.parse(getPref('dt_export_order', '') || 'null')
      if (Array.isArray(v)) ord = v.filter((k) => EXPORT_COLUMNS.includes(k))
    } catch (e) {}
    for (const k of EXPORT_COLUMNS) if (!ord.includes(k)) ord.push(k)
    return ord
  }
  let onCols = $derived(colOrder.filter((k) => colOn[k]))
  let offCols = $derived(colOrder.filter((k) => !colOn[k]))
  function toggleCol(k) {
    if (colOn[k] && onCols.length === 1) return toast('An export needs at least one column', 'bad')
    colOn = { ...colOn, [k]: !colOn[k] }
  }
  function moveCol(i, dir) {
    const j = i + dir
    if (j < 0 || j >= colOrder.length) return
    const next = colOrder.slice()
    ;[next[i], next[j]] = [next[j], next[i]]
    colOrder = next
  }

  // ---- the rows, the report over them, and the picture of the file ----
  // A selection is a scope of its own: it says "these exact drives", so it overrides the
  // include/vehicle/search filters rather than intersecting with them.
  let picked = $derived(selectedOnly && selInRange > 0)
  let rows = $derived.by(() => {
    const universe = rep?.rows || []
    if (picked) {
      const ids = new Set(pick.ids)
      return universe.filter((r) => ids.has(r.id))
    }
    let all = universe.filter((r) => {
      const c = rowClass(r)
      if (c === 'tagged') return exportTags.has(r.tag_id)
      if (c === 'untagged') return exportUntagged
      return exportExcluded
    })
    if (veh != null) all = all.filter((r) => r.vehicle_id === veh)
    return filterRows(all, q, tags)
  })
  let flags = $derived(picked
    ? { includeUntagged: true, includeExcluded: true } // the selection already decided
    : { includeUntagged: exportUntagged, includeExcluded: exportExcluded })
  let scoped = $derived(reportFromRows(rows, tags, flags))
  let csvOpts = $derived({ dateFmt, columns: colOn, order: colOrder, vehicles: vehMap, ...flags })
  let preview = $derived(mileageCsvPreview(scoped, csvOpts, PREVIEW_N))

  let scopeText = $derived.by(() => {
    if (picked) return `${selInRange} selected drive${selInRange === 1 ? '' : 's'}`
    const parts = []
    parts.push(exportTags.size === tags.length && tags.length ? 'all tags'
      : exportTags.size ? `${exportTags.size} tag${exportTags.size === 1 ? '' : 's'}` : 'no tags')
    if (exportUntagged) parts.push('untagged')
    if (exportExcluded) parts.push('excluded')
    if (veh != null) parts.push(vehMap.get(veh) || 'vehicle')
    if (q.trim()) parts.push(`“${q.trim()}”`)
    return parts.join(' + ')
  })
  let filtersText = $derived(`${rangeLabel} · ${scopeText}`)

  let autoName = $derived.by(() => {
    if (picked) return 'mileage_selected'
    const [f, t] = curRange()
    return `mileage_${f || 'all'}_${t || 'all'}`
  })
  const fileName = (ext) => `${(fname.trim() || autoName).replace(/[^\w.-]+/g, '_')}.${ext}`

  // ---- the three rows (one open at a time) ----
  let open = $state('')
  const toggleSec = (k) => (open = open === k ? '' : k)

  // ---- presets: a whole export (filters + columns + format + destination), named ----
  let presets = $state(readPresets())
  let naming = $state(false)
  let newPresetName = $state('')
  function readPresets() {
    try { const v = JSON.parse(getPref('dt_export_presets', '[]')); return Array.isArray(v) ? v : [] }
    catch (e) { return [] }
  }
  function savePreset() {
    const nm = newPresetName.trim()
    if (!nm) return
    presets = [...presets, {
      id: Date.now(), name: nm,
      cfg: {
        rng, from: rFrom, to: rTo,
        tags: [...exportTags], untagged: exportUntagged, excluded: exportExcluded,
        veh, q, selectedOnly: picked,
        dateFmt, cols: colOn, order: colOrder, fname, fmt, dest,
      },
    }]
    setPref('dt_export_presets', JSON.stringify(presets))
    newPresetName = ''
    naming = false
    toast('Preset saved', 'good')
  }
  function applyPreset(p) {
    const c = p.cfg || {}
    exportTags = new Set(c.tags || [])
    exportUntagged = !!c.untagged
    exportExcluded = !!c.excluded
    veh = c.veh ?? null
    q = c.q || ''
    selectedOnly = !!c.selectedOnly && !!pick?.size
    dateFmt = c.dateFmt || 'iso'
    fname = c.fname || ''
    if (FORMATS.some((f) => f.value === c.fmt)) fmt = c.fmt
    if (DEST_KEYS.has(c.dest)) dest = c.dest
    colOn = { ...EXPORT_COL_DEFAULTS, ...(c.cols || {}) }
    const ord = Array.isArray(c.order) ? c.order.filter((k) => EXPORT_COLUMNS.includes(k)) : []
    for (const k of EXPORT_COLUMNS) if (!ord.includes(k)) ord.push(k)
    colOrder = ord
    if (c.rng && c.rng !== rng) {
      rng = c.rng
      rFrom = c.from || ''
      rTo = c.to || ''
      reloadReport()
    }
    toast(`Loaded “${p.name}”`, 'good')
  }
  function deletePreset(p) {
    presets = presets.filter((x) => x.id !== p.id)
    setPref('dt_export_presets', JSON.stringify(presets))
  }

  // ---- run ----
  function persist() {
    setPref('dt_export_fmt', fmt)
    setPref('dt_export_dest', dest)
    setPref('dt_export_datefmt', dateFmt)
    setPref('dt_export_untagged', exportUntagged ? '1' : '0')
    setPref('dt_export_columns', JSON.stringify(colOn))
    setPref('dt_export_order', JSON.stringify(colOrder))
  }
  async function run() {
    if (needsDrive && !driveConnected) return connectDriveNow()
    if (!rows.length) return toast('Nothing to export', 'bad')
    // Both formats are now just "a generated file + where to send it". The PDF used to fork off
    // here into a system print that the phone's WebView silently ignored; it goes out the same
    // door as the CSV now, and so it actually arrives.
    const pdf = fmt === 'pdf'
    const body = pdf ? buildSummaryPdf() : buildMileageCsv(scoped, csvOpts)
    const mime = pdf ? 'application/pdf' : 'text/csv'
    const name = fileName(pdf ? 'pdf' : 'csv')
    persist()
    if (fmt === 'sheet') {
      if (!exportToDrive(name, 'text/csv', body, true)) return toast('Google Drive is not connected', 'bad')
    } else if (dest === 'download') {
      downloadTextFile(name, mime, body)
    } else if (dest === 'folder') {
      if (!saveFileAs(name, mime, body)) downloadTextFile(name, mime, body)
    } else if (dest === 'drive') {
      if (!exportToDrive(name, mime, body, false)) return toast('Google Drive is not connected', 'bad')
    } else if (dest === 'share') {
      if (!shareFile(name, mime, body) && !(await shareViaWeb(name, mime, body))) return
    }
    onclose?.()
  }
  async function shareViaWeb(name, mime, body) {
    try {
      const file = new File([body], name, { type: mime })
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return true }
      toast('Sharing not available here', 'bad')
      return false
    } catch (e) { return false } // user dismissed the share sheet
  }
  function connectDriveNow() {
    connectDrive()
    toast('Finish connecting Google Drive, then export again', 'good')
    onclose?.()
  }

  // ---- the PDF summary ----
  // A one-page tax/reimbursement receipt: per-category miles and money, a total, the deductible
  // figure called out. NOT a row dump — that is what the CSV is for, which is why this ignores the
  // dialog's Columns and date-format settings entirely (they describe the CSV, and always did).
  //
  // The numbers are formatted HERE, where `usd` and the report's shape already live; lib/pdf.js
  // takes display strings and only lays them out. An untagged bucket has no rate, so it has no
  // amount — printing $0.00 there would claim you earned nothing on it rather than that nobody
  // has said yet.
  let summaryRows = $derived(
    (scoped.totals || []).map((b) => ({
      name: b.label,
      miles: b.miles.toFixed(1),
      amount: b.tag_id == null ? '-' : usd(b.amount),
    }))
  )
  function buildSummaryPdf() {
    const g = scoped.grand
    return mileageSummaryPdf(
      {
        totals: summaryRows,
        grand: {
          miles: g.miles.toFixed(1),
          amount: usd(g.amount),
          deductible_miles: g.deductible_miles.toFixed(1),
          deductible_amount: usd(g.deductible_amount),
        },
      },
      {
        period: rangeLabel || 'All time',
        scope: scopeText,
        generated: new Date().toLocaleDateString(),
      }
    )
  }
</script>

<Modal title="Export" {onclose}>
  {#snippet head()}
    <div class="bar">
      <Dropdown value={fmt} options={FORMATS} align="left" ariaLabel="File format" onchange={(v) => (fmt = v)} />
      {#if showDest}
        <Dropdown value={dest} options={DESTS} align="left" ariaLabel="Send to" onchange={(v) => (dest = v)} />
      {/if}
      <span class="bar-gap"></span>
      <Button variant="primary" onclick={run} disabled={!rows.length && !(needsDrive && !driveConnected)}>
        {needsDrive && !driveConnected ? 'Connect Drive' : 'Export'}
      </Button>
    </div>
    <p class="scope" class:busy>
      {#if busy}
        Reading {rangeLabel}…
      {:else if !rows.length}
        <span class="none">Nothing matches these filters</span>
      {:else}
        <strong class="num">{preview.total}</strong> drive{preview.total === 1 ? '' : 's'}
        · <span class="num">{distMi1(scoped.grand.miles)}</span> {distUnit()}
        {#if scoped.grand.deductible_amount > 0}
          · <strong class="num money">{usd(scoped.grand.deductible_amount)}</strong>
        {/if}
      {/if}
    </p>
  {/snippet}

  {#if presets.length || !naming}
    <div class="presets">
      {#each presets as p (p.id)}
        <span class="preset">
          <button class="preset-load" onclick={() => applyPreset(p)}>{p.name}</button>
          <button class="preset-x" aria-label="Delete preset {p.name}" onclick={() => deletePreset(p)}>✕</button>
        </span>
      {/each}
      {#if !naming}
        <button class="preset-add" onclick={() => (naming = true)}>＋ Save this export</button>
      {/if}
    </div>
  {/if}
  {#if naming}
    <div class="preset-save">
      <!-- svelte-ignore a11y_autofocus -->
      <input class="dt-input" autofocus placeholder="Preset name (e.g. Quarterly business)"
             bind:value={newPresetName}
             onkeydown={(e) => { if (e.key === 'Enter') savePreset(); if (e.key === 'Escape') naming = false }} />
      <Button onclick={savePreset} disabled={!newPresetName.trim()}>Save</Button>
      <Button variant="ghost" onclick={() => { naming = false; newPresetName = '' }}>Cancel</Button>
    </div>
  {/if}

  <!-- the preview IS the file: tap a header to drop that column, a chip to put it back -->
  {#if offCols.length}
    <div class="ghosts">
      {#each offCols as k (k)}
        <button class="ghost" onclick={() => toggleCol(k)} aria-label="Add column {EXPORT_COL_LABELS[k]}">
          ＋ {EXPORT_COL_LABELS[k]}
        </button>
      {/each}
    </div>
  {/if}
  <!-- The body IS the file you are about to get. The PDF is a per-category receipt, not a row
       dump, so it gets its own preview — showing CSV rows and tap-to-drop CSV columns under a
       "PDF summary" selection described a document that was never going to be produced. -->
  {#if fmt === 'pdf'}
    <div class="pv">
      <div class="pv-scroll">
        <table class="pv-table pdf-pv">
          <thead>
            <tr><th>Category</th><th class="n">Miles</th><th class="n">Amount</th></tr>
          </thead>
          <tbody>
            {#each summaryRows as r}
              <tr><td>{r.name}</td><td class="n">{r.miles}</td><td class="n">{r.amount}</td></tr>
            {/each}
            {#if !summaryRows.length}
              <tr><td class="pv-none" colspan="3">No matching drives</td></tr>
            {/if}
          </tbody>
          <tfoot>
            <tr class="tot">
              <td>Total</td>
              <td class="n">{scoped.grand.miles.toFixed(1)}</td>
              <td class="n">{usd(scoped.grand.amount)}</td>
            </tr>
            <tr class="claim">
              <td>Deductible / reimbursable</td>
              <td class="n">{scoped.grand.deductible_miles.toFixed(1)}</td>
              <td class="n">{usd(scoped.grand.deductible_amount)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p class="pv-rest mut">A one-page receipt over {rows.length} drive{rows.length === 1 ? '' : 's'} — Columns and date format apply to the CSV only.</p>
    </div>
  {:else}
    <div class="pv">
      <div class="pv-scroll">
        <table class="pv-table">
          <thead>
            <tr>
              {#each preview.headers as h, i}
                <th>
                  <button class="colh" onclick={() => toggleCol(preview.keys[i])}
                          aria-label="Remove column {h}">
                    <span>{h}</span>
                    <span class="colx" aria-hidden="true">✕</span>
                  </button>
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each preview.rows as r}
              <tr>{#each r as c}<td>{c}</td>{/each}</tr>
            {/each}
            {#if !preview.rows.length}
              <tr><td class="pv-none" colspan={preview.headers.length || 1}>No matching drives</td></tr>
            {/if}
          </tbody>
        </table>
      </div>
      {#if preview.total > preview.rows.length}
        <p class="pv-rest mut">…and {preview.total - preview.rows.length} more row{preview.total - preview.rows.length === 1 ? '' : 's'}, plus the totals block</p>
      {/if}
    </div>
  {/if}

  <!-- Filters -->
  <button class="disclose" class:open={open === 'filters'} aria-expanded={open === 'filters'}
          onclick={() => toggleSec('filters')}>
    <span class="d-name">Filters</span>
    <span class="d-val mut">{filtersText}</span>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"
         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
  </button>
  {#if open === 'filters'}
    <section class="sec">
      <div class="row">
        <span class="lbl">Period</span>
        <Dropdown value={rng} options={MILEAGE_RANGES} ariaLabel="Period" onchange={setRng} />
      </div>
      {#if rng === 'all'}
        <div class="row">
          <span class="lbl">Dates</span>
          <span class="dates">
            <input class="dt-input" type="date" aria-label="From" bind:value={rFrom} onchange={reloadReport} />
            <span class="mut">→</span>
            <input class="dt-input" type="date" aria-label="To" bind:value={rTo} onchange={reloadReport} />
          </span>
        </div>
      {/if}
      {#if vehicles.length}
        <div class="row">
          <span class="lbl">Vehicle</span>
          <Dropdown value={veh} options={VEH_OPTS} ariaLabel="Vehicle" onchange={(v) => (veh = v)} />
        </div>
      {/if}
      <div class="row">
        <span class="lbl">Search</span>
        <input class="dt-input srch" placeholder="Any text in a drive" bind:value={q} />
      </div>

      <span class="sublbl mut">Include</span>
      <div class="list">
        {#if pick?.size}
          <button class="list-row ck" class:picked={picked} aria-pressed={picked}
                  onclick={() => (selectedOnly = !selectedOnly)}>
            <span class="selcheck" class:on={picked} aria-hidden="true"></span>
            <span class="ck-name">Only the {selInRange} selected drive{selInRange === 1 ? '' : 's'}</span>
          </button>
        {/if}
        {#each tags as t (t.id)}
          <button class="list-row ck" class:dim={picked} disabled={picked}
                  aria-pressed={exportTags.has(t.id)} onclick={() => toggleTag(t.id)}>
            <span class="selcheck" class:on={exportTags.has(t.id)} aria-hidden="true"></span>
            <span class="swatch" style="--pc:{t.color}" aria-hidden="true"></span>
            <span class="ck-name">{t.name}</span>
            <span class="ck-count mut num">{counts.byTag.get(t.id) || 0}</span>
          </button>
        {/each}
        <button class="list-row ck" class:dim={picked} disabled={picked}
                aria-pressed={exportUntagged} onclick={() => (exportUntagged = !exportUntagged)}>
          <span class="selcheck" class:on={exportUntagged} aria-hidden="true"></span>
          <span class="ck-name">Untagged drives</span>
          <span class="ck-count mut num">{counts.untagged}</span>
        </button>
        {#if counts.excluded}
          <button class="list-row ck" class:dim={picked} disabled={picked}
                  aria-pressed={exportExcluded} onclick={() => (exportExcluded = !exportExcluded)}>
            <span class="selcheck" class:on={exportExcluded} aria-hidden="true"></span>
            <span class="ck-name">Excluded drives</span>
            <span class="ck-count mut num">{counts.excluded}</span>
          </button>
        {/if}
      </div>
      <p class="hint mut">Excluded drives never count toward the total — they're listed so you can show you reviewed them.</p>
    </section>
  {/if}

  <!-- Columns — CSV only. The PDF is a per-category receipt with a fixed shape, so offering to
       reorder columns it doesn't have would be the same lie the CSV preview was telling. -->
  {#if fmt !== 'pdf'}
  <button class="disclose" class:open={open === 'columns'} aria-expanded={open === 'columns'}
          onclick={() => toggleSec('columns')}>
    <span class="d-name">Columns</span>
    <span class="d-val mut">{onCols.map((k) => EXPORT_COL_LABELS[k]).join(', ')}</span>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"
         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
  </button>
  {#if open === 'columns'}
    <section class="sec">
      <span class="sublbl mut">Tap to include, arrows to reorder</span>
      <div class="list">
        {#each colOrder as k, i (k)}
          <div class="list-row ck colrow">
            <button class="ck-hit" aria-pressed={colOn[k]} onclick={() => toggleCol(k)}>
              <span class="selcheck" class:on={colOn[k]} aria-hidden="true"></span>
              <span class="ck-name">{EXPORT_COL_LABELS[k]}</span>
            </button>
            <span class="ord-pair">
              <button class="ord" disabled={i === 0} onclick={() => moveCol(i, -1)} aria-label="Move {EXPORT_COL_LABELS[k]} up">▲</button>
              <button class="ord" disabled={i === colOrder.length - 1} onclick={() => moveCol(i, 1)} aria-label="Move {EXPORT_COL_LABELS[k]} down">▼</button>
            </span>
          </div>
        {/each}
      </div>
    </section>
  {/if}
  {/if}

  <!-- Format -->
  <button class="disclose" class:open={open === 'format'} aria-expanded={open === 'format'}
          onclick={() => toggleSec('format')}>
    <span class="d-name">Format</span>
    <span class="d-val mut">{(DATE_FMTS.find((d) => d.value === dateFmt) || {}).label} · {fileName(fmt === 'pdf' ? 'pdf' : 'csv')}</span>
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"
         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
  </button>
  {#if open === 'format'}
    <section class="sec">
      <div class="row">
        <span class="lbl">Date</span>
        <Dropdown value={dateFmt} options={DATE_FMTS} ariaLabel="Date format" onchange={(v) => (dateFmt = v)} />
      </div>
      <div class="row">
        <span class="lbl">File name</span>
        <input class="dt-input srch" placeholder={autoName} bind:value={fname} />
      </div>
    </section>
  {/if}
</Modal>

<style>
  /* pinned action bar */
  .bar {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .bar-gap { flex: 1; }
  .scope {
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-13);
    color: var(--text-dim);
  }
  .scope.busy { color: var(--text-mut); }
  .scope strong {
    font-size: var(--fs-15);
    font-weight: var(--fw-bold);
    color: var(--text);
  }
  .scope .money { color: var(--good); }
  .scope .none { color: var(--text-mut); }

  /* presets */
  .presets {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
  }
  .preset {
    display: inline-flex;
    align-items: stretch;
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    background: var(--surface-2);
    overflow: hidden;
  }
  .preset-load {
    border: 0;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    padding: 7px 8px 7px 13px;
    cursor: pointer;
  }
  .preset-x {
    border: 0;
    border-left: 1px solid var(--border);
    background: none;
    color: var(--text-mut);
    font-size: 11px;
    padding: 0 9px;
    cursor: pointer;
  }
  .preset-x:hover { color: var(--bad); }
  .preset-add {
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-pill);
    background: none;
    color: var(--text-mut);
    font: inherit;
    font-size: var(--fs-13);
    padding: 7px 13px;
    cursor: pointer;
  }
  .preset-add:hover { color: var(--accent); border-color: var(--accent); }
  .preset-save {
    display: flex;
    gap: var(--sp-2);
    margin-bottom: var(--sp-3);
  }
  .preset-save .dt-input { flex: 1; min-width: 0; }

  /* the preview — the file itself */
  .ghosts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: var(--sp-2);
  }
  .ghost {
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-pill);
    background: none;
    color: var(--text-mut);
    font: inherit;
    font-size: var(--fs-12);
    padding: 4px 10px;
    cursor: pointer;
  }
  .ghost:hover { color: var(--accent); border-color: var(--accent); }
  .pv {
    padding: var(--sp-2) var(--sp-3) var(--sp-3);
    margin-bottom: var(--sp-4);
    background: var(--surface-2);
    border-radius: var(--r-sm);
  }
  .pv-scroll {
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  .pv-table {
    border-collapse: collapse;
    font-size: var(--fs-12);
  }
  .pv-table th { padding: 0 12px 0 0; }
  .pv-table td {
    text-align: left;
    padding: 5px 12px 5px 0;
    white-space: nowrap;
    border-bottom: 1px solid var(--border);
    color: var(--text-dim);
  }
  /* a header is a button: tapping it drops the column */
  .colh {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    width: 100%;
    border: 0;
    background: none;
    padding: 5px 0;
    border-bottom: 1px solid var(--border);
    color: var(--text-mut);
    font: inherit;
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    white-space: nowrap;
    cursor: pointer;
  }
  .colx {
    opacity: 0;
    font-size: 9px;
    transition: opacity var(--dur-fast) var(--ease);
  }
  .colh:hover { color: var(--bad); }
  .colh:hover .colx { opacity: 1; }
  .pv-none { font-style: italic; color: var(--text-mut); }
  .pv-rest { margin: 8px 0 0; font-size: var(--fs-11); }

  /* the PDF receipt preview — a per-category summary, not the CSV's rows */
  .pdf-pv { width: 100%; }
  .pdf-pv th {
    padding: 0 0 5px;
    text-align: left;
    color: var(--text-mut);
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    border-bottom: 1px solid var(--border);
  }
  .pdf-pv td { padding: 6px 0; white-space: nowrap; }
  .pdf-pv .n { text-align: right; font-variant-numeric: tabular-nums; }
  .pdf-pv tfoot .tot td {
    border-top: 1px solid var(--text-dim);
    border-bottom: 0;
    padding-top: 9px;
    color: var(--text);
    font-weight: var(--fw-semibold);
  }
  .pdf-pv tfoot .claim td {
    border-bottom: 0;
    padding-top: 2px;
    color: var(--text);
    font-weight: var(--fw-bold);
  }

  /* the three rows */
  .disclose {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    width: 100%;
    min-height: 46px;
    padding: 0 var(--sp-3);
    margin-bottom: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    cursor: pointer;
  }
  .d-name {
    flex: none;
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
  }
  .d-val {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-12);
    text-align: right;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .disclose svg {
    flex: none;
    color: var(--text-mut);
    transition: transform var(--dur-fast) var(--ease);
  }
  .disclose.open svg { transform: rotate(180deg); }

  .sec { margin: 0 0 var(--sp-4) var(--sp-2); }
  .hint {
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-11);
  }

  /* checkable rows — the app's own round selcheck */
  .ck {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .ck.dim { opacity: 0.45; }
  .ck-hit {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    flex: 1;
    min-width: 0;
    border: 0;
    background: none;
    padding: 0;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .ck-name {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-14);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ck-count { font-size: var(--fs-12); flex: none; }
  .swatch {
    flex: none;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--pc, var(--text-mut));
  }
  .colrow { cursor: default; }
  .ord-pair { display: flex; gap: 2px; flex: none; }
  .ord {
    width: 28px;
    height: 24px;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-3);
    color: var(--text-dim);
    font-size: 9px;
    cursor: pointer;
  }
  .ord:disabled { opacity: 0.3; cursor: default; }

  /* label → control rows */
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    min-height: 42px;
  }
  .lbl {
    flex: none;
    font-weight: var(--fw-medium);
  }
  .dates {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .dates .dt-input {
    min-width: 0;
    font-size: var(--fs-13);
  }
  .srch {
    flex: 1;
    min-width: 0;
    max-width: 62%;
  }
  .sublbl {
    display: block;
    margin: var(--sp-3) 0 var(--sp-2);
    font-size: var(--fs-12);
  }
</style>
