<script>
  // The drive-detail map: the route drawn as a continuous slow→fast speed heatmap,
  // start/end/layover markers, and the linked scrub — `hover` is a bindable index
  // into `series` shared with the speed chart, so pointing at the route lights up
  // the matching moment on the chart and vice-versa. Isolates all the imperative
  // Leaflet work that used to live inline in DriveDetail.svelte.
  import L from 'leaflet'
  import 'leaflet/dist/leaflet.css'
  import MapView from './MapView.svelte'
  import { theme, cssVar as cv } from '../lib/theme.js'
  import { hm, spd, speedUnit } from '../lib/format.js'

  // `markers` are the driver's waypoints on this drive (MARKERS.md); `pinned` is a series
  // index the user latched by lifting a finger on the route — the spot a post-drive marker
  // would go. Both are bindable so DriveDetail owns the actions and this file stays a map.
  let { trip, series = [], hover = $bindable(null), pinned = $bindable(null), markers = [], onmarker = null, overlay = null } = $props()

  let map = $state(null)
  const mobile = L.Browser.mobile // touch: scrub the route with one finger on the line

  // ---- continuous slow→fast colour (red → amber → green), per-drive scale ----
  const GRAD = [[226, 59, 59], [245, 179, 1], [30, 185, 85]]
  const _lerp = (a, b, t) => Math.round(a + (b - a) * t)
  function speedColor(v) {
    const ref = Math.max(trip?.max_mph || 0, 25)
    const t = Math.max(0, Math.min(1, (v ?? 0) / ref))
    const [c0, c1, u] = t < 0.5 ? [GRAD[0], GRAD[1], t * 2] : [GRAD[1], GRAD[2], (t - 0.5) * 2]
    return `rgb(${_lerp(c0[0], c1[0], u)},${_lerp(c0[1], c1[1], u)},${_lerp(c0[2], c1[2], u)})`
  }

  // Nearest series point to a map container point (px); maxPx caps how far a hover/scrub
  // can sit from the route before it counts as "off the line".
  function nearestIdx(cp, maxPx = 28) {
    if (!map) return null
    let bi = -1, bd = 1e9
    for (let i = 0; i < series.length; i++) {
      const pt = series[i]
      if (pt.lat == null) continue
      const p = map.latLngToContainerPoint([pt.lat, pt.lon])
      const dd = (p.x - cp.x) ** 2 + (p.y - cp.y) ** 2
      if (dd < bd) { bd = dd; bi = i }
    }
    return bi >= 0 && bd <= maxPx * maxPx ? bi : null
  }

  // Touch: a one-finger drag that STARTS on the route scrubs it (and is kept off the
  // page scroll via touch-action:none on the line). Two fingers fall through to the map
  // so it still pans/zooms; one finger anywhere else scrolls the page (see MapView).
  let scrubTouch = null
  function attachScrub(pathEl) {
    if (!pathEl) return
    pathEl.style.touchAction = 'none'
    const idxFromTouch = (t) => {
      const r = map.getContainer().getBoundingClientRect()
      return nearestIdx(L.point(t.clientX - r.left, t.clientY - r.top), 1e6)
    }
    pathEl.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return
      scrubTouch = e.changedTouches[0].identifier
      hover = idxFromTouch(e.changedTouches[0])
      e.preventDefault()
    }, { passive: false })
    pathEl.addEventListener('touchmove', (e) => {
      if (scrubTouch == null) return
      const t = Array.from(e.touches).find((x) => x.identifier === scrubTouch)
      if (!t) return
      hover = idxFromTouch(t)
      e.preventDefault()
    }, { passive: false })
    // Lifting the finger LATCHES the point instead of discarding it: the spot you let go of
    // is the spot (MARKERS.md §5). A tap is a scrub of zero length, so it pins too. A cancel
    // (the OS stole the gesture) is not a choice, so it doesn't.
    pathEl.addEventListener('touchend', () => {
      if (scrubTouch != null && hover != null) pinned = hover
      scrubTouch = null
      hover = null
    })
    pathEl.addEventListener('touchcancel', () => { scrubTouch = null; hover = null })
  }

  function drawTrip(group, L) {
    const path = trip?.path || []
    if (!path.length) return null
    const pts = series
    if (pts && pts.length > 1) {
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i]
        if (a.lat == null || b.lat == null) continue
        L.polyline([[a.lat, a.lon], [b.lat, b.lon]],
          { color: speedColor(b.mph), weight: 5, opacity: 0.95, lineCap: 'round', lineJoin: 'round' }).addTo(group)
      }
      // Mobile only: a fat invisible hit-line over the route to catch one-finger scrubs
      // without stealing mouse hover on desktop (desktop uses the map's mousemove).
      if (mobile) {
        const hit = L.polyline(path, { opacity: 0, weight: 26, lineCap: 'round', lineJoin: 'round', interactive: true }).addTo(group)
        attachScrub(hit._path)
      }
    } else {
      L.polyline(path, { color: cv('--accent'), weight: 4 }).addTo(group)
    }
    L.circleMarker(path[0], { radius: 7, color: cv('--surface-1'), weight: 2, fillColor: cv('--good'), fillOpacity: 1 }).addTo(group)
    L.circleMarker(path[path.length - 1], { radius: 7, color: cv('--surface-1'), weight: 2, fillColor: cv('--bad'), fillOpacity: 1 }).addTo(group)
    for (const s of trip.layovers || [])
      L.circleMarker([s.lat, s.lon], { radius: 8, color: cv('--surface-1'), weight: 2, fillColor: cv('--warn'), fillOpacity: 1 })
        .addTo(group)
        .bindTooltip(`Stopped ${hm(s.min)}`)
    // The driver's own waypoints, sized between the endpoint dots (7) and the layover
    // dots (8) so all three read as one family. Tapping one opens its editor.
    for (const [i, m] of (markers || []).entries()) {
      if (m.lat == null) continue
      L.circleMarker([m.lat, m.lon], {
        radius: 7.5, color: cv('--surface-1'), weight: 2,
        fillColor: cv('--accent'), fillOpacity: 1, interactive: true,
      })
        .addTo(group)
        .bindTooltip(m.label || `Marker ${String(i + 1).padStart(2, '0')}`)
        .on('click', (e) => { L.DomEvent.stop(e); onmarker?.(m) })
    }
    return L.latLngBounds(path)
  }

  // ---- linked scrubbing: create the hover marker + map-pointer → shared index ----
  let hoverLayer = $state(null) // { dot, tip } Leaflet layers, persist across redraws

  $effect(() => {
    if (!map || !series.length) return
    // Hold the instance: MapView nulls the bound `map` in its own teardown, and on
    // destroy that can land BEFORE this cleanup — reading the state here would throw
    // (`map.off` of null), aborting the rest of the destroy flush and leaving the app's
    // reactivity wedged (the top-bar section title froze on the drive's tab).
    const m = map
    const dot = L.circleMarker([0, 0], {
      radius: 6, color: '#fff', weight: 2, fillColor: cv('--accent'), fillOpacity: 0, opacity: 0, interactive: false,
    }).addTo(m)
    const tip = L.tooltip({ direction: 'top', offset: [0, -10] })
    hoverLayer = { dot, tip }
    const onMove = (ev) => (hover = nearestIdx(m.latLngToContainerPoint(ev.latlng)))
    const onOut = () => (hover = null)
    // Desktop's pin path — the hit-line + scrub exist only under `mobile`, so on desktop a
    // click on the route is what latches. Guarded by the same maxPx threshold, so a click on
    // empty map CLEARS the pin instead of dropping one on the nearest bend a mile away —
    // which is also how a tap off the route clears it on mobile.
    const onClick = (ev) => (pinned = nearestIdx(m.latLngToContainerPoint(ev.latlng)))
    const onKey = (e) => { if (e.key === 'Escape') pinned = null }
    m.on('mousemove', onMove)
    m.on('mouseout', onOut)
    m.on('click', onClick)
    addEventListener('keydown', onKey)
    return () => {
      try { m.off('mousemove', onMove) } catch (e) {}
      try { m.off('mouseout', onOut) } catch (e) {}
      try { m.off('click', onClick) } catch (e) {}
      removeEventListener('keydown', onKey)
      try { m.removeLayer(dot) } catch (e) {}
      try { if (m.hasLayer(tip)) m.removeLayer(tip) } catch (e) {}
      hoverLayer = null
    }
  })

  // ---- the latched point: a persistent dot where the user lifted their finger.
  // Its details + Mark/Split verbs are the caller's `overlay` snippet, rendered in a
  // full-map layer below — part of the map's own chrome, not a floating card that
  // needed docking/flip logic.
  let pinLayer = $state(null)
  $effect(() => {
    if (!map) return
    const m = map
    const dot = L.circleMarker([0, 0], {
      radius: 7, color: '#fff', weight: 2, fillColor: cv('--accent'),
      fillOpacity: 0, opacity: 0, interactive: false,
    }).addTo(m)
    pinLayer = dot
    return () => {
      try { m.removeLayer(dot) } catch (e) {}
      pinLayer = null
    }
  })

  $effect(() => {
    const dot = pinLayer
    if (!dot) return
    const pt = pinned != null ? series[pinned] : null
    if (pt && pt.lat != null) {
      dot.setLatLng([pt.lat, pt.lon]).setStyle({ opacity: 1, fillOpacity: 1 })
    } else {
      dot.setStyle({ opacity: 0, fillOpacity: 0 })
    }
  })

  // Render the shared index onto the map — driven by either the map or the chart hover.
  $effect(() => {
    const hl = hoverLayer
    if (!hl || !map) return
    const pt = hover != null ? series[hover] : null
    if (pt && pt.lat != null) {
      hl.dot.setLatLng([pt.lat, pt.lon]).setStyle({ opacity: 1, fillOpacity: 1 })
      const parts = []
      if (pt.mph != null) parts.push(spd(pt.mph) + ' ' + speedUnit())
      if (pt.rpm != null) parts.push(pt.rpm + ' rpm')
      parts.push(Math.round(pt.t) + ' min in')
      hl.tip.setLatLng([pt.lat, pt.lon]).setContent(parts.join(' · '))
      if (!map.hasLayer(hl.tip)) hl.tip.addTo(map)
    } else {
      hl.dot.setStyle({ opacity: 0, fillOpacity: 0 })
      if (map.hasLayer(hl.tip)) map.removeLayer(hl.tip)
    }
  })
</script>

<div class="mapcell">
  <div class="mapwrap">
    <MapView height="clamp(190px, 40vh, 340px)" data={{ t: trip, th: $theme, s: series, m: markers }}
             fitKey={trip?.start_ts} draw={drawTrip} bind:map />
    <!-- the caller's in-map chrome (the pin strip + corner verbs). The wrapper spans the
         whole map but passes pointer-events through, so the map still pans; the snippet's
         own elements re-enable them. z above the tile/overlay panes, below Leaflet's
         controls (1000). -->
    {#if overlay}<div class="map-overlay">{@render overlay()}</div>{/if}
  </div>
</div>

<style>
  .mapcell {
    display: flex;
    flex-direction: column;
    min-width: 0;
    margin-bottom: var(--sp-3);
  }
  .mapwrap {
    position: relative;
    min-width: 0;
  }
  /* the layer itself never eats a map gesture — the snippet re-enables pointer-events on
     just its interactive pieces (buttons, strip) */
  .map-overlay {
    position: absolute;
    inset: 0;
    z-index: 500;
    pointer-events: none;
  }
</style>
