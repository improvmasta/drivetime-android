import { defineConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { VitePWA } from 'vite-plugin-pwa'

// Phone SPA source. Vite serves it on :5173 for emulator HMR; sync-web.sh builds
// an APK bundle under /assets/web/. The retired server is not part of this loop.

// Base path. Default '/' for the Vite dev server. The bundle build uses
// VITE_BASE=/assets/web/ so its asset URLs resolve under WebViewAssetLoader's
// https://appassets.androidplatform.net/assets/web/ origin (STANDALONE.md A1). Must end in '/'.
const base = process.env.VITE_BASE || '/'

// Local-first, phase 1 (see ../LOCAL_FIRST.md): a Workbox service worker makes the
// dashboard usable with no service. It precaches the app shell (so the SPA always
// boots offline), serves GET /api NetworkFirst (fresh when online, last-seen when
// not), and opportunistically caches CARTO map tiles you've already viewed. The
// native Android shell just loads the site; the SW does the caching transparently,
// and a normal browser becomes offline-capable too.
const pwa = VitePWA({
  registerType: 'autoUpdate',
  // Register from main.js via `virtual:pwa-register` (immediate + auto-reload) instead of the
  // bare inline registration. The inline form never reloads on update, so after an APK bump the
  // old service worker kept serving its cached SPA until the app was fully relaunched — the new
  // bundle looked like "nothing changed". null here + registerSW({immediate}) in main.js +
  // clientsClaim below let a new SW take control and refresh the page on the same launch.
  injectRegister: null,
  // The app already ships public/site.webmanifest + icons; don't emit a second one.
  manifest: false,
  includeAssets: [
    'favicon.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png',
    'icon-192-maskable.png', 'icon-512-maskable.png',
    'site.webmanifest',
  ],
  workbox: {
    globPatterns: ['**/*.{js,css,html,svg,woff2,png,ico,webmanifest}'],
    // A freshly-installed SW should claim open clients and drop the previous version's
    // precache immediately, so an APK's bundled SPA wins on the same launch (no stale shell).
    clientsClaim: true,
    skipWaiting: true,
    cleanupOutdatedCaches: true,
    // Any client route (deep link / refresh) boots the precached shell offline;
    // never hijack the API with the shell. Base-relative so the fallback is correct
    // under the Android bundle's /assets/web/ base too.
    navigateFallback: base + 'index.html',
    navigateFallbackDenylist: [/^\/api\//],
    runtimeCaching: [
      // NOTE: `/api/*` is deliberately NOT runtime-cached. The IndexedDB replica is the
      // offline copy, and the views read it first (LOCAL_FIRST.md). A NetworkFirst rule here
      // would (a) stall every revalidation behind its network timeout and (b) hand a view a
      // week-old cached response that it would then swap in *over* the fresher replica read.
      // The replica is strictly better at being the offline copy; don't give it a rival.
      {
        // CARTO basemap tiles — cache the ones you've seen so revisited maps still
        // draw offline (bounded; a fresh area is just a blank grid + the route line).
        urlPattern: ({ url }) => url.hostname.includes('cartocdn.com'),
        handler: 'CacheFirst',
        options: {
          cacheName: 'dt-tiles',
          expiration: { maxEntries: 600, maxAgeSeconds: 30 * 24 * 3600 },
          cacheableResponse: { statuses: [0, 200] },
        },
      },
    ],
  },
  devOptions: { enabled: false },
})

export default defineConfig({
  base,
  plugins: [svelte(), pwa],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    // Bind 0.0.0.0, not localhost: the Android emulator that loads this dev server runs on
    // another machine on the LAN (see drivetime-android/EMULATOR.md), and a localhost-bound
    // dev server is invisible to it. HMR needs no extra config — its websocket derives its
    // host from the page's own URL, which is already the LAN IP the emulator dialled.
    host: true,
    // Fail loudly instead of silently hopping to 5174: the emulator's DEV_SERVER_URL is
    // compiled into the APK, so a moved port is a blank screen with no obvious cause.
    strictPort: true,
  },
})
