// Chart.js config builders for the drive-detail charts — pure functions of the
// speed/engine `series` (extracted from DriveDetail.svelte, which was carrying
// ~110 lines of chart options inline). Each returns the (palette) => config shape
// the shared <Chart> component consumes.

export const OP_TEMP = 85 // coolant °C that counts as "warmed up" (mirrors detail.OP_TEMP_C)

const timeAxis = (pal, dur) => ({
  type: 'linear', min: 0, max: Math.ceil(dur),
  ticks: { color: pal.text, callback: (v) => Math.round(v) + 'm' }, grid: { color: pal.grid },
})

// ---- speed (+rpm, +elevation silhouette) — linear time axis → no duplicate ticks ----
export function speedChartConfig(series) {
  const s = series
  const dur = s.length ? s[s.length - 1].t : 0
  const step = dur > 30 ? 5 : dur > 12 ? 2 : 1
  const hasRpm = s.some((p) => p.rpm != null)
  const alts = s.map((p) => p.alt).filter((v) => v != null)
  const hasAlt = alts.length > 1
  const aMin = hasAlt ? Math.min(...alts) : 0
  const aMax = hasAlt ? Math.max(...alts) : 1
  // Fixed vertical scale so the silhouette reflects REAL climb, not a per-trip stretch:
  // ELEV_FULL_SCALE ft of gain fills the chart, so gentle grades read as gentle (10 ft
  // ≈ flat). Only a genuinely big climb (mountains) expands the scale, so it never clips.
  const ELEV_FULL_SCALE = 1000
  const aFloor = Math.floor(aMin / 25) * 25
  const aSpan = Math.max(ELEV_FULL_SCALE, (aMax - aFloor) * 1.1)
  return (pal) => ({
    type: 'line',
    data: {
      datasets: [
        {
          label: 'mph',
          data: s.map((p) => ({ x: p.t, y: p.mph })),
          borderColor: pal.accent,
          backgroundColor: 'transparent',
          fill: true,
          pointRadius: 0,
          borderWidth: 2,
          tension: 0.25,
          yAxisID: 'y',
          order: 1,
        },
        ...(hasRpm
          ? [{ label: 'rpm', data: s.map((p) => ({ x: p.t, y: p.rpm })), borderColor: pal.warn, pointRadius: 0, borderWidth: 1.5, tension: 0.25, yAxisID: 'y1', order: 2 }]
          : []),
        ...(hasAlt
          ? [{ label: 'elevation', data: s.map((p) => ({ x: p.t, y: p.alt })), borderColor: 'rgba(122,142,138,0.55)', backgroundColor: 'rgba(122,142,138,0.18)', fill: 'start', pointRadius: 0, borderWidth: 1, tension: 0.3, yAxisID: 'yAlt', order: 10 }]
          : []),
      ],
    },
    options: {
      animation: false,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: hasRpm || hasAlt, labels: { color: pal.text } },
        tooltip: { callbacks: {
          title: (it) => `${Math.round(it[0].parsed.x)} min in`,
          label: (it) => (it.dataset.label === 'elevation' ? `elevation: ${Math.round(it.parsed.y)} ft` : undefined),
        } },
      },
      scales: {
        x: { ...timeAxis(pal, dur), ticks: { color: pal.text, stepSize: step, callback: (v) => Math.round(v) + 'm' } },
        y: { beginAtZero: true, ticks: { color: pal.text }, grid: { color: pal.grid }, title: { display: true, text: 'mph', color: pal.text } },
        y1: { display: hasRpm, position: 'right', ticks: { color: pal.warn }, grid: { display: false } },
        yAlt: { display: false, min: aFloor, max: aFloor + aSpan },
      },
    },
  })
}

// ---- coolant warm-up ----
export function coolantChartConfig(series) {
  const s = series.filter((p) => p.coolant != null)
  const dur = series.length ? series[series.length - 1].t : 0
  return (pal) => ({
    type: 'line',
    data: { datasets: [
      { label: 'coolant °C', data: s.map((p) => ({ x: p.t, y: p.coolant })), borderColor: pal.warn, backgroundColor: 'transparent', pointRadius: 0, borderWidth: 2, tension: 0.25 },
      { label: `operating (${OP_TEMP}°C)`, data: [{ x: 0, y: OP_TEMP }, { x: dur, y: OP_TEMP }], borderColor: pal.text, borderDash: [5, 4], borderWidth: 1, pointRadius: 0, fill: false },
    ] },
    options: {
      animation: false, maintainAspectRatio: false,
      plugins: { legend: { display: true, labels: { color: pal.text, boxHeight: 1 } }, tooltip: { callbacks: { title: (it) => `${Math.round(it[0].parsed.x)} min in` } } },
      scales: { x: timeAxis(pal, dur), y: { ticks: { color: pal.text }, grid: { color: pal.grid }, title: { display: true, text: '°C', color: pal.text }, suggestedMin: 60, suggestedMax: 90 } },
    },
  })
}

// ---- engine load + fuel rate ----
export function engineChartConfig(series) {
  const s = series
  const dur = s.length ? s[s.length - 1].t : 0
  const hasLoad = s.some((p) => p.load != null)
  const hasFuel = s.some((p) => p.fuel_lph != null)
  return (pal) => ({
    type: 'line',
    data: { datasets: [
      ...(hasLoad ? [{ label: 'load %', data: s.map((p) => ({ x: p.t, y: p.load })), borderColor: pal.accent, backgroundColor: 'transparent', pointRadius: 0, borderWidth: 1.5, tension: 0.25, yAxisID: 'y' }] : []),
      ...(hasFuel ? [{ label: 'fuel L/h', data: s.map((p) => ({ x: p.t, y: p.fuel_lph })), borderColor: pal.good, backgroundColor: 'transparent', pointRadius: 0, borderWidth: 1.5, tension: 0.25, yAxisID: 'y1' }] : []),
    ] },
    options: {
      animation: false, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: true, labels: { color: pal.text } }, tooltip: { callbacks: { title: (it) => `${Math.round(it[0].parsed.x)} min in` } } },
      scales: {
        x: timeAxis(pal, dur),
        y: { beginAtZero: true, ticks: { color: pal.text }, grid: { color: pal.grid }, title: { display: hasLoad, text: 'load %', color: pal.text } },
        y1: { display: hasFuel, position: 'right', beginAtZero: true, ticks: { color: pal.good }, grid: { display: false }, title: { display: true, text: 'L/h', color: pal.good } },
      },
    },
  })
}
