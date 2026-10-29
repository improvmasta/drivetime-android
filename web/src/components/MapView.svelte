<script>
  import { onMount } from 'svelte'
  import L from 'leaflet'
  import 'leaflet/dist/leaflet.css'
  import { theme, resolvedTheme } from '../lib/theme.js'

  let {
    height = '320px',
    interactive = true,
    fit = true,
    // When set, the map fits its bounds only when `fitKey` CHANGES — so a redraw that merely
    // added an overlay (a new marker) or swapped tiles (theme) leaves the driver's pan/zoom
    // alone. Left undefined, every redraw re-fits (the original behaviour, for callers whose
    // `data` only ever changes when the thing being framed does).
    fitKey = undefined,
    data = null, // change this to trigger a redraw
    draw = null, // (group, L, map) => bounds | latlngs[] | null
    map = $bindable(null),
    onready = null,
  } = $props()

  let el
  let group = null
  let tiles = null
  let lastFitKey // the fitKey we last framed to; undefined until the first fit

  const url = (dark) =>
    dark
      ? 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png'
      : 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png'

  onMount(() => {
    // Mobile: cooperative gestures — two fingers pan/zoom the map, one finger scrolls
    // the page (so a map never traps the scroll). We disable one-finger drag; Leaflet
    // only preventDefaults touch scrolling while its Draggable is active, so with it off
    // the browser scrolls the page, while touchZoom still preventDefaults two-finger
    // gestures to pan/zoom the map. Desktop keeps normal mouse drag.
    const coop = interactive && L.Browser.mobile
    map = L.map(el, {
      zoomControl: interactive,
      dragging: interactive && !coop,
      scrollWheelZoom: interactive,
      doubleClickZoom: interactive,
      boxZoom: interactive,
      keyboard: interactive,
      touchZoom: interactive, // two-finger pan + pinch-zoom on mobile
      attributionControl: interactive,
    })
    tiles = L.tileLayer(url(resolvedTheme() === 'dark'), {
      maxZoom: 19,
      detectRetina: true,
      attribution: '© OpenStreetMap, © CARTO',
    }).addTo(map)
    group = L.layerGroup().addTo(map)
    onready?.(map, L)
    redraw()
    return () => {
      try {
        map.remove()
      } catch (e) {}
      map = null
    }
  })

  function redraw() {
    if (!map || !group || !draw) return
    group.clearLayers()
    const res = draw(group, L, map)
    // Fit on every redraw when no fitKey is given; with one, only when it changes (a new drive),
    // never when a marker was added or the theme flipped under the same drive.
    if (fit && res && (fitKey === undefined || fitKey !== lastFitKey)) {
      const b = Array.isArray(res) ? L.latLngBounds(res) : res
      if (b && b.isValid && b.isValid()) map.fitBounds(b, { padding: [26, 26] })
      lastFitKey = fitKey
    }
    setTimeout(() => map && map.invalidateSize(), 30)
  }

  // redraw when data changes
  $effect(() => {
    data
    redraw()
  })

  // swap tiles on theme change
  $effect(() => {
    const dark = $theme && resolvedTheme() === 'dark'
    if (tiles) tiles.setUrl(url(resolvedTheme() === 'dark'))
  })

  export function invalidate() {
    setTimeout(() => map && map.invalidateSize(), 30)
  }
</script>

<div class="map" bind:this={el} style="height:{height}"></div>

<style>
  .map {
    width: 100%;
    border-radius: var(--r-md);
    overflow: hidden;
    border: 1px solid var(--border);
    z-index: 0;
  }
</style>
