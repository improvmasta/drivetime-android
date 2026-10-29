<script>
  // The live drive HUD — the instrument cluster, ported from design/drive-panel-mockup.html
  // ("take 11").
  //
  // ONE OBJECT, TWO STATES. The mockup is a single `.drive` element that swaps its contents
  // (`.drive.shut .strip` / `.drive.shut .open-only { display: none }`), and that is the whole
  // idea: the strip you glance at and the panel you open are the same instrument, not a summary
  // bar with a duplicate panel under it. This port needs two ELEMENTS to say that, because the
  // two states have opposite layout needs and no single element has both:
  //
  //   1. The BAND — in flow, a second row of the app bar (App.svelte renders it inside
  //      .headerstack, the sticky unit). Being in flow is the point: it grows --header-h, so
  //      <main> starts below the strip and the app is never underneath it. It is NOT inside
  //      .topbar's ink-on-navy token scope — that is why the drive bar used to stay dark in a
  //      light app — so it wears the panel's own instrument face.
  //   2. The PANEL — `position: fixed`, portaled to <body>, docked at the band's OWN TOP
  //      (--header-h minus --band-h) and painted over it. It must not push the app down, so it
  //      cannot be in flow; it must not re-measure the header, so it cannot be in the stack.
  //      Opening slides it downward out of that same top edge, over the band and over the app.
  //
  // So the band is both the collapsed state AND the open panel's footprint, and the panel opens
  // exactly where the strip was, wearing the same face. Nothing is ever shown twice: while the
  // panel is open the band is behind it, and inert + aria-hidden so it isn't read out twice
  // either. Both facts are load-bearing — dock the panel at --header-h instead and you get the
  // band and the panel stacked, each claiming the same drive.
  //
  // What stays showing under the panel is blurred and dimmed by .cast, which is what makes it
  // read as a sheet lying on the app rather than another section of the page. Only the EXPANDED
  // panel is a sheet — a collapsed strip is a status bar the app runs underneath, so the cast
  // goes with it.
  //
  // Every surface value (--well/--face-grad/--glow/--rim/--heat-*/--cast-*) is a token, per
  // theme, in tokens.css. That is not tidiness: a lit surface on a dark panel is a glow, and on
  // a white one it is a smudge, so the two cannot share numbers. See the tokens' own comments.
  import { fade, slide } from 'svelte/transition'
  import { activeDrive, addMarker, setDashboardOpen } from '../lib/live.js'
  import { durClock, clockS, clockHM, spd, speedUnit, distMi1, distUnit } from '../lib/format.js'
  import { getPref, setPref } from '../lib/prefs.js'
  import { pushOverlay } from '../lib/backstack.js'
  import { orderedTags } from '../lib/stores.js'
  import { setKeepScreenOn } from '../lib/native.js'
  import { pendingTag, setLiveTag, clearPendingTag } from '../lib/pendingtag.js'
  import Switch from './Switch.svelte'

  let d = $derived($activeDrive)

  // The mid-drive tag chosen in the HUD (applied to the drive's row once it materializes,
  // pendingtag.js). Highlight the chip only while it belongs to THIS live drive; a leftover
  // choice from a previous drive is pruned when a new one starts.
  let liveTagId = $derived($pendingTag && d && $pendingTag.startedTs === d.startedTs ? $pendingTag.tagId : null)
  let liveTag = $derived(liveTagId ? $orderedTags.find((t) => t.id === liveTagId) || null : null)
  $effect(() => {
    if (d && $pendingTag && $pendingTag.startedTs !== d.startedTs) clearPendingTag()
  })

  // ── the clock ──────────────────────────────────────────────────────────────────────────
  // It used to skip numbers and stick. A 1000ms interval reading Date.now() drifts — the
  // callback lands a few ms late, every late-ness accumulates, and the value it reads is at an
  // arbitrary offset into the second — so rounding to the nearest second makes the display jump
  // 3:47 → 3:49 whenever the sample lands past the half-second, and repeat 3:47 twice whenever
  // it doesn't. Three fixes, all needed:
  //   sample FASTER than 1 Hz (200ms), so no whole second is ever missed;
  //   QUANTISE the clock to the whole second, so the value is stable within it and Svelte
  //     re-renders on the tick rather than on the sample;
  //   FLOOR the elapsed seconds, never round — a stopwatch shows the second it has completed.
  let nowMs = $state(Math.floor(Date.now() / 1000) * 1000)
  $effect(() => {
    if (!d) return
    const t = setInterval(() => {
      const q = Math.floor(Date.now() / 1000) * 1000
      if (q !== nowMs) nowMs = q
    }, 200)
    return () => clearInterval(t)
  })
  // The instrument reading (durClock): "02:50" until there is an hour, then "1:02:50". 'm s' is
  // prose — you read it, rather than glancing at it. The hour arriving does re-lay the row out,
  // which is a real cost, but it is the CELL's to absorb: every cell here is sized for the wide
  // form (see the well's .mg.t), so nothing reflows when it lands. Padding "00:" in for the
  // whole of every sub-hour drive was the more expensive answer.
  const elapsed = (s) => durClock(Math.max(0, s || 0) / 60)
  let nowS = $derived(nowMs / 1000)
  let elapsedS = $derived(d ? nowS - d.startedTs : 0)
  // How long the current stop has run. Counted from the logger's own first stopped fix, so the
  // clock is the real length of the stop and it survives the WebView being closed and reopened.
  let stoppedS = $derived(d && !d.moving && d.stoppedSince ? Math.max(0, nowS - d.stoppedSince) : null)

  let expanded = $state(false)
  // The band's measured height, published to :root as --band-h so the portaled panel can dock at
  // the band's own top rather than below it. It has to be on :root for the same reason
  // --header-h does (App.svelte): the panel is a sibling of .app, so a property set anywhere
  // inside .app never reaches it, and it would silently fall back — docking a band's height too
  // low and stacking itself under the strip it replaces. Measured on the band and not derived
  // from a constant because the strip's height is its content's (a 44px key, the drawer line),
  // and stable while the panel is open because the band's contents never unmount — the panel
  // covers them.
  let bandH = $state(0)
  $effect(() => {
    document.documentElement.style.setProperty('--band-h', (d ? bandH : 0) + 'px')
  })

  $effect(() => setDashboardOpen(expanded))
  // BACK / Escape collapses (native shell + browser), via the shared overlay stack.
  $effect(() => {
    if (expanded) return pushOverlay(() => (expanded = false))
  })
  // If the drive ends while open, drop back to nothing.
  $effect(() => {
    if (!d && expanded) expanded = false
  })
  // The menus are the panel's, so they cannot outlive it being open.
  $effect(() => {
    if (!expanded) { screenMenu = false; tagMenu = false }
  })

  // ── the panel's own theme ──────────────────────────────────────────────────────────────
  // A dark cluster over a light app is the night-driving case, which is why this exists at all
  // and why it is not just the app's theme. 'app' declares nothing and inherits (tokens.css).
  let panelTheme = $state(getPref('dt_hud_pt', 'app'))
  const PANEL_THEMES = ['app', 'light', 'dark', 'oled']
  function setPanelTheme(v) {
    panelTheme = v
    setPref('dt_hud_pt', v)
  }

  // Keep the screen awake for the whole drive, not just while the panel is open — collapsing
  // the HUD to glance at Drives shouldn't let the phone go dark on the dash. Gated on there
  // BEING a drive, so a toggle left on can't hold the screen awake in the driveway.
  let keepAwake = $state(getPref('dt_hud_awake', '0') === '1')
  function setAwake(v) {
    keepAwake = v
    setPref('dt_hud_awake', v ? '1' : '0')
  }
  $effect(() => {
    const want = !!d && keepAwake
    setKeepScreenOn(want)
    return () => { if (want) setKeepScreenOn(false) }
  })

  // Reduced-motion (Lindsay runs it ON): keep a transition so the change still reads, but drop
  // the positional travel to a plain cross-fade — the fly is what that setting is about.
  const rm = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  // The band is in flow, so it opens the header by growing it — height, not travel.
  const bandT = (node) => (rm ? fade(node, { duration: 140 }) : slide(node, { duration: 200 }))
  // The panel opens by GROWING out of the band's bottom edge, not by flying in from off-screen.
  // Its top is the band's top, so a slide is the honest motion: the same object, unrolling. A
  // fly also left the band's slot showing the app for the first half of the travel, since the
  // panel only reaches up to cover it near the end.
  const panelT = (node) => (rm ? fade(node, { duration: 160 }) : slide(node, { duration: 240 }))

  // The panel is `position: fixed`, and the header it hangs from is a stacking context. Render
  // it into <body> so "fixed" keeps meaning the viewport.
  function portal(node) {
    document.body.appendChild(node)
    return { destroy: () => node.remove() }
  }

  // Swipe the panel UP to collapse. The panel is ALSO a scroll container, and dragging toward
  // the top is how you scroll it — so the gesture only counts where it cannot be a scroll: on
  // the collapse handle, or when the content doesn't overflow.
  // One pull, one distance, both directions.
  const SWIPE_PX = 48
  let panelEl = $state(null)
  let swipe = null
  function onTouchStart(e) {
    const t = e.touches[0]
    const scrolls = panelEl && panelEl.scrollHeight - panelEl.clientHeight > 1
    const onHandle = !!e.target.closest?.('.handle')
    swipe = onHandle || !scrolls ? { x: t.clientX, y: t.clientY } : null
  }
  function onTouchMove(e) {
    if (!swipe) return
    const t = e.touches[0]
    const up = swipe.y - t.clientY
    if (up > SWIPE_PX && up > Math.abs(t.clientX - swipe.x)) { swipe = null; expanded = false }
  }
  function onTouchEnd() { swipe = null }

  // ── pulling the drawer DOWN ────────────────────────────────────────────────────────────
  // The other half of the gesture. The panel already closed on a swipe up, and the band now says
  // "drawer" with a line on it — so a hand reaches for the pull before it finds the tap, and
  // finding nothing there makes the line a decoration rather than an affordance.
  //
  // A threshold, not a finger-follow: the same deal the collapse makes, and the panel's own open
  // animation is what plays. The band is not a scroll surface (`touch-action: none`), so a drag
  // on it is unambiguous — there is nothing else it could have meant.
  let bandSwipe = null
  let bandDragged = false
  function onBandTouchStart(e) {
    const t = e.touches[0]
    bandSwipe = { x: t.clientX, y: t.clientY }
    bandDragged = false
  }
  function onBandTouchMove(e) {
    if (!bandSwipe) return
    const t = e.touches[0]
    const down = t.clientY - bandSwipe.y
    if (down > SWIPE_PX && down > Math.abs(t.clientX - bandSwipe.x)) {
      bandSwipe = null
      bandDragged = true
      expanded = true
    }
  }
  function onBandTouchEnd() { bandSwipe = null }
  // The tap under the finger must not also fire. The strip's tap TOGGLES, so it would shut the
  // drawer the pull just opened — the gesture would look like it did nothing — and a pull that
  // began on the Mark key would stamp a marker nobody asked for. Captured, so it reaches neither
  // button. Cleared on the next touchstart, since a cancelled drag may never produce a click.
  function onBandClickCapture(e) {
    if (!bandDragged) return
    bandDragged = false
    e.stopPropagation()
    e.preventDefault()
  }

  let justMarked = $state(false)
  let flashT
  async function mark() {
    if (!(await addMarker())) return
    justMarked = true
    clearTimeout(flashT)
    flashT = setTimeout(() => (justMarked = false), 1400)
  }

  // Split is OUT of the key column for now — the plumbing (driveActions.splitDrive, exempt from
  // the min-size gate) is untouched and the drive page still splits. It was the one key that cut
  // the drive in two while looking exactly like the two that don't, and a mis-tap in the car is
  // expensive. It comes back when it looks like what it does.

  // The marks card is shut until there is something in it, and a mark is what opens it. With no
  // marks its bar is not a disclosure at all — it is the drive's start point (below), so there is
  // nothing behind it to open and no empty state to explain the feature to someone who is driving.
  //
  // Only TRANSITIONS act, never the level: `d` is a fresh object every tick, so re-asserting
  // "0 marks → shut" on each of them would slam the card shut under a hand trying to open it.
  let marksOpen = $state(false)
  let seenMarks = -1
  $effect(() => {
    const n = d?.markers ?? 0
    if (n === seenMarks) return
    const had = seenMarks
    seenMarks = n
    if (n > had && n > 0) marksOpen = true // a mark just landed — show what it did
    else if (n === 0) marksOpen = false // a new drive, with nothing in it yet
  })

  // ── the two quick-menus ────────────────────────────────────────────────────────────────
  let screenMenu = $state(false)
  let tagMenu = $state(false)
  function toggleMenu(which) {
    const open = which === 'screen' ? !screenMenu : !tagMenu
    screenMenu = which === 'screen' && open
    tagMenu = which === 'tag' && open
  }
  // Click-away / Escape. Bound on window while a menu is open, so there is no always-on
  // document listener for a panel that is closed 99% of the time.
  function onDocClick(e) {
    if (!e.target.closest?.('.popover, .key.hasmenu')) { screenMenu = false; tagMenu = false }
  }
  function onKeydown(e) {
    if (e.key === 'Escape' && (screenMenu || tagMenu)) {
      e.stopPropagation()
      screenMenu = false
      tagMenu = false
    }
  }

  // ── the speed heat ramp ────────────────────────────────────────────────────────────────
  // Nothing below the redline: colour before then is noise you learn to ignore, and the point
  // is that going fast LOOKS different. Past it the digits ramp amber → red. --glow is 0 in
  // light, so the bloom simply doesn't happen there (a glow on white is a smudge).
  const REDLINE = 75
  const MAXV = 100
  let heat = $derived.by(() => {
    const v = d?.speedMph
    if (v == null || v <= REDLINE) return 0
    return Math.min(1, Math.pow((v - REDLINE) / (MAXV - REDLINE), 1.7))
  })

  const fmtNum = (v) => (v == null ? '—' : Math.round(v))
  const rpm = $derived(d?.obd?.rpm ?? null)
  // The rail: start → mark → mark → here. The live leg's clock counts up here rather than
  // waiting on live.js's 5s stats recompute; its miles come from that recompute.
  //
  // NOTHING shows until there is a mark. With no marks the rail's only content is "Start → here",
  // which is the drive — the same clock and the same miles the readout above is already showing,
  // drawn as a diagram. A mark is what makes a stretch worth naming, so the rail begins when the
  // first one lands: Start appears then, retroactively, because only then does it bound anything.
  // Until then the card is the START line, which is that same Start node with nothing yet to bound.
  //
  // Empty is the truthful test for the card, not `markers > 0`: the legs come from the stats
  // recompute, so this is what actually HAS content to draw. The two agree — a new mark forces
  // that recompute (live.js) rather than waiting out its throttle.
  let legs = $derived(d?.markers ? (d?.legs ?? []) : [])
