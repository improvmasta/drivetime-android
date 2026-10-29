<script>
  import { onMount, onDestroy } from 'svelte'
  import { get } from 'svelte/store'
  import { querystring } from 'svelte-spa-router'
  import QRCode from 'qrcode'
  import { refreshNotices } from '../lib/notify.js'
  import { api, initServerFromNative, getSyncMode, setSyncMode } from '../lib/api.js'
  import { requestServerRestore } from '../lib/sync.js'
  import { toast, vehicles } from '../lib/stores.js'
  import { theme, setTheme } from '../lib/theme.js'
  import { openWizard } from '../lib/firstrun.js'
  import { isTrackingOn, isTrackingStalled, startGraceUntil } from '../lib/tracking.js'
  import {
    hasNative, nativeConn, liveState,
    getSettings, getStatus, automationHelp,
    setSetting, setTracking, setMode,
    requestPermission, requestBatteryExemption, openOemPage, dismissKillWarning,
    scanPairingQr, pastePairing, testConnection,
    openLog, reportProblem, exportBackup, importBackup,
    getBackupStatus, pickBackupFolder, clearBackupFolder,
    connectDrive, disconnectDrive, backupNow, exportBackupFile, restoreBackup,
  } from '../lib/native.js'
  import { getUnits, setUnits, getClock, setClock } from '../lib/units.js'
  import { pushSnapshot, downloadSnapshotFile, importSnapshotBlob } from '../lib/backup.js'
  import { refreshVehicles } from '../lib/vehicles.js'
  import Card from '../components/Card.svelte'
  import Button from '../components/Button.svelte'
  import SegmentedControl from '../components/SegmentedControl.svelte'
  import Dropdown from '../components/Dropdown.svelte'
  import TextField from '../components/TextField.svelte'
  import Tabs from '../components/Tabs.svelte'
  import Switch from '../components/Switch.svelte'
  import ConfirmDialog from '../components/ConfirmDialog.svelte'
  import NavEditor from '../components/NavEditor.svelte'
  import VehicleSection from '../components/VehicleSection.svelte'

  // Two entirely separate surfaces sharing this route:
  //  • In the app (native shell present) this is the tabbed **Settings** screen — app prefs
  //    (General: theme, tab editor, setup wizard; Notifications: every alert the app can post)
  //    plus every tracker setting rolled in as real, in-tab controls (Tracking —
  //    logging/mode/permissions/vehicles — plus Backup and Advanced, where the optional
  //    server block lives). Values render + persist over
  //    the DrivetimeNative bridge; the genuinely-native flows (permission prompts, BT pairing,
  //    backup pickers, the QR scanner, APK updates) fire in place from their tab — no separate
  //    native screen to jump to.
  //  • In a plain browser this is the minimal **website** settings — appearance, the
  //    bottom-nav editor, and a Pair-a-device card. No account/login (device-token only).
  const native = hasNative()
  const conn = nativeConn()

  const PLAY_URL = 'https://play.google.com/store/apps/details?id=org.jupiterns.drivetime'

  // Two dark themes, deliberately: `dark` is the lifted slate panel, `oled` drops the same
  // panel to true black so an OLED screen powers the pixels down. `system` resolves to dark,
  // never oled (theme.js) — true black is a choice, not something the OS should make for you.
  // `bg`/`card` are literal colours, not tokens: a swatch has to show the theme it OFFERS,
  // not the theme currently applied. They mirror tokens.css's :root / [data-theme] blocks;
  // System splits its swatch light|dark because that's exactly what it means.
  const THEMES = [
    { value: 'light', label: 'Light', bg: '#eef2f8', card: '#ffffff' },
    { value: 'dark', label: 'Dark', bg: '#0f141b', card: '#161d26' },
    { value: 'oled', label: 'OLED', bg: '#000000', card: '#0c0f14' },
    {
      value: 'system', label: 'System',
      bg: 'linear-gradient(105deg, #eef2f8 0 50%, #0f141b 50%)',
      card: 'linear-gradient(105deg, #ffffff 0 50%, #161d26 50%)',
    },
  ]
  // The raw preference ('system' included) so the control can show System selected.
  let themeValue = $derived(['light', 'dark', 'oled', 'system'].includes($theme) ? $theme : 'system')

  // ---- app-settings tabs (native only) ----
  // Five tabs don't fit as text pills on a phone, so the strip is icon-over-label and scrolls
  // rather than crushing itself (Tabs variant="stack") — there's room for a sixth.
  const TAB_ICONS = {
    general: ['M4 7h5.5', 'M13.5 7H20', 'M13.5 7a2 2 0 1 0-4 0 2 2 0 0 0 4 0',
              'M4 17h9', 'M17 17h3', 'M17 17a2 2 0 1 0-4 0 2 2 0 0 0 4 0'],
    notifications: ['M6 9.5a6 6 0 0 1 12 0c0 3.9 1.2 5.4 2 6.5H4c.8-1.1 2-2.6 2-6.5',
                    'M10 19a2 2 0 0 0 4 0'],
    tracking: ['M12 21c4.5-4.4 7-7.8 7-11a7 7 0 1 0-14 0c0 3.2 2.5 6.6 7 11z',
               'M14.5 9.8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0'],
    backup: ['M3.5 6A1.5 1.5 0 0 1 5 4.5h14A1.5 1.5 0 0 1 20.5 6v3h-17z',
             'M5 9v9.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V9', 'M10 13h4'],
    advanced: ['M8 8l-4 4 4 4', 'M16 8l4 4-4 4', 'M13.5 5l-3 14'],
  }
  const TABS = [
    { value: 'general', label: 'General', icon: TAB_ICONS.general },
    { value: 'tracking', label: 'Tracking', icon: TAB_ICONS.tracking },
    { value: 'notifications', label: 'Notifications', icon: TAB_ICONS.notifications },
    { value: 'backup', label: 'Backup', icon: TAB_ICONS.backup },
    { value: 'advanced', label: 'Advanced', icon: TAB_ICONS.advanced },
  ]
  // Settings always opens on General. It used to reopen on the tab you left it on, which meant
  // leaving and coming back dropped you somewhere you didn't ask for — a settings screen should
  // have one front door.
  //
  // ONE exception, and it is not a memory: an explicit `?tab=` in the URL. A link that says
  // "notification settings" has to land on the notification settings, and until now nothing could
  // say that — every notification in the app deep-linked to the bare `/settings` and dumped you on
  // General to go find the tab yourself. This is a destination someone asked for, not a place we
  // put them back. (`?from=` on /drive is the same idiom — App.svelte:71.)
  const TAB_KEYS = new Set(TABS.map((t) => t.value))
  const askedFor = new URLSearchParams(get(querystring) || '').get('tab')
  let tab = $state(TAB_KEYS.has(askedFor) ? askedFor : 'general')

  // Units & clock — pure DISPLAY prefs (lib/units.js), so they go through prefs/localStorage,
  // NOT setSetting()/the native bridge: the tracker records mph + km regardless of how you
  // read them. Distance and speed move together — nobody wants miles with km/h — so it's one
  // Miles/Kilometers switch, not two. Changing either remounts the route (see App.svelte's
  // {#key $unitsVersion}), which lands back on this tab since 'general' is the default.
  const UNITS = [
    { value: 'imperial', label: 'Miles' },
    { value: 'metric', label: 'Kilometers' },
  ]
  const CLOCKS = [
    { value: 'auto', label: 'Auto' },
    { value: '12', label: '12h' },
    { value: '24', label: '24h' },
  ]
  let unitsValue = $state(getUnits())
  let clockValue = $state(getClock())
  const pickUnits = (v) => { unitsValue = v; setUnits(v) }
  const pickClock = (v) => { clockValue = v; setClock(v) }
  let advancedOpen = $state(false)
  let serverOpen = $state(false)
  let reportNote = $state('')

  // Insights: the explicit full leg-graph rebuild (the tick only inserts incrementally).
  let legGraphBusy = $state(false)
  async function rebuildLegGraph() {
    legGraphBusy = true
    try {
      const m = await import('../lib/leggraph.js')
      await m.resetGraph()
      await m.getGraph({ force: true })
      toast('Leg graph rebuilt')
    } catch (e) {
      toast("Couldn't rebuild the leg graph", 'bad')
    } finally {
      legGraphBusy = false
    }
  }

  // Every destructive prompt on this screen goes through the app's own ConfirmDialog. A browser
  // `confirm()` renders the OS dialog — a white box in a dark app, with no theme to inherit.
  // `{ …ConfirmDialog props, run }`; null = closed.
  let ask = $state(null)
  async function sendReport() {
    // A storage line rides along: real-world quota/usage + whether persistence was
    // granted is exactly what an eviction bug report needs and nobody thinks to include.
    let note = reportNote
    try {
      const est = await navigator.storage?.estimate?.()
      const persisted = await navigator.storage?.persisted?.()
      if (est?.quota) {
        note = `[storage: ${(est.usage / 1048576).toFixed(1)} MB used of ` +
          `${(est.quota / 1073741824).toFixed(1)} GB, persisted=${persisted}]\n${note}`
      }
    } catch (e) {}
    // Native: the shell composes the email (log attached). Browser: plain mailto.
    if (!reportProblem(note)) {
      const subject = encodeURIComponent('drivetime problem report')
      const body = encodeURIComponent(note || '(describe what went wrong)')
      window.location.href = `mailto:lindsay@jupiterns.org?subject=${subject}&body=${body}`
    }
    reportNote = ''
    toast('Report ready to send — finish it in your email app')
  }
  let automationOpen = $state(false)

  // Timing defaults mirror drivetime-android
  // app/src/main/java/org/jupiterns/drivetime/Settings.kt — used by "Reset to defaults".
  const TIMING_DEFAULTS = {
    interval_sec: 3,
    idle_interval_sec: 20,
    light_interval_sec: 60,
    driving_upload_interval_sec: 10,
    upload_interval_sec: 45,
    stationary_stop_min: 5,
  }
  function resetTiming() {
    if (!form) return
    for (const [k, v] of Object.entries(TIMING_DEFAULTS)) {
      form[k] = v
      setSetting(k, String(v))
    }
  }

  // --- native state, polled from the bridge ---
  // `s`   — full settings snapshot (display of derived flags, device names, mode).
  // `form`— the editable copy the inputs bind to, seeded once so a poll can't clobber a
  //         field mid-edit; re-seeded after a pairing action changes the server URL.
  // `st`  — live status (permissions, battery, connection, warnings, test result).
  // `live`— the logger snapshot (tier/speed/OBD) for the status lines.
  let s = $state(null)
  let form = $state(null)
  let st = $state(null)
  let live = $state(null)
  let cheat = $state('')
  let poll = null
  let pasteToken = $state('')
  // "The user asked for tracking and the service is not running" — recomputed in refresh()
  // rather than $derived, on purpose: the condition depends on wall-clock time (startGrace),
  // and a $derived would only recompute when one of its signals *changed value*. `live.logging`
  // sitting at false is exactly the case we must catch, and it would never re-fire.
  let trackingStalled = $state(false)
  // Suppress the stalled warning for a beat after a user-initiated start: applyMode returns
  // before LocationService.onCreate has flipped LiveState.logging, and a normal start must
  // never flash red. Nothing here may accuse the app of dying on thin evidence (Health.kt).
  let startGrace = 0

  // ---- backup & restore (BACKUP.md) ----
  // `bk` is live shell status (polled); `bkForm` is the editable copy, seeded once like
  // `form` so the 1.5s poll can't snap a control back mid-change.
  let bk = $state(null)
  let bkForm = $state(null)
  let driveSetupOpen = $state(false)
  let driveClientId = $state('')
  let webImportInput = $state(null)

  const BK_SCHEDULES = [
    { value: 'off', label: 'Off' },
    { value: 'daily', label: 'Daily' },
    { value: 'weekly', label: 'Weekly' },
    { value: 'drive', label: 'Each Drive' },
  ]
  const BK_KEEPS = [3, 7, 14, 30].map((k) => ({ value: k, label: `Last ${k}` }))

  function setBkSchedule(v) {
    bkForm.schedule = v
    setSetting('backup_schedule', v)
  }
  function setBkKeep(v) {
    bkForm.keep = v
    setSetting('backup_keep', String(v))
  }
  function saveDriveClientId() {
    const v = driveClientId.trim()
    if (!v) return
    setSetting('backup_drive_client_id', v)
    toast('Client ID saved — now connect your account', 'good')
  }
  let bkHasDest = $derived(!!bk && (bk.folderSet || bk.driveConnected))
  async function doBackupNow() {
    if (!bkHasDest) { toast('Pick a folder or connect Google Drive first', 'bad'); return }
    toast('Backing up…')
    await pushSnapshot()   // hand the shell fresh data before it builds the archive
    backupNow()
  }
  async function doExportFile() {
    toast('Preparing backup…')
    await pushSnapshot()
    exportBackupFile()
  }
  function doRestore() {
    ask = {
      title: 'Restore from a backup?',
      message: 'This replaces everything in the app — drives, tags, places, and settings — with the backup’s contents.',
      confirmLabel: 'Restore',
      run: restoreBackup,
    }
  }

  // ---- sync mode (LOCAL_FIRST.md): "just up" vs "up + down" ----
  // The phone works fully without a server; a paired one is a live backup by default
  // ("just up"). Two-way is the explicit advanced mode that also pulls edits made on the
  // server's web UI (LWW-guarded on the way in). Native-only: a plain browser IS the
  // server's own view and always pulls.
  const SYNC_MODES = [
    { value: 'up', label: 'Backup only' },
    { value: 'two', label: 'Two-way' },
  ]
  let syncMode = $state(getSyncMode())
  function pickSyncMode(v) {
    syncMode = v
    setSyncMode(v)
  }
  // Restore from the server — the new-phone path, and the ONLY thing that lets a pull
  // delete local rows. Everything routine is incremental and additive.
  function doServerRestore() {
    ask = {
      title: 'Restore from the server?',
      message: 'This pulls the server’s full copy into the app and removes local records the server doesn’t have. For setting up a new or wiped phone — your unsynced edits, if any, are kept where they’re newer.',
      confirmLabel: 'Restore',
      run: () => {
        toast('Restoring from server…')
        requestServerRestore().then(() => toast('Restore synced', 'good')).catch(() => {})
      },
    }
  }
  function doDisconnectDrive() {
    ask = {
      title: 'Disconnect Google Drive?',
      message: 'Scheduled backups to Drive stop. The files already there stay.',
      confirmLabel: 'Disconnect',
      run: disconnectDrive,
    }
  }
  function fmtWhen(ms) {
    if (!ms) return 'never'
    return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  }

  // Browser (no shell): the snapshot itself downloads/imports as a file.
  async function doWebExport() {
    try { await downloadSnapshotFile(); toast('Backup downloaded', 'good') }
    catch (e) { toast('Export failed: ' + (e?.message || e), 'bad') }
  }
  function doWebImport(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    ask = {
      title: 'Restore from this backup?',
      message: 'This replaces everything stored in this browser with the backup’s contents.',
      confirmLabel: 'Restore',
      run: () => runWebImport(f),
    }
  }
  async function runWebImport(f) {
    try {
      await importSnapshotBlob(f)
      toast('Restored — reloading…', 'good')
      setTimeout(() => location.reload(), 600)
    } catch (err) {
      toast('Restore failed: ' + (err?.message || err), 'bad')
    }
  }

  function seedForm(snap) {
    form = {
      serverUrl: snap.serverUrl ?? '',
      control_token: snap.control_token ?? '',
      drive_by_speed: !!snap.drive_by_speed,
      motion_onset: !!snap.motion_onset,
      auto_trip: !!snap.auto_trip,
      alerts_enabled: !!snap.alerts_enabled,
      notif_driving_only: !!snap.notif_driving_only,
      notify_drive_complete: !!snap.notify_drive_complete,
      notify_gas_stop: !!snap.notify_gas_stop,
      notify_digest: !!snap.notify_digest,
      notify_tracking_health: !!snap.notify_tracking_health,
      notify_backup_health: !!snap.notify_backup_health,
      notify_apply_usual: !!snap.notify_apply_usual,
      notify_coverage_gap: !!snap.notify_coverage_gap,
      notify_auth_failed: !!snap.notify_auth_failed,
      // The in-app column defaults ON, so it is seeded with `!== false` rather than `!!` — an
      // older shell that doesn't report these keys at all must read as "on" (which is what it
      // does), not as "off", or upgrading the SPA ahead of the APK would empty the bell.
      notify_drive_complete_inapp: snap.notify_drive_complete_inapp !== false,
      notify_gas_stop_inapp: snap.notify_gas_stop_inapp !== false,
      notify_apply_usual_inapp: snap.notify_apply_usual_inapp !== false,
      notify_digest_inapp: snap.notify_digest_inapp !== false,
      notify_check_engine_inapp: snap.notify_check_engine_inapp !== false,
      notify_tracking_health_inapp: snap.notify_tracking_health_inapp !== false,
      notify_coverage_gap_inapp: snap.notify_coverage_gap_inapp !== false,
      notify_backup_health_inapp: snap.notify_backup_health_inapp !== false,
      notify_auth_failed_inapp: snap.notify_auth_failed_inapp !== false,
      digest_day: snap.digest_day ?? 1,
      digest_time: snap.digest_time || '18:00',
      interval_sec: snap.interval_sec ?? 0,
      idle_interval_sec: snap.idle_interval_sec ?? 0,
      light_interval_sec: snap.light_interval_sec ?? 0,
      upload_interval_sec: snap.upload_interval_sec ?? 0,
      driving_upload_interval_sec: snap.driving_upload_interval_sec ?? 0,
      stationary_stop_min: snap.stationary_stop_min ?? 0,
    }
  }

  function refresh() {
    const snap = getSettings()
    if (snap) {
      s = snap
      if (!form) seedForm(snap)
    }
    st = getStatus()
    live = liveState()
    bk = getBackupStatus()
    if (bk && !bkForm) bkForm = { schedule: bk.schedule || 'off', keep: bk.keep || 7 }
    // `live` is null in a browser and null on any bridge error (invokeJson never returns {}),
    // so "we can't see the logger" stays distinct from "the logger is dead" and only the
    // latter is ever reported — see lib/tracking.js.
    trackingStalled = isTrackingStalled(s, live, startGrace)
  }

  // Pull a fresh server URL into the form after a pairing action changes it natively.
  function reseedServer() {
    const snap = getSettings()
    if (snap) { s = snap; if (form) form.serverUrl = snap.serverUrl ?? '' }
    // Re-read the API base + auth header from the bridge so a changed/paired server takes
    // effect NOW — it used to apply only on the next app launch, which made every server
    // change look broken until a restart.
    initServerFromNative()
  }

  onMount(() => {
    if (native) {
      refresh()
      cheat = automationHelp()
      poll = setInterval(refresh, 1500)
      // The Tracking tab's badge says "you have no vehicle" — it has to be true from the moment
      // Settings opens, not only once you've been to the tab that fills the store.
      refreshVehicles()
    } else {
      loadWeb()
    }
  })
  onDestroy(() => { if (poll) clearInterval(poll) })

  // ---- writes ----
  function setNum(key) {
    const v = Math.max(0, parseInt(form[key], 10) || 0)
    form[key] = v
    setSetting(key, String(v))
  }
  function setBool(key, val) {
    form[key] = val
    setSetting(key, val)
    refresh()
  }
  function saveServerUrl() {
    // Default a scheme-less host to https:// before it's stored — the native side
    // normalizes too (Settings.normalizeServerUrl), but reflecting it here means the
    // field immediately re-reads as what will actually be called.
    let v = (form.serverUrl ?? '').trim().replace(/\/+$/, '')
    if (v && !/^https?:\/\//i.test(v)) v = 'https://' + v
    form.serverUrl = v
    setSetting('server_url', v)
    reseedServer()
    refresh()
  }
  function saveControlToken() { setSetting('control_token', form.control_token ?? '') }

  // Every kind, and its two switches. One list, in one place — the phone has the same list in
  // `Notify.KINDS`, and NOTIFICATIONS.md documents it. The pairing is the point: a kind with only
  // one of the two is the bug this replaced.
  const NOTIF_KINDS = [
    { sys: 'notify_drive_complete', app: 'notify_drive_complete_inapp',
      name: 'Drive completed', desc: '15 minutes after you park, if the drive is untagged.' },
    { sys: 'notify_gas_stop', app: 'notify_gas_stop_inapp',
      name: 'Gas-stop split', desc: 'When two legs look like one drive split by a quick stop.' },
    { sys: 'notify_apply_usual', app: 'notify_apply_usual_inapp',
      name: 'Route defaults', desc: 'When drives match a route you have tagged before.' },
    { sys: 'notify_digest', app: 'notify_digest_inapp',
      name: 'Weekly digest', desc: 'A weekly list of untagged drives. Silent when there are none.' },
    { sys: 'notify_tracking_health', app: 'notify_tracking_health_inapp',
      name: 'App errors', desc: 'When your phone kills the tracker and drives go missing.' },
    { sys: 'notify_coverage_gap', app: 'notify_coverage_gap_inapp',
      name: 'Coverage gaps', desc: 'When the tracker records a window it was not running.' },
    { sys: 'notify_backup_health', app: 'notify_backup_health_inapp',
      name: 'Backup problems', desc: 'When scheduled backups keep failing.' },
    { sys: 'notify_auth_failed', app: 'notify_auth_failed_inapp',
      name: 'Server sign-in', desc: 'When your server rejects the pairing token.' },
    // Check-engine's system key is the legacy `alerts_enabled` — renaming it would silently reset
    // the toggle for every phone that has already set it (the prefs key IS the setting).
    { sys: 'alerts_enabled', app: 'notify_check_engine_inapp',
      name: 'Check-engine alerts', desc: 'Needs a vehicle with an OBD-II adapter.' },
  ]

  // Event notifications (NOTIFICATIONS.md P3). Flipping one ON with the OS permission
  // still ungranted routes straight into the system prompt, so "on" actually means on.
  function setNotify(key, val) {
    setBool(key, val)
    if (val && st?.perms?.some((p) => p.action === 'notifications' && !p.granted)) {
      requestPermission('notifications')
    }
  }

  // The in-app half. No OS permission is involved — this is the app's own bell — so it must NOT
  // route into the notification prompt the way its phone-side twin does. The feed is recomputed
  // from scratch on every refresh, so turning a kind off simply stops it being produced; forcing
  // a refresh here is what makes that visible immediately instead of on the next sync tick.
  function setInApp(key, val) {
    setBool(key, val)
    refreshNotices({ force: true })
  }

  // The weekly digest's slot. Days are `Date.getDay()` numbering (0 = Sunday), which is what
  // the shell's DigestSchedule reads; each write re-arms the worker natively.
  const DIGEST_DAYS = [
    { value: 1, label: 'Monday' }, { value: 2, label: 'Tuesday' }, { value: 3, label: 'Wednesday' },
    { value: 4, label: 'Thursday' }, { value: 5, label: 'Friday' }, { value: 6, label: 'Saturday' },
    { value: 0, label: 'Sunday' },
  ]
  function setDigestDay(v) {
    form.digest_day = v
    setSetting('digest_day', String(v))
  }
  function setDigestTime(e) {
    const v = e.target.value || '18:00'
    form.digest_time = v
    setSetting('digest_time', v)
  }

  function doTracking(on) {
    // Give the foreground service a moment to come up before the pill is allowed to call a
    // start a failure (see startGrace).
    if (on) { startGrace = startGraceUntil(); trackingStalled = false }
    setTracking(on)
    setTimeout(refresh, 300)
  }
  function doMode(m) { setMode(m); setTimeout(refresh, 300) }
  function grant(action) { requestPermission(action) }
  function fixOem() { dismissKillWarning(); openOemPage(); refresh() }
  function doPasteToken() {
    const t = pasteToken.trim()
    if (!t) return
    pastePairing(t)
    pasteToken = ''
    setTimeout(reseedServer, 600)
  }
  function doScan() { scanPairingQr(); setTimeout(reseedServer, 800) }

  // Server sync master switch — disable a configured server without clearing the
  // URL/token (off ⇒ the app runs standalone; the fields stay for turning it back on).
  let serverOn = $derived(!!s?.server_enabled)
  function toggleServer() {
    setSetting('server_enabled', !serverOn)
    setTimeout(() => { reseedServer(); refresh() }, 300)
  }

  // ---- derived status lines ----
  // (The OBD status line moved into VehicleSection — the adapter belongs to a vehicle now.)
  //
  // The master switch (`loggingEnabled`), never `trackingMode` — see lib/tracking.js for the
  // whole story. Deriving it from the mode is what put a green "enabled (idle)" pill and an
  // already-flipped switch in front of a phone whose service had never run: nothing for the
  // user to turn on, because the app said it was on, and the first tap on that switch would
  // have called doTracking(false) and stopped what was never started.
  let trackingOn = $derived(isTrackingOn(s))
  // Mode is a two-step control: Auto (the app decides tier) vs Manual (hold a
  // fixed tier). Under Manual — and for whatever a phone Mode/routine forces —
  // the "Default to" pick decides which fixed tier that is (dense Driving vs
  // light Idle). manualDefault remembers that pick even while Auto is active.
  const MODE_PRIMARY = [
    { value: 'auto', label: 'Auto (recommended)' },
    { value: 'manual', label: 'Manual' },
  ]
  let modePrimary = $derived(s?.trackingMode === 'auto' ? 'auto' : 'manual')
  // Manual resumes the dense Drive tier; the live Idle⇄Drive flip lives in the app
  // header (and the notification), not here.
  function pickPrimary(p) { doMode(p === 'auto' ? 'auto' : 'driving') }

  // Tracking pill — the master switch, plus what the logger is actually DOING.
  //
  // Three states, not two. `trackingStalled` (computed in refresh() off `live.logging`) means the
  // user asked for tracking and the service is not running — the OEM-kill state. It was invisible
  // before: "idle" and "dead" both rendered as a green "enabled (idle)", because the only thing
  // the pill consulted was a pref that defaults to on. A logger that has been killed must not be
  // able to hide behind the word "idle".
  let trackingPill = $derived(
    !trackingOn ? 'off' :
    trackingStalled ? 'not running' :
    live?.driving ? 'enabled (driving)' : 'enabled (idle)'
  )
  // Green only when it is genuinely running; red when it should be and isn't.
  let trackingKind = $derived(!trackingOn ? 'mut' : trackingStalled ? 'bad' : 'good')
  let connState = $derived(st?.conn?.state ?? (conn.standalone ? 'standalone' : 'idle'))
  let connLabel = $derived(
    connState === 'standalone' ? '◌ Standalone' :
    connState === 'connected' ? '✓ Connected' :
    connState === 'reconnecting' ? '⚠ Reconnecting…' :
    connState === 'auth_failed' ? '✕ Auth failed' :
    '• Not connected yet'
  )

  // Status-glyph color roles (reuse the good/warn/bad tokens).
  let connKind = $derived(
    connState === 'connected' ? 'good' :
    connState === 'standalone' ? 'dim' :
    connState === 'reconnecting' ? 'warn' :
    connState === 'auth_failed' ? 'bad' : 'mut'
  )

  // Warn dots on the tab strip so a problem is visible from any tab.
  let trackingBadge = $derived(
    !!st && (!!st.killWarning || (st.perms?.some((p) => !p.granted) ?? false) || !st.batteryExempt)
  )
  // Access & battery is terse when nothing needs doing — only the unresolved items show.
  let badPerms = $derived(st?.perms?.filter((p) => !p.granted) ?? [])
  let trackingHealthy = $derived(
    !!st && !!st.perms && badPerms.length === 0 && !!st.batteryExempt && !st.killWarning
  )
  // The one thing a settings screen must surface from anywhere: tracking can't do its job, or
  // you have no vehicle to file drives against.
  let noVehicles = $derived(native && $vehicles.length === 0)
  let tabsView = $derived(TABS.map((t) =>
    t.value === 'tracking' ? { ...t, badge: trackingBadge || noVehicles }
    : t.value === 'advanced' ? { ...t, badge: connState === 'auth_failed' }
    : t
  ))

  // ================= browser-only pairing (unchanged) =================
  let token = $state('')
  let qrDataUrl = $state('')
  let revealToken = $state(false)

  async function makeQr() {
    if (native || !token) return
    const origin = (typeof location !== 'undefined' ? location.origin : '').replace(/\/+$/, '')
    const payload = `drivetime://pair?url=${encodeURIComponent(origin)}&token=${encodeURIComponent(token)}`
    try {
      qrDataUrl = await QRCode.toDataURL(payload, { margin: 1, width: 240, errorCorrectionLevel: 'M' })
    } catch (e) { qrDataUrl = '' }
  }
  async function loadWeb() {
    if (native) return
    try {
      const r = await api.settings()
      token = r.api_token || ''
      await makeQr()
    } catch (e) {}
  }
  async function copyToken() {
    try { await navigator.clipboard.writeText(token); toast('Copied', 'good') }
    catch (e) { toast('Copy failed — reveal and copy manually', 'bad') }
  }
  function rotate() {
    ask = {
      title: 'Rotate the device token?',
      message: 'Every paired phone and browser must pair again with the new token, or sync stops.',
      confirmLabel: 'Rotate',
      run: runRotate,
    }
  }
  async function runRotate() {
    const r = await api.rotateToken()
    if (r.ok) { token = r.data.api_token; revealToken = true; await makeQr(); toast('Rotated — re-pair your devices', 'good') }
    else toast('Rotate failed (' + r.status + ')', 'bad')
  }
</script>

<div class="page-head">
  <div class="page-titles"><h1>Settings</h1></div>
</div>

<!-- shared by the app's General tab and the website's Appearance card — the same two prefs
     either way, since they're display-side and have nothing to do with the tracker. -->
{#snippet unitRows()}
  <div class="row">
    <span class="lbl">Distance &amp; speed
      <small>Miles and mph, or kilometers and km/h.</small>
    </span>
    <SegmentedControl options={UNITS} value={unitsValue} size="sm" onchange={pickUnits} />
  </div>
  <div class="row">
    <span class="lbl">Clock
      <small>Auto follows your phone's locale.</small>
    </span>
    <SegmentedControl options={CLOCKS} value={clockValue} size="sm" onchange={pickClock} />
  </div>
{/snippet}

{#if native}
  <!-- ============ APP SETTINGS (tabbed, in-place) ============ -->
  <div class="settings">
    {#if st?.killWarning}
      <!-- Above the strip: tracking silently dying is the worst failure — surface it from any tab. -->
      <div class="alert" role="alert">
        <span class="alert-ico" aria-hidden="true">⚠</span>
        <div class="alert-body">
          <p>{st.killWarning}</p>
          <Button size="sm" onclick={fixOem}>Fix this setting</Button>
        </div>
      </div>
    {/if}
    <Tabs tabs={tabsView} bind:value={tab} variant="stack" />

    {#if tab === 'general'}
      <!-- Theme + Setup share one surface, split by a divider, so the shorter side never floats
           as an unbalanced empty box next to the taller one. (Version/Updates used to hold the
           right column; they're facts about the build, not preferences, so they moved to
           Advanced → About and the wizard took the space.) -->
      <Card>
        <div class="duo">
          <div class="duo-col">
            <span class="duo-head">Theme</span>
            <div class="duo-body">
              <!-- Four themes in half a card: a wrapped segmented control turned into a 2×2 grid
                   inside one stadium track, which is not what a pill means. A real 2×2 grid of
                   preview tiles instead — each shows the theme it picks. -->
              <div class="themegrid">
                {#each THEMES as t}
                  <button class="themeopt" class:active={themeValue === t.value}
                    aria-pressed={themeValue === t.value} onclick={() => setTheme(t.value)}>
                    <span class="sw" style="--sw-bg: {t.bg}; --sw-card: {t.card};" aria-hidden="true"></span>
                    <span class="themelbl">{t.label}</span>
                  </button>
                {/each}
              </div>
            </div>
          </div>
          <div class="duo-col">
            <span class="duo-head">Setup</span>
            <div class="duo-body">
              <div class="wizrow">
                <Button size="sm" onclick={openWizard}>Re-Run Wizard</Button>
              </div>
              <p class="mut wizhint">Permissions, vehicle, notifications, pairing.</p>
            </div>
          </div>
        </div>
      </Card>

      <Card title="Units & Display">
        {@render unitRows()}
      </Card>

      <NavEditor />
    {/if}

    {#if tab === 'notifications'}
      <!-- Every notification the app can post, with BOTH of its switches (NOTIFICATIONS.md:
           `Notify` is the single door for the phone; `notify.js` is the single door for the bell).

           Two columns, because they are two different things and the app used to conflate them:
           the one switch this screen had gated only the SYSTEM notification, while the bell inside
           the app showed every kind regardless — so turning "Gas stop" off silenced your phone and
           left the notice in the app anyway, with nothing here admitting it.

           Phone defaults OFF (the app should be quiet until asked) except the two health alerts,
           which report the app failing at its job. In-app defaults ON for everything — that is
           exactly what the bell has always done, and a default of OFF would silently empty it.

           The ongoing drive card is not in here: it IS the tracker, and it lives on Tracking. -->
      <Card title="Notifications">
        <div class="nrow nhead" aria-hidden="true">
          <span></span>
          <span class="ncol">Phone</span>
          <span class="ncol">In app</span>
        </div>
        {#each NOTIF_KINDS as k (k.sys)}
          <div class="nrow">
            <span class="lbl">{k.name}
              <small>{k.desc}</small>
            </span>
            <span class="ncell">
              <Switch on={form?.[k.sys]} label="{k.name} — phone notification"
                onchange={() => setNotify(k.sys, !form[k.sys])} />
            </span>
            <span class="ncell">
              <Switch on={form?.[k.app]} label="{k.name} — in-app notification"
                onchange={() => setInApp(k.app, !form[k.app])} />
            </span>
          </div>
          {#if k.sys === 'notify_digest' && form?.notify_digest}
            <div class="row">
              <span class="lbl">Send</span>
              <span class="digest-when">
                <Dropdown options={DIGEST_DAYS} value={form.digest_day} onchange={setDigestDay}
                  ariaLabel="Digest day" />
                <input class="dt-input digest-time" type="time" value={form.digest_time}
                  onchange={setDigestTime} aria-label="Digest time" />
              </span>
            </div>
          {/if}
        {/each}
      </Card>
    {/if}

    {#if tab === 'tracking'}
      <div class="ab-card" class:collapsed={trackingHealthy}>
        <Card title="Access & Battery" pad={!trackingHealthy}>
          {#snippet header()}
            {#if trackingHealthy}
              <!-- Everything granted + battery-exempt + no OEM kill: collapse to a
                   right-justified indicator on the title line, no body. -->
              <span class="headind good">✓ All settings enabled</span>
            {/if}
          {/snippet}
          {#if !trackingHealthy && st}
            <p class="mut hint">Needed to keep logging with the screen off.</p>
            {#if badPerms.length}
              <ul class="checks">
                {#each badPerms as c}
                  <li class="check">
                    <span class="ck no">✗</span>
                    <span class="ck-label">{c.label}</span>
                    <button class="grant" onclick={() => grant(c.action)}>Grant ›</button>
                  </li>
                {/each}
              </ul>
            {/if}
            {#if !st.batteryExempt}
              <Button size="sm" onclick={requestBatteryExemption}>Allow unrestricted battery</Button>
            {/if}
            {#if st.oemLabel}
              <p class="mut note">{st.oemAdvice}</p>
              <Button size="sm" variant="ghost" onclick={openOemPage}>{st.oemLabel}</Button>
            {/if}
          {/if}
        </Card>
      </div>

      <div class="track-card">
        <Card title="Tracking">
          {#snippet header()}
            <!-- status as an indicator (colored text, not a chip that reads as a button),
                 riding the title line between the title and the switch -->
            <span class="headind {trackingKind}">{trackingOn ? '●' : '○'} {trackingPill}</span>
            <Switch on={trackingOn} label="Tracking" onchange={() => doTracking(!trackingOn)} />
          {/snippet}
          <div class="modes" class:off={!trackingOn} aria-disabled={!trackingOn}>
            <div class="moderow">
              <span class="lbl">Mode</span>
              <div class="fullseg">
                <SegmentedControl options={MODE_PRIMARY} value={modePrimary} size="sm" onchange={pickPrimary} />
              </div>
            </div>
          </div>
          <p class="mut note">Auto picks idle vs driving. Manual holds one tier — flip it from the
            header button.</p>
        </Card>
      </div>

      <!-- The car devices live HERE now, owned by the vehicle that has them: the standalone
           "Car Bluetooth" and "OBD-II Adapter" cards are gone. A dongle belongs to a car, not
           to the app, and a two-car household needs the app to know which is which. -->
      <VehicleSection {live} />
    {/if}

    {#if tab === 'backup'}
      <Card title="Backup & Restore">
        {#if bk?.supported}
          {#if bk.lastBackupAt}
            <div class="statusrow {bk.lastBackupOk ? 'good' : 'warn'}">
              Last backup {fmtWhen(bk.lastBackupAt)} — {bk.lastBackupResult}
            </div>
          {/if}

          {#if bkForm}
            <div class="moderow bk-sched">
              <span class="lbl">Automatic Backup</span>
              <div class="fullseg">
                <SegmentedControl options={BK_SCHEDULES} value={bkForm.schedule} size="sm"
                  onchange={setBkSchedule} />
              </div>
            </div>
            {#if bkForm.schedule !== 'off'}
              <div class="row">
                <span class="lbl">Keep
                  <small>Older backups are deleted, per destination.</small>
                </span>
                <Dropdown options={BK_KEEPS} value={bkForm.keep} onchange={setBkKeep}
                  ariaLabel="Backups to keep" />
              </div>
            {/if}
          {/if}

          <div class="dest">
            <span class="dest-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
                stroke-width="1.8" stroke-linejoin="round">
                <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.3l2 2h8.7A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11z"/>
              </svg>
            </span>
            <span class="dest-main">
              <span class="dest-name">Backup Folder</span>
              <small class="dest-sub">{bk.folderSet ? bk.folderName || 'Selected' : 'Not set'}</small>
            </span>
            <span class="bk-actions">
              <Button size="sm" onclick={pickBackupFolder}>{bk.folderSet ? 'Change…' : 'Choose…'}</Button>
              {#if bk.folderSet}
                <Button size="sm" variant="ghost" onclick={clearBackupFolder}>Forget</Button>
              {/if}
            </span>
          </div>

          <div class="dest">
            <span class="dest-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20">
                <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/>
                <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/>
                <path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/>
                <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z"/>
              </svg>
            </span>
            <span class="dest-main">
              <span class="dest-name">Google Drive</span>
              <small class="dest-sub">
                {#if bk.driveConnected}{bk.driveAccount || 'Connected'}
                {:else if bk.driveClientIdSet}Not connected
                {:else}Needs setup (below){/if}
              </small>
            </span>
            <span class="bk-actions">
              {#if bk.driveConnected}
                <Button size="sm" onclick={doDisconnectDrive}>Disconnect</Button>
              {:else if bk.driveClientIdSet}
                <Button size="sm" onclick={connectDrive}>Connect</Button>
              {/if}
            </span>
          </div>

          <!-- Manual OAuth-client setup: only for builds without a baked-in client
               (forks with their own signing key). Testers never see this fold. -->
          {#if !bk.driveConnected && !bk.driveDefaultClient}
            <button class="disclosure" aria-expanded={driveSetupOpen}
              onclick={() => (driveSetupOpen = !driveSetupOpen)}>
              <span class="disc-title">Google Drive Setup</span>
              <span class="chev" class:open={driveSetupOpen} aria-hidden="true">▾</span>
            </button>
            {#if driveSetupOpen}
              <div class="adv">
                <p class="mut hint">Needs an OAuth client ID from your own Google Cloud project:
                  create an Android client with this app’s package name and signing fingerprint,
                  paste it here, then Connect.</p>
                <TextField label="OAuth Client ID" mono bind:value={driveClientId}
                  placeholder="…apps.googleusercontent.com" onchange={saveDriveClientId} />
              </div>
            {/if}
          {/if}

          <div class="pairrow">
            <Button size="sm" variant="outline" onclick={doBackupNow}>Back Up Now</Button>
            <Button size="sm" onclick={doExportFile}>Save to File…</Button>
            <Button size="sm" onclick={doRestore}>Restore…</Button>
          </div>
        {:else}
          <!-- Shell predates the full-data backup protocol: update the app. -->
          <p class="mut note">This app version can’t take full backups — check for updates
            in Advanced → About.</p>
        {/if}
      </Card>
    {/if}

    {#if tab === 'advanced'}
      <!-- Version: a fact about the build, not a preference, so it sits here rather than
           taking half of General. There is no check-for-updates control and there must not
           be one — the app cannot update itself (Play's Device and Network Abuse policy
           forbids any update route but Play), so the only honest thing to show is where
           updates actually come from. -->
      <Card title="About">
        {#snippet header()}
          {#if s?.versionName}<span class="headind mut">v{s.versionName}</span>{/if}
        {/snippet}
        <p class="mut hint">Updates arrive through Google Play.</p>
        <div class="row">
          <span class="lbl">drivetime on Google Play</span>
          <a class="extlink" href={PLAY_URL} target="_blank" rel="noopener">Open ›</a>
        </div>
      </Card>

      <Card title="Diagnostics">
        <p class="mut hint">Service starts, drive detection, OBD, and uploads.</p>
        <Button onclick={openLog}>View Event Log</Button>
      </Card>

      <!-- The leg graph is derived, deletable, rebuildable (INSIGHTS §3): the tick only ever
           inserts incrementally, so the full rebuild lives here as an explicit action. -->
      <Card title="Insights">
        <p class="mut hint">Rebuild the comparable-legs graph from scratch — picks up new
          places, markers and stops as comparison points.</p>
        <Button size="sm" onclick={rebuildLegGraph} disabled={legGraphBusy}>
          {legGraphBusy ? 'Rebuilding…' : 'Rebuild Leg Graph'}</Button>
      </Card>

      <Card title="Report a Problem">
        <p class="mut hint">Opens an email with the diagnostic log attached. Nothing sends until
          you hit Send.</p>
        <TextField placeholder="What went wrong? (optional)" bind:value={reportNote} />
        <div class="pairrow">
          <Button size="sm" onclick={sendReport}>Email a Report</Button>
        </div>
      </Card>

      {#if false}
      <!-- Retired server controls retained temporarily for historical restore support.
           The app always runs locally after the app-only migration.
           The server is optional support (LOCAL_FIRST.md), so it folds away like the other
           expert sections — pairing one is the exception, not part of the normal flow. The
           status indicator rides the closed row so a paired-but-broken server is still visible
           without expanding; the master switch becomes the first row inside.
           Off = standalone without losing the URL/token. No flavor text. -->
      <Card>
        <button class="disclosure" aria-expanded={serverOpen} onclick={() => (serverOpen = !serverOpen)}>
          <span class="disc-title">Server</span>
          <span class="headind {serverOn ? connKind : 'mut'}">{serverOn ? connLabel : '○ Off'}</span>
          <span class="chev" class:open={serverOpen} aria-hidden="true">▾</span>
        </button>
        {#if serverOpen}
          <div class="adv">
            <div class="row">
              <span class="lbl">Server Sync</span>
              <Switch on={serverOn} label="Server sync" onchange={toggleServer} />
            </div>
            <div class="srv-body" class:disabled={!serverOn} aria-disabled={!serverOn}>
              {#if serverOn && st?.conn?.error}<p class="mut err">{st.conn.error}</p>{/if}
              {#if form}
                <TextField label="Server URL" bind:value={form.serverUrl} placeholder="https://drivetime.example.org"
                  onchange={saveServerUrl} />
              {/if}
              <div class="pairrow">
                <Button size="sm" onclick={doScan}>Scan Pairing QR</Button>
                <Button size="sm" onclick={testConnection}>Test Connection</Button>
              </div>
              {#if st?.test?.msg}<p class="mut" class:err={st.test.kind === 'bad'}>{st.test.msg}</p>{/if}
              <div class="tokenrow">
                <TextField mono placeholder="…or paste device token" bind:value={pasteToken} />
                <Button size="sm" onclick={doPasteToken}>Pair</Button>
              </div>
              <div class="moderow">
                <span class="lbl">Sync mode
                  <small>Server — live backup (advanced). The phone works fully without one.
                    Two-way: also pull edits made on the server’s web UI.</small>
                </span>
                <SegmentedControl options={SYNC_MODES} value={syncMode} size="sm"
                  onchange={pickSyncMode} />
              </div>
              <div class="pairrow">
                <Button size="sm" onclick={doServerRestore}>Restore from Server…</Button>
              </div>
            </div>
          </div>
        {/if}
      </Card>
      {/if}

      <Card>
        <button class="disclosure" aria-expanded={advancedOpen} onclick={() => (advancedOpen = !advancedOpen)}>
          <span class="disc-title">Drive Detection &amp; Timing</span>
          <span class="chev" class:open={advancedOpen} aria-hidden="true">▾</span>
        </button>
        {#if advancedOpen && form}
          <div class="adv">
            <div class="row">
              <span class="lbl">Promote to Driving by Speed</span>
              <Switch on={form.drive_by_speed} label="Promote to driving by speed" onchange={() => setBool('drive_by_speed', !form.drive_by_speed)} />
            </div>
            <div class="row">
              <span class="lbl">Motion-Onset Fast Start</span>
              <Switch on={form.motion_onset} label="Motion-onset fast start" onchange={() => setBool('motion_onset', !form.motion_onset)} />
            </div>
            <div class="row">
              <span class="lbl">Auto Start/Stop (Activity)</span>
              <Switch on={form.auto_trip} label="Auto start/stop" onchange={() => setBool('auto_trip', !form.auto_trip)} />
            </div>
            {@render numField('interval_sec', 'GPS Interval — Driving (s)')}
            {@render numField('idle_interval_sec', 'GPS Interval — Stopped (s)')}
            {@render numField('light_interval_sec', 'GPS Interval — Light (s)')}
            {@render numField('driving_upload_interval_sec', 'Upload — Driving (s)')}
            {@render numField('upload_interval_sec', 'Upload — Light (s)')}
            {@render numField('stationary_stop_min', 'Stationary Stop (min)')}
            <div class="pairrow">
              <Button size="sm" variant="ghost" onclick={resetTiming}>Reset to Defaults</Button>
            </div>
          </div>
        {/if}
      </Card>

      <Card>
        <button class="disclosure" aria-expanded={automationOpen} onclick={() => (automationOpen = !automationOpen)}>
          <span class="disc-title">Automation</span>
          <span class="chev" class:open={automationOpen} aria-hidden="true">▾</span>
        </button>
        {#if automationOpen}
          <div class="adv">
            <p class="mut hint">Drive the app from Modes &amp; Routines, Tasker, or Home Assistant.</p>
            {#if form}
              <TextField label="Control Token (optional)" mono bind:value={form.control_token}
                placeholder="gate routine SET/QUERY" onchange={saveControlToken} />
            {/if}
            <!-- The settings-only JSON file, whose keys ARE the routine SET keys — so an export
                 doubles as a routine preset. Distinct from the Backup tab's full-data snapshot;
                 this one carries no drives. -->
            <p class="mut hint">Every setting as a JSON file, keyed like the SET commands above.
              Includes the server token in cleartext.</p>
            <div class="pairrow">
              <Button size="sm" onclick={exportBackup}>Export Settings</Button>
              <Button size="sm" variant="ghost" onclick={importBackup}>Import Settings</Button>
            </div>
            {#if cheat}
              <!-- meant to be copied out, so it opts back in to text selection (base.css) -->
              <pre class="cheat" data-selectable>{cheat}</pre>
            {/if}
          </div>
        {/if}
      </Card>
    {/if}
  </div>
{:else}
  <!-- ============ WEBSITE SETTINGS (minimal) ============ -->
  <!-- `web`: this surface is only ever a desktop browser (the app takes the native branch
       above), so at width its cards tile into two columns instead of stacking in a 640px
       strip with half the page empty beside them. -->
  <div class="settings web">
    <Card title="Appearance">
      <div class="row">
        <span class="lbl">Theme</span>
        <SegmentedControl options={THEMES} value={themeValue} size="sm" onchange={(v) => setTheme(v)} />
      </div>
      {@render unitRows()}
    </Card>

    <NavEditor />

    <Card title="Pair a Device">
      <p class="mut hint">Scan this in the app (<strong>Settings → Advanced → Scan Pairing QR</strong>) to
        point your phone at this server — or paste the device token by hand.</p>
      {#if qrDataUrl}
        <div class="qr"><img src={qrDataUrl} alt="Pairing QR code" width="240" height="240" /></div>
      {/if}
      <div class="tokenrow">
        <input class="dt-input mono" readonly type={revealToken ? 'text' : 'password'} value={token} />
        <Button size="sm" onclick={() => (revealToken = !revealToken)}>{revealToken ? 'Hide' : 'Show'}</Button>
        <Button size="sm" onclick={copyToken}>Copy</Button>
        <Button size="sm" onclick={rotate}>Rotate</Button>
      </div>
      <p class="mut note">One token pairs the phone and opens this dashboard. Rotating it
        un-pairs every device.</p>
    </Card>

    <Card title="Backup">
      <p class="mut hint">Everything this browser holds — drives, markers, tags, places, prefs —
        as one file. The phone app backs itself up separately.</p>
      <div class="pairrow">
        <Button size="sm" onclick={doWebExport}>Download Backup</Button>
        <Button size="sm" variant="ghost" onclick={() => webImportInput?.click()}>Restore…</Button>
      </div>
      <input type="file" accept=".json,.gz,application/json,application/gzip" hidden
        bind:this={webImportInput} onchange={doWebImport} />
    </Card>
  </div>
{/if}

{#if ask}
  <ConfirmDialog title={ask.title} message={ask.message} confirmLabel={ask.confirmLabel}
    onconfirm={() => { const run = ask.run; ask = null; run?.() }}
    oncancel={() => (ask = null)} />
{/if}

{#snippet numField(key, label)}
  <label class="numrow">
    <span class="numlbl">{label}</span>
    <input class="dt-input num" type="number" inputmode="numeric" min="0"
      bind:value={form[key]} onchange={() => setNum(key)} />
  </label>
{/snippet}


<style>
  /* ---- rounding ----
     Settings speaks the app's shape language, unmodified: the radius tokens (--r-sm 6px
     surfaces/controls, --r-pill 8px chips) as they come. It used to override --r-pill to
     999px, which made this one screen a stadium-and-square mishmash — true pill tabs and
     segmented tracks sitting inside 6px cards and buttons.
     The ONE stadium left is the Switch, and that's deliberate: a switch's shape IS its
     affordance, so it owns its radius (Switch.svelte) instead of reading a token. Circles
     survive only where the thing is genuinely round — a knob, a badge dot, a colour dab. */
  .settings {
    max-width: 640px;
  }
  :global(.settings .card) {
    margin-bottom: var(--sp-4);
  }
  /* ---- the website's Settings, at desktop width (styles/base.css → THE WEB PAGE) ----
     Four independent cards stacked in a 640px column left a monitor's worth of empty page
     beside them. They're self-contained objects, so at width they tile: two columns, each card
     as tall as its own content (align-items: start, not a stretched row of equal boxes). The
     app's tabbed branch above is untouched — it keeps the single column a phone wants. */
  @media (min-width: 1024px) and (pointer: fine) {
    .settings.web {
      max-width: none;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--sp-4);
      align-items: start;
    }
    /* the grid's gap does this now — the per-card margin would double it */
    .settings.web :global(.card) {
      margin-bottom: 0;
    }
  }
  .settings :global(.tabstrip) {
    margin-bottom: var(--sp-4);
    box-shadow: var(--sh-sm);
  }
  /* Tabs read as the screen's primary control: bigger + bolder than the stock strip,
     content-weighted widths so "Notifications" gets the room it needs. */
  .settings :global(.tabstrip button) {
    flex: 1 1 auto;
    min-height: 44px;
    padding: 8px 6px;
    font-size: var(--fs-14);
    font-weight: var(--fw-bold);
    white-space: nowrap;
  }
  .settings :global(.seg-item) {
    min-height: 34px;
  }

  /* Theme + Setup: two columns inside ONE card, divided. Each column's title sits on a
     shared top line and its content is centered in the box below — so the shorter Setup
     side reads as a deliberate half, not a top-heavy leftover. */
  .duo {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--sp-4);
    align-items: stretch;
  }
  .duo-col {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    min-width: 0;
  }
  .duo-col + .duo-col {
    border-left: 1px solid var(--border);
    padding-left: var(--sp-4);
  }
  .duo-head {
    min-height: 24px;
    text-align: center;
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    letter-spacing: -0.01em;
    color: var(--text);
  }
  .duo-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-3);
  }
  /* let a segmented control fill its column instead of crowding at intrinsic width */
  .fullseg :global(.seg) {
    display: flex;
    width: 100%;
  }
  .fullseg :global(.seg-item) {
    flex: 1;
    padding-left: 2px;
    padding-right: 2px;
    text-align: center;
  }

  /* ---- theme picker: 2×2 tiles, each previewing the theme it selects ---- */
  .themegrid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--sp-2);
    width: 100%;
  }
  .themeopt {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 7px 6px;
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface-2);
    color: var(--text-dim);
    cursor: pointer;
    transition: border-color var(--dur-fast) var(--ease),
      background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
  }
  .themeopt:hover {
    border-color: var(--border-strong);
    color: var(--text);
  }
  .themeopt.active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--text);
  }
  /* the swatch: the theme's page colour with its card floating on top. Nested inside the
     tile, so its radius steps down from the tile's rather than restating it. */
  .sw {
    position: relative;
    width: 100%;
    height: 30px;
    border-radius: 4px;
    border: 1px solid var(--border-strong);
    background: var(--sw-bg);
    overflow: hidden;
  }
  .sw::after {
    content: '';
    position: absolute;
    left: 5px;
    right: 5px;
    top: 9px;
    bottom: 4px;
    border-radius: 2px;
    background: var(--sw-card);
  }
  .themelbl {
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    white-space: nowrap;
  }

  /* The wizard button fills its half of the duo, lining up with the Theme grid opposite.
     A Button is nowrap by default, and half a card on a 360px phone is ~140px — so it also has
     to be allowed to shrink its padding rather than push its label out through the side. */
  .wizrow {
    display: flex;
    width: 100%;
    min-width: 0;
  }
  .wizrow :global(button) {
    width: 100%;
    min-width: 0;
    justify-content: center;
    padding-left: var(--sp-2);
    padding-right: var(--sp-2);
  }
  .wizhint {
    margin: 0;
    text-align: center;
    font-size: var(--fs-12);
    line-height: 1.45;
  }
  /* an external link styled as the row's action (Play store) */
  .extlink {
    flex: none;
    color: var(--accent);
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    text-decoration: none;
    padding: 5px 10px;
    border-radius: var(--r-pill);
    background: var(--accent-soft);
  }
  .hint {
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-13);
  }
  .note {
    font-size: var(--fs-12);
    margin: var(--sp-3) 0 0;
  }
  .err {
    color: var(--bad, #d3455b);
  }

  /* ---- shared rows ---- */
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    min-height: 40px;
  }
  .row + .row {
    border-top: 1px solid var(--border);
  }

  /* Notifications: one row per kind, two switch columns (phone | in app). A grid rather than a
     flex row, so the two switches line up down the card into columns you can read as columns —
     which is the whole point of showing them together. */
  .nrow {
    display: grid;
    grid-template-columns: 1fr 56px 56px;
    align-items: center;
    gap: var(--sp-2);
    min-height: 44px;
  }
  .nrow + .nrow,
  .nrow + .row,
  .row + .nrow {
    border-top: 1px solid var(--border);
  }
  .ncell {
    display: flex;
    justify-content: center;
  }
  .nhead {
    min-height: 0;
    padding-bottom: var(--sp-1);
  }
  .ncol {
    text-align: center;
    color: var(--text-mut);
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .lbl {
    font-weight: var(--fw-medium);
  }
  /* a switch whose consequence isn't obvious from its name gets one line explaining it */
  .lbl small {
    display: block;
    margin-top: 3px;
    max-width: 46ch;
    font-size: var(--fs-12);
    font-weight: var(--fw-normal);
    line-height: 1.45;
    color: var(--text-mut);
  }
  /* The digest's day + time, one control pair on the right of its row. Both shrink so a
     narrow phone wraps the pair under the label instead of squeezing the time field. */
  .digest-when {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: var(--sp-2);
  }
  /* The time field is the one native picker left in Settings — the OS clock dial is better
     than anything we'd draw. It just has to match the height of the dropdown beside it. */
  .digest-time {
    width: 7.5rem;
    height: 36px;
    padding: 0 10px;
    text-align: center;
    font-size: var(--fs-13);
  }
  /* every dropdown on this screen sits in a 40px row — give it a row-scale target */
  .settings :global(.dd-btn) {
    height: 36px;
    padding: 0 11px;
    font-size: var(--fs-13);
  }
  /* Mode: two stacked full-width segmented controls (Auto/Manual, then the
     Default-to tier), each label sitting over its control so the longer
     "Auto (recommended)" option has room on a phone. */
  .modes {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    padding-top: var(--sp-3);
    border-top: 1px solid var(--border);
  }
  .moderow {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .modes.off {
    opacity: 0.4;
    pointer-events: none;
  }

  /* Tracking card: a larger title with the on/off switch riding its line. */
  .track-card :global(.card-head h3) {
    font-size: var(--fs-20);
  }

  /* header status indicator — plain colored text, deliberately NOT a chip, so it can't
     read as a button. Right-justified against whatever control ends the title line. */
  .headind {
    margin-left: auto;
    flex: none;
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text-mut);
  }
  .headind.good { color: var(--good); }
  .headind.warn { color: var(--warn); }
  .headind.bad { color: var(--bad); }
  .headind.dim { color: var(--text-dim); }
  .headind.mut { color: var(--text-mut); }
  /* a header-riding action button, pushed to the right edge */
  .headbtn {
    margin-left: auto;
    flex: none;
  }

  /* Access & battery, healthy: the card is just its title line (empty, unpadded
     body), so pad the header bottom or the pill clips against overflow:hidden. */
  .ab-card.collapsed :global(.card-head) {
    padding-bottom: var(--sp-4);
  }
  /* a live-status badge — a soft-tinted pill, colour keyed to the state */
  .statusrow {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: var(--r-pill);
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    background: var(--surface-3);
    color: var(--text-dim);
    margin: 0 0 var(--sp-3);
  }
  .statusrow.good { background: var(--good-soft); color: var(--good); }
  .statusrow.warn { background: var(--warn-soft); color: var(--warn); }
  .statusrow.bad { background: var(--bad-soft); color: var(--bad); }
  .statusrow.dim { background: var(--surface-3); color: var(--text-dim); }
  .statusrow.mut { background: var(--surface-3); color: var(--text-mut); }

  /* ---- permission checklist ---- */
  .checks {
    list-style: none;
    margin: 0 0 var(--sp-3);
    padding: 0;
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) 0;
    border-top: 1px solid var(--border);
  }
  .check:first-child {
    border-top: 0;
  }
  .ck {
    width: 1.2em;
    text-align: center;
    font-weight: var(--fw-bold);
  }
  .ck.ok { color: var(--good, #2e9e6b); }
  .ck.no { color: var(--warn, #c98a12); }
  .ck-label {
    flex: 1;
  }
  .grant {
    flex: none;
    border: 0;
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: var(--fw-semibold);
    font-size: var(--fs-12);
    cursor: pointer;
    padding: 5px 12px;
    border-radius: var(--r-pill);
    transition: background var(--dur-fast) var(--ease);
  }
  .grant:hover {
    background: color-mix(in srgb, var(--accent) 24%, transparent);
  }

  /* ---- alert banner (kill warning) — a soft-tinted card with a warn rail ---- */
  .alert {
    display: flex;
    gap: var(--sp-3);
    align-items: flex-start;
    padding: var(--sp-3) var(--sp-4);
    margin-bottom: var(--sp-4);
    background: var(--warn-soft);
    border: 1px solid var(--warn);
    border-left-width: 3px;
    border-radius: var(--r-sm);
  }
  .alert-ico {
    flex: none;
    font-size: var(--fs-16);
    line-height: 1.4;
    color: var(--warn);
  }
  .alert-body {
    min-width: 0;
  }
  .alert-body p {
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-13);
    color: var(--text);
  }

  /* ---- advanced fold: a disclosure row with a rotating chevron ---- */
  .disclosure {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    width: 100%;
    min-height: 40px;
    text-align: left;
    border: 0;
    background: transparent;
    color: var(--text);
    cursor: pointer;
    padding: 0;
  }
  .disc-title {
    font-weight: var(--fw-semibold);
    font-size: var(--fs-14);
  }
  .disclosure:hover .disc-title {
    color: var(--accent);
  }
  .chev {
    flex: none;
    color: var(--text-mut);
    font-size: var(--fs-13);
    transition: transform var(--dur-fast) var(--ease);
    transform: rotate(-90deg);
  }
  .chev.open {
    transform: rotate(0deg);
  }
  .adv {
    margin-top: var(--sp-3);
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .numrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
  }
  .numlbl {
    font-weight: var(--fw-medium);
    font-size: var(--fs-13);
  }
  .num {
    width: 92px;
    text-align: right;
  }
  .cheat {
    font-family: var(--font-mono);
    font-size: var(--fs-12);
    background: var(--surface-3);
    border-radius: var(--r-sm);
    padding: var(--sp-3);
    overflow-x: auto;
    white-space: pre;
    margin: 0;
  }

  /* ---- server disclosure: everything below the master-switch row dims when off ---- */
  .srv-body.disabled {
    opacity: 0.4;
    pointer-events: none;
  }

  /* ---- backup & restore ---- */
  /* destination rows: icon · name/state · action — the state reads as a sub-line so
     long folder names / emails ellipsize instead of shoving the button offscreen */
  .dest {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    min-height: 56px;
    padding: var(--sp-2) 0;
    border-top: 1px solid var(--border);
  }
  .dest-ico {
    flex: none;
    display: inline-flex;
    width: 24px;
    justify-content: center;
    color: var(--text-dim);
  }
  .dest-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .dest-name {
    font-weight: var(--fw-medium);
  }
  .dest-sub {
    font-size: var(--fs-12);
    color: var(--text-mut);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* the schedule picker sits under its label, full width, like the Mode rows */
  .bk-sched {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-3) 0;
    border-top: 1px solid var(--border);
  }
  .bk-actions {
    display: flex;
    gap: var(--sp-2);
    flex: none;
    align-items: center;
  }

  /* ---- pair / token rows ---- */
  .pairrow {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
    margin-top: var(--sp-3);
  }
  .tokenrow {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
    margin-top: var(--sp-3);
  }
  .tokenrow .dt-input,
  .tokenrow :global(.wrap) {
    flex: 1;
    min-width: 200px;
  }



  /* ---- pairing QR (browser) ---- */
  .qr {
    display: flex;
    justify-content: center;
    margin: var(--sp-3) 0;
  }
  .qr img {
    border-radius: var(--r-sm);
    background: #fff;
    padding: 8px;
    border: 1px solid var(--border);
  }
</style>
