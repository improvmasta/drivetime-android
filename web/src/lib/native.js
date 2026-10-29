// Thin accessors for the Android shell bridge (`window.DrivetimeNative`, see
// drivetime-android WebViewActivity.NativeBridge). Every method is a guarded no-op in a
// plain browser, so views can call these unconditionally.
//
// The tracker settings live in the SPA's Settings tabs and read/write over this bridge:
// getSettings()/getStatus() reflect native state, and the set*/request*/pick* actions fire
// the genuinely-native flows (permission prompts, Bluetooth pairing, backup pickers, the QR
// scanner) *in place* — there is no separate native screen to jump to. The SPA re-polls
// getSettings()/getStatus() after an action to show the result.
//
// There is no update method here on purpose: the app cannot update itself (Play policy), so
// the SPA does not offer the affordance and the shell does not carry the bridge call.

const bridge = () => (typeof window !== 'undefined' ? window.DrivetimeNative : null)

/** Call a bridge method by name if it exists; returns true when the shell handled it. */
function invoke(name, ...args) {
  const b = bridge()
  if (!b || typeof b[name] !== 'function') return false
  try { b[name](...args); return true } catch (e) { return false }
}

/** Call a bridge method that returns a JSON string; parse it, or null on any failure. */
function invokeJson(name, ...args) {
  const b = bridge()
  if (!b || typeof b[name] !== 'function') return null
  try {
    const raw = b[name](...args)
    return raw ? JSON.parse(raw) : null
  } catch (e) { return null }
}

/** True when we're running inside the native app (the bridge is present). */
export function hasNative() {
  return !!bridge()
}

// ---- read ----

/** Every editable tracker setting + derived flags, or null in a browser. Shape mirrors
 *  NativeBridge.getSettings(): { serverUrl, standalone, isConfigured, deviceTokenSet,
 *  trackingMode, interval_sec, …, carBtName, obdName, versionName, versionCode }. */
export function getSettings() {
  return invokeJson('getSettings')
}

/** Live health for the tabs, or null in a browser. Shape mirrors NativeBridge.getStatus():
 *  { perms:[{label,granted,action}], batteryExempt, oemLabel, oemAdvice,
 *    conn:{state,detail,error?}, killWarning, test:{msg,kind} }. */
export function getStatus() {
  return invokeJson('getStatus')
}

/** The automation cheat-sheet (More tab), or '' in a browser. */
export function automationHelp() {
  const b = bridge()
  if (!b || typeof b.automationHelp !== 'function') return ''
  try { return b.automationHelp() || '' } catch (e) { return '' }
}

/** The logger's live snapshot (or null in a browser / on error). Shape mirrors
 *  NativeBridge.liveState(): { logging, tier, driving, speed_mph, obd_connected, ... }. */
export function liveState() {
  return invokeJson('liveState')
}

/** Connection state as the shell sees it: { native, standalone, serverUrl }.
 *  In a browser: native=false (the page itself is being served by a server). */
export function nativeConn() {
  const b = bridge()
  if (!b) return { native: false, standalone: false, serverUrl: '' }
  let standalone = false
  let serverUrl = ''
  try { if (typeof b.standalone === 'function') standalone = !!b.standalone() } catch (e) {}
  try { if (typeof b.serverUrl === 'function') serverUrl = b.serverUrl() || '' } catch (e) {}
  return { native: true, standalone, serverUrl }
}

// ---- write / actions ----

/** Change one tracker setting. Values are stringified for the bridge. */
export function setSetting(key, value) {
  return invoke('setSetting', String(key), typeof value === 'boolean' ? String(value) : String(value ?? ''))
}

/** Master tracking on/off (runs the native permission two-step on start). */
export function setTracking(on) {
  return invoke('setTracking', !!on)
}

/** Force a tracking mode: 'auto' | 'driving' | 'eco'. */
export function setMode(mode) {
  return invoke('setMode', String(mode))
}

/** Turn tracking off now and auto-resume to Auto after `minutes` (header "Turn off for…"). */
export function snoozeTracking(minutes) {
  return invoke('snoozeTracking', String(minutes))
}

/** Run the grant flow for one permission-checklist item (its `action` key from getStatus). */
export function requestPermission(action) {
  return invoke('requestPermission', String(action))
}

/** Request the battery-optimisation exemption. */
export function requestBatteryExemption() {
  return invoke('requestBatteryExemption')
}

/** Open this OEM's protected-apps / auto-start page. */
export function openOemPage() {
  return invoke('openOemPage')
}

/** Stop nagging about the last suspected OEM kill. */
export function dismissKillWarning() {
  return invoke('dismissKillWarning')
}

// ---- keep the screen awake (the live HUD's toggle) ----
//
// The native shell holds FLAG_KEEP_SCREEN_ON on its own window, which is the reliable path on
// a mounted phone. In a plain browser we fall back to the Screen Wake Lock API (we're on a
// secure origin either way). The lock is dropped whenever the tab is hidden, so re-request it
// on the way back — otherwise the toggle silently stops meaning anything after a task switch.
let wakeLock = null
let wantWake = false

async function webWake(on) {
  wantWake = on
  if (!(typeof navigator !== 'undefined' && navigator.wakeLock)) return false
  try {
    if (on) {
      if (!wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen')
        wakeLock.addEventListener?.('release', () => (wakeLock = null))
      }
    } else {
      await wakeLock?.release()
      wakeLock = null
    }
    return true
  } catch (e) {
    // A wake lock is refused when the document isn't visible; wantWake keeps the intent.
    return false
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (wantWake && !wakeLock && document.visibilityState === 'visible') webWake(true)
  })
}