</script>

<svelte:window on:click={screenMenu || tagMenu ? onDocClick : undefined}
               on:keydown={screenMenu || tagMenu ? onKeydown : undefined} />

{#if d}
  <!-- The band: the collapsed strip, wearing the panel's face (not the header's navy), and the
       open panel's footprint. While the panel is open it is behind it — inert and aria-hidden,
       so the strip is neither tappable nor read out from under the sheet that replaced it. -->
  <div class="band" data-pt={panelTheme} class:stopped={!d.moving} class:covered={expanded}
       transition:bandT bind:clientHeight={bandH} inert={expanded} aria-hidden={expanded}
       ontouchstart={onBandTouchStart} ontouchmove={onBandTouchMove}
       ontouchend={onBandTouchEnd} ontouchcancel={onBandTouchEnd}
       onclickcapture={onBandClickCapture}
       role="status" aria-live="polite">
    <button class="strip" onclick={() => (expanded = !expanded)} aria-expanded={expanded}
            aria-label="Expand drive panel">
      <span class="sigdot"></span>
      <span class="sv spd" style="--heatink:{heat > 0 ? `color-mix(in srgb, var(--heat-2) ${Math.round(heat * 100)}%, var(--text))` : 'var(--text)'}">
        <b class="num">{d.speedMph == null ? '—' : spd(d.speedMph)}</b><em>{speedUnit()}</em>
      </span>
      <span class="sv"><b class="num">{distMi1(d.miles)}</b><em>{distUnit()}</em></span>
      <span class="sv"><b class="num">{elapsed(elapsedS)}</b><em>elapsed</em></span>
    </button>
    <button class="key mark" class:hit={justMarked} onclick={mark}
            aria-label={justMarked ? 'Marker set' : 'Set a marker at this place and time'}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c-3.87 0-7 3.13-7 7 0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm1 11h-2v-3H8V8h3V5h2v3h3v2h-3v3z"/></svg>
    </button>
  </div>
{/if}

