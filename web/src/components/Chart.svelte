<script>
  import { Chart, registerables } from 'chart.js'
  import { theme } from '../lib/theme.js'
  Chart.register(...registerables)

  // config: (palette) => Chart.js config. Rebuilt on data (new config fn) or theme change.
  // onhover(index|null): fires as the pointer scrubs the plot — index into the dataset.
  // activeIndex: drive the tooltip/active point from outside (e.g. a linked map hover).
  // onpin(index): lifting the pointer LATCHES the point it was on — the same
  // lift-is-the-choice rule as TripMap's route scrub, so a drag on this chart can end in a
  // pinned point too. A pointercancel (the page scroll stole the gesture) is not a choice.
  let { config, height = 120, onhover = null, activeIndex = null, onpin = null } = $props()
  let canvas
  let chart = $state(null)
  let lastIdx = null // where the live scrub last was — what a lift latches

  const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()

  $effect(() => {
    $theme // dep: re-theme on toggle
    config // dep: rebuild on new data
    if (!canvas) return
    const palette = {
      text: cssVar('--text-mut'),
      grid: cssVar('--border'),
      accent: cssVar('--accent'),
      warn: cssVar('--band-highway'),
      good: cssVar('--good'),
      surface: cssVar('--surface-1'),
    }
    const cfg = config(palette)
    if (onhover || onpin) {
      cfg.options = cfg.options || {}
      const prev = cfg.options.onHover
      cfg.options.onHover = (e, els, ch) => {
        prev?.(e, els, ch)
        lastIdx = els && els.length ? els[0].index : null
        onhover?.(lastIdx)
      }
    }
    const ch = new Chart(canvas, cfg)
    chart = ch
    return () => {
      chart = null
      ch.destroy()
    }
  })

  // The latch itself: pointerup covers both a finger lifting off a scrub and a mouse click
  // release. lastIdx is already null if the pointer left the plot first (mouseout → onHover
  // with no elements), so a release off the data can't pin anything.
  $effect(() => {
    if (!canvas || !onpin) return
    const el = canvas
    const up = () => { if (lastIdx != null) onpin(lastIdx) }
    el.addEventListener('pointerup', up)
    return () => el.removeEventListener('pointerup', up)
  })

  // Mirror an external scrub position onto the chart: highlight the point + show its
  // tooltip at the given index (null clears it). Lets a linked map hover light up the
  // matching moment here.
  $effect(() => {
    const i = activeIndex
    const ch = chart
    if (!ch) return
    if (i == null) {
      ch.setActiveElements([])
      ch.tooltip?.setActiveElements([], { x: 0, y: 0 })
    } else {
      ch.setActiveElements(ch.data.datasets.map((_, d) => ({ datasetIndex: d, index: i })))
      const pt = ch.getDatasetMeta(0)?.data?.[i]
      if (pt) ch.tooltip?.setActiveElements([{ datasetIndex: 0, index: i }], { x: pt.x, y: pt.y })
    }
    ch.update()
  })
</script>

<div class="chart" style="height:{height}px">
  <canvas bind:this={canvas}></canvas>
</div>

<style>
  .chart {
    position: relative;
    width: 100%;
  }
</style>
