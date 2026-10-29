<script>
  import { onMount, onDestroy, tick } from 'svelte'
  import { fade } from 'svelte/transition'
  import Router, { location, link, push, querystring } from 'svelte-spa-router'
  import { wrap } from 'svelte-spa-router/wrap'
  // Drives (the home tab), Mileage and Login are the launch path — keep them in the entry
  // chunk. Everything below drags in Leaflet, Chart.js or qrcode; statically importing them
  // here put ~350 KB of map/chart code on every cold start, for tabs most launches never open.
  import Drives from './views/Drives.svelte'
  import Mileage from './views/Mileage.svelte'
  import Login from './views/Login.svelte'
  const lazy = (loader) => wrap({ asyncComponent: loader })
  const DriveDetail = lazy(() => import('./views/DriveDetail.svelte'))
  const Insights = lazy(() => import('./views/Insights.svelte'))
  const Places = lazy(() => import('./views/Places.svelte'))
  const Settings = lazy(() => import('./views/Settings.svelte'))
  const Tagging = lazy(() => import('./views/Tagging.svelte'))
  const Vehicles = lazy(() => import('./views/Vehicles.svelte'))
  import { unitsVersion } from './lib/units.js'
  import ConnectionPill from './components/ConnectionPill.svelte'
  import NotificationBell from './components/NotificationBell.svelte'
  import NotificationCenter from './components/NotificationCenter.svelte'
  import ThemeToggle from './components/ThemeToggle.svelte'
  import Toasts from './components/Toasts.svelte'
  import UndoBar from './components/UndoBar.svelte'
  import ActiveDriveBar from './components/ActiveDriveBar.svelte'
  import Modal from './components/Modal.svelte'
  import FirstRunWizard from './components/FirstRunWizard.svelte'
  import { wizardOpen, firstRunPending } from './lib/firstrun.js'
  import { hasNative, getSettings, getStatus, setMode, setTracking, snoozeTracking, liveState } from './lib/native.js'
  import { isTrackingOn, isTrackingStalled, trackingState, startGraceUntil } from './lib/tracking.js'
  import { api, setLocalMode, setOnAuthFail, serverPresent } from './lib/api.js'
  import { hasLocalData, setMeta } from './lib/idb.js'
  import { startConnectionPoll, drivesRev } from './lib/stores.js'
  import { refreshNotices } from './lib/notify.js'
  import { syncStatus, recentTripsLocal } from './lib/sync.js'
  import { startLive, activeDrive } from './lib/live.js'
  import { initPendingTag } from './lib/pendingtag.js'
  import { navConfig, MORE_ITEM, orderedItems } from './lib/nav.js'
  import { get } from 'svelte/store'
  import { hasOverlay, popOverlay } from './lib/backstack.js'
  import { swipenav } from './lib/swipenav.js'
  // Theme-aware bare-D marks (no tile background): navy on the light theme, pale on
  // dark. Both render; CSS shows the one matching the resolved theme (explicit
  // data-theme override, else prefers-color-scheme).
  import markLight from './assets/mark-light.png'
  import markDark from './assets/mark-dark.png'

  const routes = {
    '/': Drives,
    '/drive/:id': DriveDetail,
    '/insights': Insights,
    '/insights/:legId': Insights,
    '/mileage': Mileage,
    '/places': Places,
    '/settings': Settings,
    '/tagging': Tagging,
    '/vehicles': Vehicles,
    '*': Drives,
  }

  // ---- the drive card floats over the app it came from ----
  // /drive/:id stays a real route (deep links, prev/next, BACK and the backstack all keep
  // working). What changes is that the tab you opened the drive FROM stays mounted underneath
  // it, fixed and inert, with the card floating above a blurred scrim — so a drive reads as
  // something you're *in*, not a page you were taken to. Without this the router unmounts the
  // list and there is literally nothing behind the card to blur.
  //
  // Drives and Mileage are the entry-chunk views (statically imported above), which is exactly
  // the pair a drive is opened from; anywhere else falls back to Drives, the tab nav.js keeps
  // lit on /drive* anyway.
  let driveId = $derived(($location.match(/^\/drive\/(.+)$/) || [])[1] || null)
  let driveFrom = $derived(new URLSearchParams($querystring || '').get('from'))
  let BehindView = $derived(driveFrom === 'mileage' ? Mileage : Drives)

  let authState = $state('checking') // checking | login | app
  let localMode = $state(false) // running offline against the replica (no reachable server)
  let headerH = $state(56) // measured header-stack height → the live HUD docks just below it
  // --header-h has to live on :root, not on .app. The live HUD's panel and its cast are PORTALED
  // into <body> (so `position: fixed` means the viewport rather than the header's stacking
  // context) — which makes them SIBLINGS of .app, not descendants, so a custom property set on
  // .app never reaches them. They silently fell back to the 56px default while the real stack is
  // ~130px with the band open, and docked themselves 74px too high: the panel's top slid under
  // the band, taking the status line, the speed readout and the whole Mark key with it. Nothing
  // errors — the fallback IS the bug.
  $effect(() => {
    document.documentElement.style.setProperty('--header-h', headerH + 'px')
  })

  // The bell steps out of the way while you drive. It is the one header control that is never
  // useful in motion — a notification is a thing to read, and the HUD is what you want the
  // glance for — so it fades on the drive and comes back only once you have been parked long
  // enough to be looking at the phone rather than the road. Keyed off the drive being GONE, not
  // off `moving`: a red light is not a chance to triage notifications.
  const BELL_BACK_MS = 60_000
  let bellHidden = $state(false)
  $effect(() => {
    if ($activeDrive) { bellHidden = true; return }
    if (!bellHidden) return
    const t = setTimeout(() => (bellHidden = false), BELL_BACK_MS)
    return () => clearTimeout(t)
  })

  // Boot straight into the app whenever the replica already holds data. The auth round trip
  // then resolves *behind* a usable screen, promoting to a fully-online session — or, only if
  // the server explicitly answers "not authed", dropping to the login shell. A slow link used
  // to hold the splash for as long as the request took, with every page's data already on disk.
  async function boot() {
    if (await hasLocalData().catch(() => false)) {
      localMode = true
      setLocalMode(true)
      authState = 'app'
    }
    check()
  }

  let checking = false
  async function check() {
    if (checking) return // a re-check from the sync store must not race the boot check
    checking = true
    try {
      const s = await api.authStatus()
      if (s.authed) {
        localMode = false
        setLocalMode(false)
        authState = 'app'
        startConnectionPoll()
      } else {
        // Server is reachable but we're not authed → the login/setup shell is correct.
        authState = 'login'
      }
    } catch (e) {
      // Server unreachable — or there is no server at all (the native standalone shell,
      // STANDALONE.md A3). Enter local mode if the native shell reports standalone, or the
      // replica already holds usable data. A flaky connection (or a server-less install)
      // must never eject the user to /login from an otherwise-usable offline app.
      const nativeStandalone = !!(typeof window !== 'undefined' && window.DrivetimeNative?.standalone?.())
      if (nativeStandalone || (await hasLocalData().catch(() => false))) {
        if (nativeStandalone) await setMeta('standalone', 1).catch(() => {})
        localMode = true
        setLocalMode(true)
        authState = 'app'
      } else {
        authState = 'login'
      }
    } finally {
      checking = false
    }
  }
  // The first tab in the user's configured order (Drives by default, but honours a
  // reorder) — the last stop BACK lands on before it would leave the app.
  function firstTabHref() {
    return orderedItems(get(navConfig))[0]?.href || '/'
  }

  // A sub-page's parent TAB: a drive detail belongs to whichever tab opened it (Mileage
  // carries ?from=mileage, otherwise Drives); a Commute compare page belongs to the
  // Commute overview. null = the route is itself a top-level tab.
  function parentTabOf(path, qs) {
    if (path.startsWith('/drive/')) {
      return /(^|&)from=mileage(&|$)/.test(qs || '') ? '/mileage' : '/'
    }
    if (/^\/insights\/.+/.test(path)) return '/insights'
    // Tagging (tags + auto-tagging) is reached from Mileage's Tags button and from Settings;
    // BACK returns to Mileage (where it's most useful), matching the drive-detail convention.
    if (path === '/tagging') return '/mileage'
    // Vehicles is reached from Settings; BACK returns there.
    if (path === '/vehicles') return '/settings'
    return null
  }

  // Central BACK handler for the native shell. Returns true when the SPA consumed the
  // press; the shell backgrounds the app (never finishes it) only when this returns false.
  // Order: close an open dialog → exit selection → from a sub-page go to its parent
  // tab → from any other tab go to the first tab → on the first tab (nothing open) let the
  // shell background the app.
  function handleBack() {
    if (hasOverlay()) return popOverlay()
    const path = get(location)
    const parent = parentTabOf(path, get(querystring))
    if (parent && parent !== path) {
      push(parent)
      return true
    }
    const first = firstTabHref()
    if (path !== first) {
      push(first)
      return true
    }
    return false
  }

  // A 401 mid-session, decided in-SPA (never a document navigation — api.js onAuthFail).
  // Native with a usable replica (or explicit standalone) drops to local mode: a wrong or
  // unpaired server must never eject the phone from its own data. Otherwise — a browser
  // session expiring, or a fresh native install — the login/pairing shell is correct.
  async function authFail() {
    const nativeStandalone = !!(typeof window !== 'undefined' && window.DrivetimeNative?.standalone?.())
    if (hasNative() && (nativeStandalone || (await hasLocalData().catch(() => false)))) {
      localMode = true
      setLocalMode(true)
      authState = 'app'
    } else {
      authState = 'login'
    }
  }

  // The notification centre (NOTIFICATIONS.md): a shade under the header, opened from the bell.
  let noticesOpen = $state(false)
  // Recompute the feed whenever a drive changes — tagging a drive from anywhere in the app has
  // to clear its "tag this drive" item. (The sync tick refreshes it too, for the drives that
  // settle while nobody is editing.)
  $effect(() => {
    $drivesRev
    if (authState === 'app') refreshNotices()
  })

  // Deep-link entry from a tapped event notification (NOTIFICATIONS.md P3). A native
  // /drive/L<ts> id is stamped at tier-detection time, so it can sit a few seconds off the
  // segmented row's start_ts — resolve it against the replica with tolerance, and fall back
  // to home rather than landing on a broken detail page. Any other route pushes as-is.
  async function navigateFromNative(route) {
    if (typeof route !== 'string' || !route.startsWith('/')) return
    const m = route.match(/^\/drive\/L(\d+)$/)
    if (m) {
      const ts = parseInt(m[1], 10)
      try {
        const drives = await recentTripsLocal({ limit: 300 })
        const hit = drives.find((d) => d.start_ts === ts)
          || drives.find((d) => Math.abs(d.start_ts - ts) <= 300)
        push(hit ? `/drive/${hit.id}` : '/')
      } catch (e) {
        push('/')
      }
      return
    }
    push(route)
  }

  onMount(() => {
    // The native shell (WebViewActivity) invokes this from onBackPressed.
    window.__dtHandleBack = handleBack
    // …and this from onNewIntent when an event notification is tapped while the app runs.
    window.__dtNavigate = (r) => { navigateFromNative(r) }
    // Cold start from a notification tap: the shell stashed the route; pull it once.
    try {
      const b = window.DrivetimeNative
      const r = b && typeof b.consumePendingRoute === 'function' ? b.consumePendingRoute() : ''
      if (r) navigateFromNative(r)
    } catch (e) {}
    setOnAuthFail(authFail)
    boot()
    startLive() // active-drive bar (native only; no-op in a plain browser)
    initPendingTag() // restore a mid-drive tag chosen before an app restart (3a)
    // If we booted into local mode and connectivity later returns, re-check to promote to
    // a fully-authed online session (and start the connection poll).
    return syncStatus.subscribe((s) => {
      if (s.online && localMode) check()
    })
  })

  // Desktop nav shows every primary destination in the user's order, then More.
  // The mobile tab bar drops any hidden destinations (they live in the More screen).
  // Insights is phone-complete (INSIGHTS P2: the leg graph is built on-device from
  // drive_stats), so the old Commute server gate is gone — the tab always exists.
  let ordered = $derived(orderedItems($navConfig))
  let desktopNav = $derived([...ordered, MORE_ITEM])
  let tabbar = $derived([...ordered.filter((n) => !$navConfig.hidden.includes(n.id)), MORE_ITEM])
  // Which tab is "current" is the tab the page BELONGS to, not the literal path: a drive opened
  // from Mileage lives at /drive/:id, whose path alone startsWith('/drive') and would light the
  // Drives tab — but it's still a Mileage sub-page (the list stays mounted behind it), so the
  // Mileage tab must stay lit. `parentTabOf` already resolves that (honouring ?from=), so every
  // tab-active/section lookup matches against the resolved parent path, not the raw location.
  let navMatchPath = $derived(parentTabOf($location, $querystring) ?? $location)
  // current section name — shown in the top bar on mobile (the page's own title
  // row is hidden there), so the header doubles as the tab header.
  let section = $derived(desktopNav.find((n) => n.match(navMatchPath))?.label || '')
  // swipe-nav: the full tab order (Settings last), each flagged hidden so a swipe skips
  // tabs dropped from the bar; `active` is matched over the full nav so even a hidden
  // tab's own page resolves a position to swipe away from. null on a non-tab route.
  let swipeTabs = $derived([
    ...ordered.map((n) => ({ href: n.href, hidden: $navConfig.hidden.includes(n.id) })),
    { href: MORE_ITEM.href, hidden: false },
  ])
  let activeTabHref = $derived(desktopNav.find((n) => n.match(navMatchPath))?.href ?? null)

  // A /commute deep link (restored hash, old bookmark) redirects to its replacement.
  $effect(() => {
    if ($location.startsWith('/commute')) push('/insights')
  })

  // On a swipe, slide the freshly-routed content in from the side the finger travelled:
  // dir +1 (next tab) enters from the right, dir -1 (previous) from the left. We wait a
  // tick so the new route has mounted, then run one short Web-Animations pass — no route
  // remount, so heavy views (maps/charts) aren't torn down. Under reduced-motion we drop
  // the positional travel (what that setting is actually about) but keep a plain opacity
  // cross-fade, so the tab change still reads as a transition rather than a hard cut.
  let routeEl = $state(null)
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  async function swipeTo(href, dir) {
    push(href)
    await tick()
    const reduce = reduceMotion?.matches
    routeEl?.animate?.(
      reduce
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translateX(${dir * 18}px)` },
            { opacity: 1, transform: 'translateX(0)' },
          ],
      { duration: reduce ? 130 : 200, easing: reduce ? 'ease' : 'cubic-bezier(0.22, 0.61, 0.36, 1)' },
    )
  }

  // ---- native header controls (native shell only) ----
  // Two icon-buttons live on the right of the header beside the connection cloud: a
  // tracking on/off toggle (location glyph, car while driving) and — only in Manual mode —
  // an Idle⇄Drive tier toggle. These replace the old native floating pill; the same verbs a
  // phone Mode/routine hits (start/stop, force driving/light) are now one tap here. Turning
  // tracking OFF asks first, since it silently stops logging your drives.
  const nativeShell = hasNative()
  let nset = $state(null) // getSettings(): { trackingMode, … }
  let nlive = $state(null) // liveState(): { tier, driving, … }
  let offDialog = $state(false) // the "turn tracking off" dialog
  let showDur = $state(false) // durations revealed within the off dialog
  const OFF_DURATIONS = [
    { label: '1 hour', min: 60 },
    { label: '4 hours', min: 240 },
    { label: '8 hours', min: 480 },
    { label: '1 day', min: 1440 },
  ]
  let nstat = $state(null) // getStatus(): { killWarning, perms, … } — the tracker's own liveness
  let nativePoll = null
  function pollNative() {
    nset = getSettings()
    nlive = liveState()
    nstat = getStatus()
    trackStalled = isTrackingStalled(nset, nlive, trackGrace)
  }
  onMount(() => {
    if (!nativeShell) return
    pollNative()
    nativePoll = setInterval(pollNative, 1500)
    // Fresh install → run the setup wizard once (replayable from Settings → General).
    if (firstRunPending()) wizardOpen.set(true)
  })
  onDestroy(() => {
    if (nativePoll) clearInterval(nativePoll)
  })

  // Switched on but not actually running — recomputed in pollNative() rather than $derived: it
  // turns on wall-clock (the start grace), and a $derived would never re-fire while
  // `nlive.logging` sat unchanged at false, which is precisely the state to catch.
  let trackStalled = $state(false)
  let trackGrace = 0

  // The master switch (`loggingEnabled`), never `trackingMode` — see lib/tracking.js. This light
  // is the app's most-seen status, and it read the *mode*, which defaults to 'auto': it burned
  // green "Tracking on" on every screen of every fresh install while the logger had never run.
  // Nobody looking at a green light goes and turns tracking on.
  let trackOn = $derived(isTrackingOn(nset))
  let manualMode = $derived(nset?.trackingMode === 'driving' || nset?.trackingMode === 'light')
  let drivingNow = $derived(trackingState(nset, nlive, trackGrace) === 'driving')
  let modeIsIdle = $derived(nset?.trackingMode === 'light')
  // Tracking is switched ON but the tracker itself is reporting that it was killed / can't run
  // (Health's kill detector — the same string Settings shows). The green "on" light was a claim
  // about the *switch*, not about the logger, so it stayed green over a dead logger — which is
  // the one failure this app exists to not have. Amber, and the reason is the tooltip.
  let killWarning = $derived(trackOn ? nstat?.killWarning || '' : '')
  // The kill detector is necessary but NOT sufficient, and that gap is what shipped this bug: it
  // reports a logger that *died*, so a logger that never *started* raises nothing at all. Compare
  // the switch against live liveness and the hole closes — same amber, same tooltip, one more
  // reason it can fire.
  let trackTrouble = $derived(killWarning || (trackStalled ? 'the logger is not running' : ''))

  function onTrackClick() {
    if (trackOn) { offDialog = true; showDur = false }
    else {
      // Don't let the beat before LocationService comes up read as a failure.
      trackGrace = startGraceUntil()
      trackStalled = false
      setTracking(true)
      setTimeout(pollNative, 300)
    }
  }
  function closeOff() {
    offDialog = false
    showDur = false
  }
  function turnOff() {
    closeOff()
    setTracking(false)
    setTimeout(pollNative, 300)
  }
  function snoozeOff(min) {
    closeOff()
    snoozeTracking(min)
    setTimeout(pollNative, 400)
  }
  // Manual tier flip: 'eco' is the bridge alias for the light/idle tier.
  function toggleMode() {
    setMode(modeIsIdle ? 'driving' : 'eco')
    setTimeout(pollNative, 300)
  }
</script>

<!-- Escape = BACK for the topmost layer only: one press closes just the top dialog /
     panel / selection (matching the hardware-BACK order). Individual dialogs and views
     must NOT add their own Escape handlers — they'd all fire on the same press. -->
<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape' && hasOverlay()) {
      e.preventDefault()
      popOverlay()
    }
  }}
/>

{#if authState === 'checking'}
  <div class="splash"><div class="brand-mark">drive<span>time</span></div></div>
{:else if authState === 'login'}
  <Login onAuthed={check} />
{:else}
  <div class="app" class:carded={driveId} style="--header-h: {headerH}px">
    <!-- The app, still there, behind the drive card. Fixed (so it can't scroll with the card),
         inert + pointer-events:none (so it can't be tapped through), and blurred by the scrim
         painted over it. It is a live mount, not a screenshot — which is why the card genuinely
         sits on the app rather than on a picture of it. -->
    {#if driveId}
      <div class="behind" inert aria-hidden="true">
        <div class="behind-inner">
          <!-- `behind`: this mount is a backdrop, not the list you're using. It sits under the
               card, so the window's scroll belongs to the DRIVE — and a view that saved or
               restored scroll from here would corrupt the list's remembered position (or drag the
               drive card itself down the page). See lib/scrollmem.js. -->
          <BehindView behind />
        </div>
      </div>
      <div class="behind-scrim" aria-hidden="true"></div>
    {/if}

    <!-- The sticky thing is the header STACK, not the bar: the live HUD's band is a second row
         of the app bar but must NOT be inside .topbar's token scope. That scope is ink-on-navy
         chrome, and the band inheriting it is precisely why the drive bar stayed dark in light
         mode — it wore the header's palette instead of its own instrument face. It sits outside
         .topbar and inside the measured, sticky stack, so it keeps the header's behaviour
         (grows the header, never covers <main>, survives a scroll) and loses only the navy.
         headerH (→ --header-h) measures the stack, so every layer below follows. -->
    <div class="headerstack" bind:clientHeight={headerH}>
    <header class="topbar">
      <div class="topbar-inner">
        <a class="brand" href="/" use:link>
          <img class="mark mark-light" src={markLight} alt="" aria-hidden="true" />
          <img class="mark mark-dark" src={markDark} alt="" aria-hidden="true" />
          drive<span>time</span>
        </a>
        <!-- mobile header (app-bar): the backgroundless drivetime D on the LEFT, then the
             active-tab title in Manrope (--font-head, distinct from the page's Inter) so
             the bar reads as chrome. The title tracks the tab (Drives → Commute → …). -->
        <a class="section" href="/" use:link aria-label="drivetime — {section}">
          <span class="brand-chip">
            <img class="mark mark-light" src={markLight} alt="" aria-hidden="true" />
            <img class="mark mark-dark" src={markDark} alt="" aria-hidden="true" />
          </span>
          <span class="section-label">{section}</span>
        </a>
        <nav class="nav-desktop">
          {#each desktopNav as n}
            <a href={n.href} use:link class="nav-item" class:active={n.match(navMatchPath)}>{n.label}</a>
          {/each}
        </nav>
        <div class="actions">
          <!-- The cloud is a warning light: ConnectionPill draws nothing while the server is
               reachable, and appears here — left of the bell — only when it isn't. Standalone
               has no server to lose, so it never mounts the pill at all. -->
          {#if $serverPresent}
            <ConnectionPill />
          {/if}
          <!-- every decision the app wants from you, in one place (NOTIFICATIONS.md) -->
          {#if !bellHidden}
            <span class="bellwrap" transition:fade={{ duration: 220 }}>
              <NotificationBell open={noticesOpen} onclick={() => (noticesOpen = !noticesOpen)} />
            </span>
          {/if}
          {#if nativeShell}
            {#if manualMode}
              <button
                class="hdr-btn mode"
                onclick={toggleMode}
                title={modeIsIdle ? 'Idle — tap to Drive' : 'Drive — tap to Idle'}
                aria-label={modeIsIdle ? 'Manual mode: Idle. Switch to Drive' : 'Manual mode: Drive. Switch to Idle'}
              >
                {#if modeIsIdle}
                  <!-- eco leaf (idle tier) -->
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.05 8.05c-2.73 2.73-2.73 7.15-.02 9.88 1.47-3.4 4.09-6.24 7.36-7.93-2.77 2.34-4.71 5.61-5.39 9.32 2.6 1.23 5.8.78 7.95-1.37C19.43 14.47 20 4 20 4S9.53 4.57 6.05 8.05z" /></svg>
                {:else}
                  <!-- speed gauge (drive tier) -->
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z" /></svg>
                {/if}
              </button>
            {/if}
            <!-- The tracking light. Green = on and beating; amber = on but the tracker says it
                 was killed. The full explanation (and what to do) lives on the bell's attention
                 feed and in Settings — this only has to stop claiming everything is fine. -->
            <button
              class="hdr-btn track"
              class:on={trackOn}
              class:warn={!!trackTrouble}
              onclick={onTrackClick}
              title={trackTrouble
                ? `Tracking was interrupted — ${trackTrouble}`
                : trackOn
                  ? drivingNow ? 'Tracking — driving' : 'Tracking on'
                  : 'Tracking off — tap to start'}
              aria-label={trackTrouble
                ? `Tracking on, but it was interrupted: ${trackTrouble}. Tap to turn off`
                : trackOn
                  ? 'Tracking on. Tap to turn off'
                  : 'Tracking off. Tap to turn on'}
            >
              {#if trackTrouble}<span class="warn-dot" aria-hidden="true"></span>{/if}
              {#if drivingNow}
                <!-- car (driving) -->
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.21.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8l-2.08-5.99zM6.5 16c-.83 0-1.5-.67-1.5-1.5S5.67 13 6.5 13s1.5.67 1.5 1.5S7.33 16 6.5 16zm11 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zM5 11l1.5-4.5h11L19 11H5z" /></svg>
              {:else}
                <!-- my-location (tracking, not driving) -->
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4-1.79-4-4-4zm8.94 3c-.46-4.17-3.77-7.48-7.94-7.94V1h-2v2.06C6.83 3.52 3.52 6.83 3.06 11H1v2h2.06c.46 4.17 3.77 7.48 7.94 7.94V23h2v-2.06c4.17-.46 7.48-3.77 7.94-7.94H23v-2h-2.06zM12 19c-3.87 0-7-3.13-7-7s3.13-7 7-7 7 3.13 7 7-3.13 7-7 7z" /></svg>
              {/if}
            </button>
          {/if}
          <span class="theme-wrap"><ThemeToggle /></span>
        </div>
      </div>
    </header>
    <ActiveDriveBar />
    </div>

    <main use:swipenav={{ tabs: swipeTabs, active: activeTabHref, navigate: swipeTo }}>
      <div class="route-clip">
        <div class="route" bind:this={routeEl}>
          <!-- The formatters in lib/format.js are plain functions, so flipping the units or
               12/24h pref can't invalidate a template on its own. Keying the router on
               $unitsVersion remounts the current view when a pref changes, which re-runs every
               formatter in it. Units are a set-once choice, so a remount is a fair price for
               not threading a store through ~60 call sites. -->
          {#key $unitsVersion}
            <Router {routes} />
          {/key}
        </div>
      </div>
    </main>

    <nav class="tabbar" style="grid-template-columns: repeat({tabbar.length}, 1fr)">
      {#each tabbar as n}
        <a href={n.href} use:link class="tab" class:active={n.match(navMatchPath)}>
          <span class="ico"><svg viewBox="0 0 24 24" aria-hidden="true">{@html n.svg}</svg></span>
          <span class="lab">{n.label}</span>
        </a>
      {/each}
    </nav>
  </div>
{/if}

{#if offDialog}
  <Modal title="Turn tracking off?" narrow onclose={closeOff}>
    {#if !showDur}
      <p class="off-msg">drivetime stops logging your drives until you turn it back on — or turn
        it off for a while and it comes back on by itself.</p>
      <div class="off-actions">
        <button class="off-btn danger" onclick={turnOff}>Turn off</button>
        <button class="off-btn" onclick={() => (showDur = true)}>Turn off for…</button>
      </div>
    {:else}
      <p class="off-msg">Turn tracking back on automatically after…</p>
      <div class="dur-grid">
        {#each OFF_DURATIONS as d}
          <button class="dur-btn" onclick={() => snoozeOff(d.min)}>{d.label}</button>
        {/each}
      </div>
      <button class="off-back" onclick={() => (showDur = false)}>‹ Back</button>
    {/if}
  </Modal>
{/if}

{#if $wizardOpen}
  <FirstRunWizard />
{/if}

<!-- The shade drops from under the header, so it lives outside <main> like the other
     top-level layers. Its own scrim + pushOverlay handle BACK/Escape/tap-away. -->
{#if noticesOpen && authState === 'app'}
  <NotificationCenter onclose={() => (noticesOpen = false)} />
{/if}

<UndoBar />
<Toasts />

<style>
  .splash {
    min-height: 100vh;
    display: grid;
    place-items: center;
  }
  .brand-mark,
  .brand {
    font-size: var(--fs-18);
    font-weight: var(--fw-bold);
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .brand-mark span,
  .brand span {
    color: var(--accent);
  }

  /* brand-navy app bar: the launcher tile's own navy gradient, in BOTH themes. Two rounds
     of tinting surface-1 still read as "another content card" — chrome needs a surface no
     card uses. Every token the bar's children read (text tiers, borders, soft fills,
     accent, semantic states) is re-scoped here to ink-on-navy, so ConnectionPill /
     ThemeToggle / the hdr-btns restyle themselves without knowing about the bar. */
  /* the sticky unit: navy bar + (while driving) the HUD band. It carries the position/z-index
     .topbar used to, so the band is part of the header rather than a row under it. */
  .headerstack {
    position: sticky;
    top: 0;
    z-index: 50;
  }
  /* only exists to carry the bell's fade; must lay out exactly as the bell did */
  .bellwrap {
    display: inline-flex;
  }
  .topbar {
    --text: #f3f7fd;
    --text-dim: #a7b6cb;
    --text-mut: #71829b;
    --border: rgba(255, 255, 255, 0.14);
    --border-strong: rgba(255, 255, 255, 0.3);
    --surface-1: #16263e;
    --surface-2: rgba(255, 255, 255, 0.07);
    --surface-3: rgba(255, 255, 255, 0.1);
    --accent: #56c8ff;
    --accent-strong: #8ad8ff;
    --accent-soft: rgba(86, 200, 255, 0.16);
    --accent-contrast: #04121c;
    --good: #2ee6a8;
    --good-soft: rgba(46, 230, 168, 0.16);
    --warn: #ffb340;
    --warn-soft: rgba(255, 179, 64, 0.14);
    --bad: #ff5d6e;
    --bad-soft: rgba(255, 93, 110, 0.15);
    /* the bar's vertical padding lives on .topbar-inner, so the live-drive band can render as
       a flush second row against the header's bottom edge rather than inside its padding */
    padding: 0;
    background: linear-gradient(135deg, #1a2c45, #0c1626);
    border-bottom: 1px solid rgba(9, 16, 28, 0.9);
    box-shadow: 0 10px 26px -10px rgba(4, 10, 20, 0.55);
  }
  /* same centered column as <main>, so the logo + actions line up with the
     content's outer edges (the drive table) instead of the viewport edges */
  .topbar-inner {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    max-width: var(--maxw);
    width: 100%;
    margin: 0 auto;
    padding: var(--sp-4) var(--sp-5);
  }
  .brand {
    text-decoration: none;
    font-family: var(--font-display);
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .brand .mark {
    width: 26px;
    height: 26px;
  }
  /* section title: hidden on desktop (the nav shows where you are), the mobile app-bar's
     brand mark + active-tab title on small screens */
  .section {
    display: none;
    align-items: center;
    gap: 10px;
    min-width: 0;
    text-decoration: none;
  }
  /* the backgroundless D mark — no chip tile, no hairline; the art carries its own
     depth. Theme-aware: the navy mark shows on the light theme, the pale one on dark
     (explicit data-theme override first, else the OS preference). */
  .brand-chip {
    flex: none;
    width: 34px;
    height: 34px;
  }
  .mark {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: contain;
  }
  .mark-dark {
    display: none;
  }
  /* both dark themes (slate + true-black OLED) take the pale mark */
  :global(html[data-theme='dark']) .mark-light,
  :global(html[data-theme='oled']) .mark-light {
    display: none;
  }
  :global(html[data-theme='dark']) .mark-dark,
  :global(html[data-theme='oled']) .mark-dark {
    display: block;
  }
  @media (prefers-color-scheme: dark) {
    :global(html:not([data-theme='light'])) .mark-light {
      display: none;
    }
    :global(html:not([data-theme='light'])) .mark-dark {
      display: block;
    }
  }
  /* inside the always-navy bar the pale D is the mark in both themes (the theme swap
     above still governs the mark everywhere else, e.g. the wizard) */
  .topbar .mark-light {
    display: none;
  }
  .topbar .mark-dark {
    display: block;
  }
  .section-label {
    min-width: 0;
    font-family: var(--font-head);
    font-size: var(--fs-29);
    font-weight: var(--fw-bold);
    letter-spacing: -0.03em;
    /* 1.25, not tighter: with overflow:hidden for the ellipsis, anything less clips
       descenders (the g in "Settings") */
    line-height: 1.25;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .nav-desktop {
    display: flex;
    gap: 3px;
    margin: 0 auto;
    background: var(--surface-3);
    border: 1px solid transparent;
    border-radius: var(--r-pill);
    padding: 3px;
  }
  .nav-item {
    padding: 7px 16px;
    border-radius: var(--r-pill);
    font-family: var(--font-display);
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    color: var(--text-dim);
    text-decoration: none;
    transition: color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .nav-item:hover {
    color: var(--text);
  }
  .nav-item.active {
    background: var(--accent);
    color: var(--accent-contrast);
  }
  .actions {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  /* header icon-buttons: tracking on/off + (manual) idle⇄drive, sitting right of the
     connection cloud. Deliberately look like buttons — bordered, tinted when active. */
  /* soft icon buttons: a rounded, soft-filled chip with a hairline border (the accent/green
     semantic states below layer their own fill on top) */
  .hdr-btn {
    position: relative;
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    flex: none;
    padding: 0;
    border: 1px solid var(--border);
    background: var(--surface-3);
    border-radius: var(--r-md);
    color: var(--text-dim);
    cursor: pointer;
    transition: color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease),
      border-color var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
  }
  .hdr-btn svg {
    width: 20px;
    height: 20px;
    fill: currentColor;
    display: block;
  }
  .hdr-btn:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 10%, var(--surface-3));
    border-color: var(--border-strong);
  }
  .hdr-btn:active {
    transform: scale(0.95);
  }
  /* tracking ON → green + tinted, but the outline stays so it still reads as a button */
  .hdr-btn.track.on {
    color: var(--good);
    background: var(--good-soft);
    border-color: color-mix(in srgb, var(--good) 55%, transparent);
  }
  /* …unless the logger says it was killed: amber wins over the green, with a dot at the corner
     so the state survives a glance (and reads for anyone who can't separate the two hues) */
  .hdr-btn.track.on.warn {
    color: var(--warn);
    background: var(--warn-soft);
    border-color: color-mix(in srgb, var(--warn) 60%, transparent);
  }
  .warn-dot {
    position: absolute;
    top: -2px;
    right: -2px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--warn);
    /* ringed in the bar's own surface (re-scoped to navy at the top of .topbar), so the dot
       reads as a badge sitting on the button rather than a smudge on its border */
    box-shadow: 0 0 0 2px var(--surface-1);
  }
  /* mode toggle only shows in Manual → accent so it reads as the live tier control */
  .hdr-btn.mode {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }

  /* ---- "turn tracking off" dialog (Turn off · Turn off for… → durations) ---- */
  .off-msg {
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-14);
    color: var(--text-dim);
    line-height: 1.45;
  }
  .off-actions {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .off-btn {
    min-height: 48px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: var(--r-sm);
    font-size: var(--fs-15);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .off-btn.danger {
    border-color: transparent;
    background: var(--bad-soft, color-mix(in srgb, var(--bad) 15%, transparent));
    color: var(--bad);
  }
  .off-btn:active {
    transform: scale(0.99);
  }
  .dur-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--sp-2);
  }
  .dur-btn {
    min-height: 52px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: var(--r-sm);
    font-size: var(--fs-15);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .dur-btn:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
  .off-back {
    margin-top: var(--sp-3);
    border: 0;
    background: transparent;
    color: var(--text-mut);
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    cursor: pointer;
    padding: var(--sp-2) 0 0;
  }

  main {
    max-width: var(--maxw);
    margin: 0 auto;
    padding: var(--sp-5) var(--sp-5) var(--sp-8);
  }
  /* Clip the swipe slide-in so the 18px enter-offset never spills a horizontal
     scrollbar. `clip` (not `hidden`) keeps the content's sticky table headers
     referencing the viewport, so they still stick. */
  .route-clip {
    overflow-x: clip;
  }

  /* ---- the app, sitting behind an open drive card ----
     `.behind` is a real, live mount of the tab the drive was opened from — pinned to the
     viewport so it can't scroll with the card, and inert so nothing in it can be reached.
     `.behind-scrim` blurs it: backdrop-filter is GPU-composited, where a `filter: blur()` on the
     whole view subtree would repaint it every frame.

     Both layers sit at NEGATIVE z-index. That paints them above the page background but beneath
     every in-flow descendant of `.app` — so the card, the header, the tab bar and the dialogs all
     stack over the backdrop with no changes of their own. The alternative (lifting <main> to a
     positive z-index) would have turned <main> into a stacking context and trapped the things
     that deliberately escape it — DriveDetail's ⋯ menu at z-index 1200 would have fallen behind
     the tab bar. Nothing outside these two rules has to know the backdrop exists. */
  .behind {
    position: fixed;
    inset: 0;
    z-index: -2;
    overflow: hidden;
    pointer-events: none;
  }
  /* the mount is a page, so give it the page's column and its space under the header */
  .behind-inner {
    max-width: var(--maxw);
    margin: 0 auto;
    padding: var(--sp-4) var(--sp-4) 0;
    padding-top: calc(var(--header-h, 56px) + var(--sp-4));
  }
  .behind-scrim {
    position: fixed;
    inset: 0;
    z-index: -1;
    pointer-events: none;
    backdrop-filter: blur(14px) saturate(0.9);
    -webkit-backdrop-filter: blur(14px) saturate(0.9);
    background: color-mix(in srgb, var(--bg) 55%, transparent);
  }

  /* bottom tab bar — mobile only */
  .tabbar {
    display: none;
  }

  @media (max-width: 720px) {
    .nav-desktop {
      display: none;
    }
    /* on mobile the section name is the header title; the wordmark steps aside */
    .brand {
      display: none;
    }
    .section {
      display: flex;
    }
    /* the connection cloud + tracking/mode buttons sit on the RIGHT of the header (the
       old native floating pill is gone — these buttons replace it) */
    .actions {
      margin-left: auto;
    }
    /* In-car target size. These two are hit one-handed, at a glance, on a moving dash, so on
       the phone they take the 44px floor (WCAG 2.5.5) rather than the 38px desktop size. */
    .hdr-btn {
      width: 44px;
      height: 44px;
    }
    /* theme lives in Settings on mobile — drop the redundant header toggle */
    .theme-wrap {
      display: none;
    }
    .topbar-inner {
      padding: var(--sp-4) var(--sp-4);
      gap: var(--sp-2);
    }
    main {
      padding: var(--sp-4) var(--sp-4) calc(86px + env(safe-area-inset-bottom));
    }
    .tabbar {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      z-index: 60;
      background: var(--surface-1);
      border-top: 1px solid var(--border-strong);
      box-shadow: 0 -6px 20px var(--shadow-color);
      padding-bottom: env(safe-area-inset-bottom);
    }
    .tab {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
      padding: 9px 0 8px;
      color: var(--text-dim);
      text-decoration: none;
      font-size: var(--fs-11);
      font-weight: var(--fw-semibold);
      letter-spacing: 0.01em;
    }
    /* the icon sits in a pill that fills with accent-soft when the tab is active,
       giving each tab a clearly-defined selected state */
    .tab .ico {
      width: 52px;
      height: 32px;
      display: grid;
      place-items: center;
      border-radius: var(--r-pill);
      transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
    }
    .tab .ico svg {
      width: 25px;
      height: 25px;
      fill: currentColor;
      display: block;
    }
    .tab.active {
      color: var(--accent);
    }
    .tab.active .lab {
      font-weight: var(--fw-bold);
    }
    .tab.active .ico {
      background: var(--accent-soft);
    }
  }
</style>