/** Keep the screen on (true) or let it sleep (false). Native window flag, or the web API. */
export function setKeepScreenOn(on) {
  if (invoke('setKeepScreenOn', !!on)) return true
  webWake(!!on)
  return false
}

/** Open the Bluetooth device picker for 'car' or 'obd'. */
export function pickBluetooth(kind) {
  return invoke('pickBluetooth', String(kind))
}

/** Launch the QR pairing scanner. */
export function scanPairingQr() {
  return invoke('scanPairingQr')
}

/** Apply a pasted pairing payload (a `drivetime://pair?…` link or a bare token). */
export function pastePairing(payload) {
  return invoke('pastePairing', String(payload ?? ''))
}

/** Probe the configured server; the result surfaces in getStatus().test. */
export function testConnection() {
  return invoke('testConnection')
}

/** Export settings to a file via the system picker. */
export function exportBackup() {
  return invoke('exportBackup')
}

/** Import settings from a file via the system picker. */
export function importBackup() {
  return invoke('importBackup')
}

// ---- backup & restore (BACKUP.md) ----

/** Backup config + last-run status for the Settings card, or null (browser / old shell).
 *  Shape mirrors NativeBridge.getBackupStatus(): { supported, schedule, keep, folderSet,
 *  folderName, driveClientIdSet, driveConnected, driveAccount, lastBackupAt,
 *  lastBackupResult, snapshotAt }. */
export function getBackupStatus() {
  return invokeJson('getBackupStatus')
}

/** Pick (or re-pick) the backup destination folder via the system tree picker. */
export function pickBackupFolder() {
  return invoke('pickBackupFolder')
}

/** Forget the picked backup folder (releases the grant; deletes nothing). */
export function clearBackupFolder() {
  return invoke('clearBackupFolder')
}

/** Start the Google Drive OAuth consent flow in the browser (needs a client ID set). */
export function connectDrive() {
  return invoke('connectDrive')
}

/** Drop the stored Google Drive tokens (backups to Drive stop; files stay). */
export function disconnectDrive() {
  return invoke('disconnectDrive')
}

/** Run a backup to the configured destination(s) now. Result lands in getBackupStatus(). */
export function backupNow() {
  return invoke('backupNow')
}

/** Save a one-off full backup archive to a user-picked file (system save dialog). */
export function exportBackupFile() {
  return invoke('exportBackupFile')
}

/** Pick a backup file and restore it — full archives (.zip), data snapshots (.json/.gz),
 *  and legacy settings files all dispatch by content. */
export function restoreBackup() {
  return invoke('restoreBackup')
}

/** Open the native event log (diagnostics: service starts/stops, OBD, uploads). */
export function openLog() {
  return invoke('openLog')
}

/** Compose a pre-addressed problem-report email — device/app info + the full activity
 *  log attached, with the user's own note up top. The user still sees and sends the
 *  email themselves (nothing leaves the phone silently). False in a plain browser. */
export function reportProblem(note) {
  return invoke('reportProblem', String(note || ''))
}

/** Ask the native shell to save a text file to the device's Downloads. Android WebView
 *  can't download a `blob:` URL (DownloadManager only fetches http/https), so the SPA hands
 *  the content over the bridge instead. Returns true when the shell took it; false in a
 *  plain browser (caller then falls back to a normal anchor download). */
export function saveFile(name, mime, content) {
  const b = bridge()
  if (!b || typeof b.saveFile !== 'function') return false
  try {
    b.saveFile(String(name), String(mime || 'text/plain'), String(content ?? ''))
    return true
  } catch (e) {
    return false
  }
}

/** Deliver a generated text file to the user: the native shell saves it to Downloads
 *  (a WebView can't download a blob: URL), a plain browser gets an anchor download.
 *  Returns 'native' | 'browser'. */
export function downloadTextFile(name, mime, content) {
  if (saveFile(name, mime, content)) return 'native'
  const blob = new Blob([content], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  return 'browser'
}

// ---- export destinations beyond Downloads ----

/** Which extra export routes this shell offers. All false in a plain browser (and under
 *  an older shell), so callers degrade to the plain download. */
export function exportSupport() {
  const b = bridge()
  return {
    saveAs: !!b && typeof b.saveFileAs === 'function',
    share: !!b && typeof b.shareFile === 'function',
    drive: !!b && typeof b.exportToDrive === 'function',
  }
}

/** "Save to…": route an export through the system create-document picker, so the user
 *  chooses the location and final name. True when the shell took it. */
export function saveFileAs(name, mime, content) {
  return invoke('saveFileAs', String(name), String(mime || 'text/plain'), String(content ?? ''))
}

/** Hand an export to the system share sheet (email, messaging, cloud apps). True when
 *  the shell took it; a browser caller falls back to the Web Share API itself. */
export function shareFile(name, mime, content) {
  return invoke('shareFile', String(name), String(mime || 'text/plain'), String(content ?? ''))
}

/** Upload an export to Google Drive — `asSheet` asks Drive to convert the CSV into a
 *  real Google Sheet. Uses the backup feature's Drive connection; false when Drive
 *  isn't connected (the caller shows its connect hint) or in a browser. */
export function exportToDrive(name, mime, content, asSheet) {
  const b = bridge()
  if (!b || typeof b.exportToDrive !== 'function') return false
  try {
    return !!b.exportToDrive(String(name), String(mime || 'text/csv'), String(content ?? ''), !!asSheet)
  } catch (e) {
    return false
  }
}