{#if d && expanded}
  <div use:portal>
    <!-- the cast: the app, still there, blurred and dimmed under the sheet -->
    <div class="cast" data-pt={panelTheme} transition:fade={{ duration: 160 }}
         onclick={() => (expanded = false)} role="presentation"></div>

    <div class="drive" data-pt={panelTheme} class:stopped={!d.moving} class:noobd={rpm == null}
         transition:panelT bind:this={panelEl}
         ontouchstart={onTouchStart} ontouchmove={onTouchMove}
         ontouchend={onTouchEnd} ontouchcancel={onTouchEnd}
         role="dialog" aria-label="Drive dashboard" tabindex="-1">
      <div class="pgrid">
        <div class="pmain">
          <!-- The start PLACE is not here: it moved down to the marks card, which labels it
               properly (the START line, or the Start node once there are marks). A place name is
               a full row's worth of text, and riding the tail of this one it was only ever a
               truncated stub — "Pinnacles National Park Hig…". This line is the drive's state
               and its two clocks; that is all it has room to be. -->
          <div class="statusline">
            <span class="sig"><span class="dot"></span>{d.moving ? 'Driving' : 'Stopped'}</span>
            {#if stoppedS != null}<span class="since num">{elapsed(stoppedS)}</span>{/if}
            <span class="since">since {clockHM(d.startedTs)}</span>
          </div>

          <!-- THE line. rpm/miles/elapsed sit against the speed because they belong to it;
               pushed to opposite ends they read as two separate things. -->
          <div class="statLine">
            <span class="hd spd"
                  style="--heat:{heat.toFixed(3)}; --heatink:{heat > 0 ? `color-mix(in srgb, var(--heat-2) ${Math.round(heat * 100)}%, var(--text))` : 'var(--text)'}">
              <b class="num">{d.speedMph == null ? '—' : spd(d.speedMph)}</b><span>{speedUnit()}</span>
            </span>
            {#if rpm != null}
              <span class="hd"><b class="num">{fmtNum(rpm)}</b><span>rpm</span></span>
            {/if}
            <span class="hd"><b class="num">{distMi1(d.miles)}</b><span>{distUnit()}</span></span>
            <span class="hd"><b class="num">{elapsed(elapsedS)}</b><span>elapsed</span></span>
          </div>

          <div class="well-slot">
            <div class="well">
              <div class="mg"><span class="mk">Avg</span><span class="mv num">{d.avgMph == null ? '—' : spd(d.avgMph)}</span></div>
              <div class="mg"><span class="mk">Top</span><span class="mv num">{d.maxMph == null ? '—' : spd(d.maxMph)}</span></div>
              <div class="mg"><span class="mk">Hwy</span><span class="mv num">{d.hwyAvgMph == null ? '—' : spd(d.hwyAvgMph)}</span></div>
              <!-- .t = a duration cell. It is wider than a speed cell because it holds a wider
                   value: "1:02:50" against "62". Equal fifths made these two the only cells that
                   could not hold their own reading — they wrapped at "00:02:44", an hour before
                   the drive was anywhere near needing the hour. -->
              <div class="mg grp t"><span class="mk">Moving</span><span class="mv num">{d.movingS == null ? '—' : elapsed(d.movingS)}</span></div>
              <!-- barely shaded: orange is distracting when you are driving -->
              <div class="mg shade t"><span class="mk">Stopped</span><span class="mv num">{d.stoppedS == null ? '—' : elapsed(d.stoppedS)}</span></div>
            </div>
          </div>
        </div>

        <!-- Icons only, and Mark at the BOTTOM. The labels went because at 7.5px they were under
             the size type is legible at anyway — a caption you cannot read in a moving car is
             just texture around the glyph you actually navigate by. The order reversed because
             the one key you reach for while driving should be the one nearest your thumb, and
             the two that open a menu (both of which are things you do parked) should not be. -->
        <div class="keys">
          <button class="key hasmenu" class:on={keepAwake} onclick={() => toggleMenu('screen')}
                  aria-haspopup="true" aria-expanded={screenMenu} aria-label="Screen options">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0-5 2 3h-4l2-3zm0 20-2-3h4l-2 3zM2 12l3-2v4l-3-2zm20 0-3 2v-4l3 2zM5.6 5.6l3.2 1.2-2 2L5.6 5.6zm12.8 12.8-3.2-1.2 2-2 1.2 3.2zM5.6 18.4l1.2-3.2 2 2-3.2 1.2zM18.4 5.6l-1.2 3.2-2-2 3.2-1.2z"/></svg>
          </button>

          <button class="key hasmenu" class:on={!!liveTag} onclick={() => toggleMenu('tag')}
                  aria-haspopup="true" aria-expanded={tagMenu} aria-label="Tag this drive">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.41 11.58 12.41 2.58A2 2 0 0 0 11 2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 .59 1.42l9 9a2 2 0 0 0 2.82 0l7-7a2 2 0 0 0 0-2.84zM6.5 8A1.5 1.5 0 1 1 8 6.5 1.5 1.5 0 0 1 6.5 8z"/></svg>
          </button>

          <button class="key mark" class:hit={justMarked} onclick={mark}
                  aria-label={justMarked ? 'Marker set' : 'Set a marker at this place and time'}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c-3.87 0-7 3.13-7 7 0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm1 11h-2v-3H8V8h3V5h2v3h3v2h-3v3z"/></svg>
          </button>

          {#if tagMenu}
            <div class="popover" role="dialog" aria-label="Tag this drive">
              <span class="polbl">Tag this drive</span>
              <div class="tagrow" role="group" aria-label="Tag this drive">
                {#each $orderedTags as t (t.id)}
                  <button class="tagchip" class:on={liveTagId === t.id} style="--pc:{t.color}"
                          aria-pressed={liveTagId === t.id}
                          onclick={() => setLiveTag(d.startedTs, t.id)}>
                    <span class="tdot"></span>{t.name}
                  </button>
                {/each}
              </div>
              <span class="pofoot">Lands on the drive's row once it finishes.</span>
            </div>
          {/if}

          {#if screenMenu}
            <div class="popover" role="dialog" aria-label="Screen options">
              <div class="porow">
                <span class="pl"><b>Keep screen on</b><small>Until this drive ends</small></span>
                <Switch on={keepAwake} label="Keep screen on" onchange={setAwake} />
              </div>
              <div class="posec">
                <span class="polbl">Driving panel theme</span>
                <div class="ptseg" role="group" aria-label="Driving panel theme">
                  {#each PANEL_THEMES as pt (pt)}
                    <button aria-pressed={panelTheme === pt} onclick={() => setPanelTheme(pt)}>
                      {pt === 'oled' ? 'OLED' : pt[0].toUpperCase() + pt.slice(1)}
                    </button>
                  {/each}
                </div>
              </div>
            </div>
          {/if}
        </div>
      </div>

      <!-- The marks card, which has two lives.
           With no marks it is not a card at all — it is one line, and that line is the drive's
           START POINT. That is the good trade: the place name gets a full-width row of its own
           (it used to be the truncated tail of the status line), the card stops advertising an
           empty list, and there is nothing to expand because a start point has no contents.
           A mark turns it into the rail — and the start point moves down to the Start node,
           which is the thing it actually labels. -->
      {#if legs.length}
        <div class="marks" class:shut={!marksOpen}>
          <button class="mbar" onclick={() => (marksOpen = !marksOpen)} aria-expanded={marksOpen}>
            <span class="e">Marks</span>
            <span class="n num">{d.markers ?? 0}</span>
            <span class="c" aria-hidden="true">{marksOpen ? '▲' : '▼'}</span>
          </button>
          <div class="mbody">
            <div class="rail">
              {#each legs as l, i (l.from.ts)}
                <span class="rnode" class:mark={l.from.kind === 'mark'}><i></i></span>
                {#if l.from.kind === 'mark'}
                  <span class="rname">
                    <span class="e m num">#{l.from.n}</span>
                    {#if l.from.label}<span class="pl">{l.from.label}</span>{/if}
                    <span class="t num">{clockS(l.from.ts)}</span>
                  </span>
                {:else}
                  <span class="rname">
                    <span class="e">Start</span>
                    {#if d.startPlace}<span class="pl">{d.startPlace}</span>{/if}
                    <span class="t num">{clockS(l.from.ts)}</span>
                  </span>
                {/if}
                <span class="rline" class:livel={l.live}><b></b></span>
                <span class="rleg" class:livelg={l.live}>
                  <span class="lv num">{distMi1(l.miles)}<em>{distUnit()}</em></span>
                  <span class="sep">/</span>
                  <span class="lv lt num">{l.live ? elapsed(nowS - l.from.ts) : elapsed(l.durS)}</span>
                  {#if !l.live}<span class="sep">/</span><span class="lq num">{spd(l.avgMph)} {speedUnit()}</span>{/if}
                </span>
                {#if i === legs.length - 1}
                  <span class="rnode now"><i></i></span>
                  <span class="rname soft">Here</span>
                {/if}
              {/each}
            </div>
          </div>
        </div>
      {:else if d.startPlace}
        <div class="marks">
          <div class="mbar startline">
            <span class="e">Start</span>
            <span class="pl">{d.startPlace}</span>
          </div>
        </div>
      {/if}

      <button class="handle" onclick={() => (expanded = false)} aria-expanded={true}
              aria-label="Collapse drive panel"><i></i></button>
    </div>
  </div>
{/if}


<style>
  /* ── the band: the collapsed strip ─────────────────────────────────────────────────────── */
  .band {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--sp-2) var(--sp-4) var(--sp-3);
    background: var(--face-grad);
    border-bottom: 1px solid var(--border);
    color: var(--text);
    --sig: var(--good);
    position: relative;
    /* pull it down to open — the drag is ours. Nothing scrolls from a fixed strip of app bar, so
       there is no gesture here to give back to the browser. */
    touch-action: none;
  }
  .band.stopped,
  .drive.stopped { --sig: var(--warn); }
  /* The band while the panel is over it: still a face and still a footprint, but with nothing on
     it. The face has to keep painting — the panel grows down over this slot, so blanking the
     whole band would leave a hole for the length of the transition, and the two wear the same
     --face-grad anyway. The CONTENT has to go, because it is the strip the panel replaced: it
     would otherwise ghost through the panel while it is still translucent, which is the same
     drive shown twice at 50% opacity. `visibility` and not `display` — the layout it holds open
     IS the panel's dock (--band-h). */
  .band.covered > * { visibility: hidden; }
  .band.covered::after { opacity: 0; }
  /* the signal bar: the drive's green/red light, read at a glance without taking a stat's room */
  .band::before,
  .drive::before {
    content: '';
    position: absolute;
    inset: 0 0 auto;
    height: 3px;
    background: var(--sig);
    z-index: 3;
  }
  .strip {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .sigdot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--sig);
    flex: none;
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--sig) 18%, transparent);
  }
  .sv {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
  }
  .sv b {
    font-size: var(--fs-22);
    font-weight: var(--fw-bold);
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.02em;
  }
  .sv.spd b { color: var(--heatink, var(--text)); }
  .sv em {
    font-style: normal;
    font-size: 9px;
    font-weight: var(--fw-semibold);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--text-mut);
  }
  .band .key.mark {
    margin-left: auto;
    width: 54px;
    flex: none;
    height: 44px;
  }

  /* ── the drawer line ───────────────────────────────────────────────────────────────────────
     The same line in both states — that is the whole of it. It read as an afterthought because
     it only existed once you were already inside: the collapsed band, the thing you actually
     have to discover opens, was the one state with no hint at all, and the bar that did exist
     was a lone pill in an empty 40px row that matched nothing else on the object.
     Now it is a persistent part of the instrument that moves with the drawer's edge: shut, it
     sits at the bottom of the band; open, at the bottom of the panel. It costs the band NOTHING
     — it lives in padding the strip already had (hence the absolute position). It is a hint, not
     a component: the whole bar is still the target, and the line never asks to be the one you
     hit. */
  .band::after,
  .handle i {
    width: 30px;
    height: 3px;
    border-radius: 2px;
    background: var(--text-mut);
    opacity: 0.45;
    transition: opacity var(--dur-fast) var(--ease), width var(--dur-fast) var(--ease);
  }
  .band::after {
    content: '';
    position: absolute;
    left: 50%;
    bottom: 4px;
    transform: translateX(-50%);
    pointer-events: none;
  }
  .band:active::after { opacity: 0.75; }

  /* ── the cast: the app under the sheet ─────────────────────────────────────────────────
     The SHADE is what says "recessed" — a tint alone is invisible on a light list by
     construction (white at 55% over white is a no-op), which is why the blur "wasn't there".
     Both values are tokens per theme; see tokens.css. Masked so it is strongest right under
     the panel and gone by the bottom: the app comes back as you look away from the sheet. */
  .cast {
    position: fixed;
    top: var(--header-h, 56px);
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 48;
    backdrop-filter: blur(var(--cast-blur)) saturate(0.9);
    -webkit-backdrop-filter: blur(var(--cast-blur)) saturate(0.9);
    /* The panel's own ground, at strength. This is what makes the SCREEN take the panel's
       theme rather than the panel merely sitting on a screen that disagrees with it: open an
       OLED cluster over the light app at night and the whole phone goes dark, which is the
       point of having a panel theme at all. It reads both ways — a light panel over the dark
       app lifts the screen instead.
       It was 55% and masked away to nothing by 92% of its height, which put the fade exactly
       where the drive list is: the effect was real at the top, where the opaque panel already
       covers it, and gone everywhere you could actually see it. No mask, and a ground that
       commits — the list stays legible underneath, but it is clearly behind glass.
       How FAR it commits is --cast-ground, a token, because the answer is per theme and the
       three cast values multiply: this was hardcoded at 88%, which on OLED's pure-black ground
       (plus its shade) landed at ~94% — past legible, short of opaque, so all that survived was
       blurred smears of the list. OLED sets it to 100% and stops pretending. See tokens.css. */
    background-color: color-mix(in srgb, var(--bg) var(--cast-ground, 88%), transparent);
    background-image: linear-gradient(var(--cast-shade), var(--cast-shade));
  }

  /* ── the panel ─────────────────────────────────────────────────────────────────────────── */
  .drive {
    /* the Switch needs a real pill track, the same exception Settings and Modal take */
    --r-pill: 999px;
    --sig: var(--good);

    position: fixed;
    /* The band's OWN top, not the header's bottom — the panel opens where the strip is and takes
       its place, because they are one object. Docking at --header-h put it immediately BELOW the
       band, which is what made the app show the drive twice: the strip's speed/miles/elapsed and
       its Mark key, and then a panel repeating all of it two pixels lower.
       --band-h is 0 whenever there is no band, so this degrades to the old dock rather than to a
       negative offset. */
    top: calc(var(--header-h, 56px) - var(--band-h, 0px));
    left: 0;
    right: 0;
    /* Above .headerstack (50) so it covers the band it replaces; it never rises past its own top,
       which is the topbar's bottom edge, so the navy bar is never covered by it. */
    z-index: 51;
    margin: 0 auto;
    width: 100%;
    max-width: var(--maxw);
    max-height: min(80dvh, 680px);
    overflow-y: auto;
    overscroll-behavior: contain;
    background: var(--face-grad);
    /* No bottom border: the shadow already parts the sheet from the app, and the border was the
       second of the two lines bracketing the drawer pill. The collapsed .band keeps its own —
       that one is a real edge doing real work, since a band in flow has no shadow under it. */
    box-shadow: 0 14px 34px -10px var(--shadow-color);
    color: var(--text);
  }
  @media (min-width: 721px) {
    .drive {
      border-radius: 0 0 var(--r-lg) var(--r-lg);
      width: calc(100% - 2 * var(--sp-5));
    }
  }

  /* the ONE line: speed · rpm · miles · elapsed, keys to the right. The labels set the column
     widths (ELAPSED is wider than 3:47), so the row can't reflow as the numbers change. */
  .pgrid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 54px;
    gap: var(--sp-4);
    padding: var(--sp-3) var(--sp-4) var(--sp-4);
    align-items: stretch;
  }
  .pmain {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .statusline {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-height: 18px;
  }
  .sig {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    font-size: var(--fs-11);
    font-weight: var(--fw-bold);
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--sig);
  }
  .sig .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--sig) 18%, transparent);
  }
  .statusline .since {
    font-size: var(--fs-11);
    color: var(--text-mut);
    font-variant-numeric: tabular-nums;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .statLine {
    display: flex;
    align-items: flex-end;
    gap: var(--sp-4);
    margin-top: var(--sp-2);
  }
  .hd {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .hd b {
    font-weight: var(--fw-bold);
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.045em;
    line-height: 0.84;
    font-size: var(--fs-20);
    color: var(--text-dim);
  }
  .hd span {
    font-size: 8px;
    font-weight: var(--fw-bold);
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--text-mut);
    margin-top: 8px;
  }
  .hd.spd { margin-right: var(--sp-1); }
  .hd.spd b {
    font-size: 4rem;
    color: var(--heatink, var(--text));
    text-shadow: 0 0 calc(30px * var(--glow) * var(--heat, 0))
      color-mix(in srgb, var(--heat-2) 60%, transparent);
  }
  .well-slot { margin-top: var(--sp-3); }

  /* ── the well ──────────────────────────────────────────────────────────────────────────── */
  .well {
    display: flex;
    background: var(--well);
    border-radius: var(--r-md);
    box-shadow: var(--well-inset);
    overflow: hidden;
  }
  .mg {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1px;
    padding: 8px 2px 9px;
    border-left: 1px solid var(--border);
  }
  .mg:first-child { border-left: 0; }
  .mg.grp { border-left-color: var(--border-strong); }
  /* A duration cell holds "1:02:50"; a speed cell holds "62". Splitting the well into equal
     fifths gave the three cells with nothing to say the same width as the two that had to fit
     nearly four times the characters — so the durations were the only readings in the panel that
     could not hold their own value, and they broke over two lines to do it. Weighted, every cell
     fits its widest real reading with room to spare at 360px, which is the narrowest phone this
     ships to; the speed cells still hold three digits and a unit-free label. */
  .mg.t { flex: 1.8 1 0; }
  .mg .mk {
    font-size: 8px;
    font-weight: var(--fw-semibold);
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--text-mut);
    white-space: nowrap;
  }
  .mg .mv {
    font-size: var(--fs-16);
    font-weight: var(--fw-semibold);
    color: var(--text);
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.02em;
    /* an instrument reading is one line or it is a bug — never let it wrap to make itself fit */
    white-space: nowrap;
  }
  .mg.shade { background: color-mix(in srgb, var(--text) 4%, transparent); }

  /* ── the key column ───────────────────────────────────────────────────────────────────
     Flat. A gradient, a rim highlight AND a drop shadow is a lot of lighting for a 50px
     control — at that size the effects stop reading as depth and start reading as plastic.
     One quiet fill, one hairline, real spacing. */
  .keys {
    display: flex;
    flex-direction: column;
    gap: 7px;
    position: relative;
  }
  .key {
    width: 100%;
    flex: 1 1 0;
    min-height: 40px;
    border: 0;
    border-radius: var(--r-md);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font: inherit;
    color: var(--text-dim);
    background: color-mix(in srgb, var(--text) 5%, transparent);
    box-shadow: inset 0 0 0 1px var(--border);
    transition:
      color var(--dur-fast) var(--ease),
      background var(--dur-fast) var(--ease),
      box-shadow var(--dur-fast) var(--ease),
      transform var(--dur-fast) var(--ease);
  }
  /* the glyph carries the key on its own now, so it gets the room the caption was using */
  .key svg {
    width: 21px;
    height: 21px;
    fill: currentColor;
  }
  .key:active { transform: translateY(1px); }
  /* toggled ON = an outline and nothing else */
  .key.on {
    color: color-mix(in srgb, var(--accent) 80%, var(--text-dim));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 55%, transparent);
  }
  /* Mark: unshaded. It earns its place with the accent, a taller cell, and an icon that says
     the verb — a pin with a +, because the verb is "add a mark". */
  .key.mark {
    flex: 1.5 1 0;
    color: var(--accent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 50%, transparent);
  }
  .key.mark svg {
    width: 25px;
    height: 25px;
  }
  .key.mark:active { transform: translateY(1px) scale(0.99); }
  .key.mark.hit {
    color: var(--good);
    background: var(--good-soft);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--good) 60%, transparent);
  }

  /* ── the quick-menus ─────────────────────────────────────────────────────────────────────
     Anchored to the TOP of the key column, because that is where the two keys that open a menu
     now are (Mark took the bottom). Bottom-anchored, a menu opened from the top key hung off the
     far end of the column and read as belonging to Mark. */
  .popover {
    position: absolute;
    right: calc(100% + var(--sp-2));
    top: 0;
    width: min(288px, 74vw);
    z-index: 6;
    border-radius: var(--r-lg);
    padding: var(--sp-3);
    background: var(--surface-1);
    border: 1px solid var(--border-strong);
    box-shadow: inset 0 1px 0 var(--rim), 0 14px 34px var(--shadow-color);
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .porow {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .porow .pl {
    display: flex;
    flex-direction: column;
    text-align: left;
  }
  .porow .pl b {
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text);
  }
  .porow .pl small {
    font-size: var(--fs-11);
    color: var(--text-mut);
  }
  .posec {
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-top: 1px solid var(--border);
    padding-top: var(--sp-3);
  }
  .polbl {
    font-size: 8px;
    font-weight: var(--fw-bold);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-mut);
    text-align: left;
  }
  .pofoot {
    font-size: var(--fs-11);
    color: var(--text-mut);
  }
  .ptseg {
    display: flex;
    gap: 3px;
    background: var(--well);
    border-radius: var(--r-md);
    padding: 3px;
    box-shadow: var(--well-inset);
  }
  .ptseg button {
    flex: 1 1 0;
    height: 34px;
    border: 0;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-11);
    font-weight: var(--fw-semibold);
    cursor: pointer;
  }
  .ptseg button[aria-pressed='true'] {
    background: var(--surface-1);
    color: var(--text);
    box-shadow: inset 0 1px 0 var(--rim), 0 1px 3px rgba(0, 0, 0, 0.3);
  }
  .tagrow {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .tagchip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 36px;
    padding: 0 13px;
    border: 1px solid var(--border);
    border-radius: var(--r-pill);
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: var(--fs-13);
    font-weight: var(--fw-medium);
    white-space: nowrap;
    cursor: pointer;
  }
  .tagchip .tdot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--pc, var(--text-mut));
  }
  .tagchip.on {
    color: var(--text);
    border-color: color-mix(in srgb, var(--pc) 60%, transparent);
    background: color-mix(in srgb, var(--pc) 16%, transparent);
  }

  /* ── the marks card ────────────────────────────────────────────────────────────────────── */
  .marks {
    margin: 0 var(--sp-4) var(--sp-3);
    border-radius: var(--r-lg);
    background: var(--well);
    box-shadow: var(--well-inset);
    overflow: hidden;
  }
  .mbar {
    width: 100%;
    min-height: 38px;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 0 var(--sp-3) 0 var(--sp-4);
    background: transparent;
    border: 0;
    font: inherit;
    text-align: left;
    cursor: pointer;
    color: var(--text-dim);
  }
  .mbar .c {
    margin-left: auto;
    font-size: 9px;
    color: var(--text-mut);
  }
  .marks.shut .mbody { display: none; }
  .mbar .e {
    font-size: 8px;
    font-weight: var(--fw-bold);
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--text-mut);
  }
  .mbar .n {
    font-size: var(--fs-13);
    font-weight: var(--fw-semibold);
    color: var(--text);
    font-variant-numeric: tabular-nums;
  }
  /* the START line: the same bar, with no disclosure — there is nothing behind it to open */
  .mbar.startline {
    cursor: default;
    padding-right: var(--sp-4);
  }
  .mbar .pl {
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    color: var(--text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mbody { padding: 0 var(--sp-4) var(--sp-4); }
  .rail {
    display: grid;
    grid-template-columns: 11px minmax(0, 1fr);
    column-gap: var(--sp-3);
  }
  /* node and name share a grid row, so they must share a height or the dots drift off */
  .rnode {
    grid-column: 1;
    display: flex;
    justify-content: center;
    align-items: center;
    height: 20px;
  }
  .rnode i {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-mut);
    display: block;
  }
  .rnode.mark i {
    background: var(--accent);
    width: 9px;
    height: 9px;
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent);
  }
  .rnode.now i {
    background: var(--sig);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--sig) 22%, transparent);
  }
  .rline {
    grid-column: 1;
    display: flex;
    justify-content: center;
  }
  .rline b {
    width: 2px;
    background: var(--border-strong);
    display: block;
    height: 100%;
    min-height: 28px;
    border-radius: 1px;
  }
  .rline.livel b {
    background: linear-gradient(var(--sig), color-mix(in srgb, var(--sig) 15%, transparent));
  }
  .rname {
    grid-column: 2;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    height: 20px;
    font-size: var(--fs-12);
    font-weight: var(--fw-semibold);
    color: var(--text);
    min-width: 0;
  }
  .rname .t {
    margin-left: auto;
    font-size: var(--fs-11);
    color: var(--text-mut);
    font-weight: var(--fw-medium);
    font-variant-numeric: tabular-nums;
  }
  /* Every node's name tag: which node this is, then where it was. START and #1 are the same part
     in the same slot — the Start node's is the START line the card wore before the first mark,
     moved to the node it labels, and a mark's is its number.
     It is coloured like its own dot: grey for Start and Here, accent for a mark. That is what
     makes the number an INDEX rather than another word in the row — you find "#2" by colour and
     position, the way you find the dot it belongs to, without reading the row it is in. */
  .rname .e {
    flex: none;
    font-size: 8px;
    font-weight: var(--fw-bold);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-mut);
  }
  /* the mark's number. Tabular so #9 → #10 doesn't shift the label beside it, and no tracking:
     letter-spacing is for words, and it only pushes the # away from its own digits. */
  .rname .e.m {
    font-size: 9px;
    letter-spacing: 0;
    color: var(--accent);
  }
  .rname .pl {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rname.soft {
    color: var(--text-mut);
    font-weight: var(--fw-bold);
    text-transform: uppercase;
    font-size: 8px;
    letter-spacing: 0.14em;
  }
  /* the leg line: quiet. It's a list of stretches, not a scoreboard — at 20px it shouted over
     the marks it belongs to. The hairline runs only in column 2, so it can't cut the rail. */
  .rleg {
    grid-column: 2;
    display: flex;
    align-items: baseline;
    gap: 7px;
    padding: 7px 0 9px;
    font-size: var(--fs-11);
    color: var(--text-mut);
    border-bottom: 1px solid var(--border);
  }
  /* miles and the clock are BOTH the stat — the miles are what the log is for, and burying
     them at meta size next to a bold clock said the opposite. The avg is the meta. */
  .rleg .lv {
    font-size: var(--fs-14);
    font-weight: var(--fw-semibold);
    color: var(--text);
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
  }
  .rleg .lv em {
    font-style: normal;
    font-size: 9px;
    font-weight: var(--fw-bold);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-mut);
    margin-left: 3px;
  }
  .rleg .lq {
    font-variant-numeric: tabular-nums;
  }
  .rleg .sep { color: var(--border-strong); }
  .rleg.livelg .lt { color: var(--sig); }

  /* ── the handle ──────────────────────────────────────────────────────────────────────────
     The drawer line's open home (shared rule, up by .band::after). The row shrank 40px → 26px
     and the line sits AT the drawer's bottom edge rather than floating in the middle of a band
     of nothing: an edge is what you grab.
     No rule above it. The line IS the bottom of the panel — boxing it between a hairline and the
     panel's own bottom border drew two full-width lines whose only job was to frame a 30px pill,
     which is three edges to say one thing and made the handle look like a row that had been left
     empty. The pill marks the edge; nothing else needs to. */
  .handle {
    width: 100%;
    height: 26px;
    border: 0;
    padding: 0 0 4px;
    cursor: pointer;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    background: transparent;
    /* tap to close, or swipe up FROM here — the drag is ours, never a scroll of the panel */
    touch-action: none;
  }
  .handle i { display: block; }
  .handle:active i {
    opacity: 0.8;
    width: 40px;
  }
</style>
