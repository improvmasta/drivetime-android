// Inter is the whole UI; Barlow (California highway signage) is kept only for the
// Drives/Mileage place names (--font-place); Manrope 700 is the mobile app-bar title
// (--font-head) — the one place the header font differs from the page. Latin-only subsets.
import '@fontsource/manrope/latin-700.css'
import '@fontsource/barlow/latin-400.css'
import '@fontsource/barlow/latin-500.css'
import '@fontsource/barlow/latin-600.css'
import '@fontsource/barlow/latin-700.css'
import '@fontsource/inter/latin-400.css'
import '@fontsource/inter/latin-500.css'
import '@fontsource/inter/latin-600.css'
import '@fontsource/inter/latin-700.css'
import './styles/tokens.css'
import './styles/base.css'
import { mount } from 'svelte'
import { registerSW } from 'virtual:pwa-register'
import App from './App.svelte'
import { initTheme } from './lib/theme.js'
import { initServerFromNative } from './lib/api.js'
import { startSync } from './lib/sync.js'
import { initBackup } from './lib/backup.js'

// Service worker (LOCAL_FIRST.md). autoUpdate + immediate: a new SW (shipped inside a new
// APK bundle) activates, claims this client, and the page reloads onto the fresh SPA on the
// same launch — no more "updated the app but nothing changed" until a manual relaunch. Each
// boot also nudges an update check, which the WebView won't always do on its own.
registerSW({
  immediate: true,
  onRegisteredSW(_url, reg) {
    reg && reg.update()
  },
})

// Uncaught JS errors are invisible on a phone (no devtools) — forward them to the native
// activity log so a problem report carries them. Capped so a render loop that throws per
// frame can't flood the log; silent no-op in a plain browser.
{
  let budget = 25
  const report = (kind, detail) => {
    const n = window.DrivetimeNative
    if (!n || typeof n.logEvent !== 'function' || budget-- <= 0) return
    try { n.logEvent('ERROR', `web ${kind}: ${String(detail).slice(0, 500)}`) } catch (e) {}
  }
  window.addEventListener('error', (e) =>
    report('error', `${e.message} @ ${e.filename?.split('/').pop()}:${e.lineno}`))
  window.addEventListener('unhandledrejection', (e) =>
    report('rejection', e.reason?.stack?.split('\n', 2).join(' ') || e.reason))
}

// Ask the browser to mark this origin's storage persistent. Without it Chromium treats
// the IndexedDB replica — for a serverless user, the entire drive history — as
// best-effort: evictable wholesale under storage pressure. Best-effort and idempotent:
// the WebView normally grants it silently, a desktop browser may refuse, and either way
// the app runs; the result is logged once so a problem report carries it.
if (navigator.storage?.persist) {
  navigator.storage.persisted().then(async (was) => {
    const ok = was || (await navigator.storage.persist())
    const n = window.DrivetimeNative
    if (!was && n?.logEvent) { try { n.logEvent('INFO', `web storage.persist() → ${ok}`) } catch (e) {} }
  }).catch(() => {})
}

initTheme()
// Point the API layer at the configured server (absolute URL + Basic auth from the native
// shell) BEFORE the first sync — in the app the SPA is served from its own origin, so
// `/api/*` must target the server cross-origin. No-op in a plain same-origin browser.
initServerFromNative()
// Backup & restore (BACKUP.md): the native restore hook + the app-hide snapshot refresh.
initBackup()
// Local-first (LOCAL_FIRST.md): keep the IndexedDB replica current in the background
// so the app works offline; reads fall back to the replica when the network is gone.
startSync()

const app = mount(App, { target: document.getElementById('app') })

export default app
