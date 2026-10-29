<script>
  // The drive-detail Engine tab: OBD vitals, curated health verdicts, the two
  // engine-over-time charts, and the raw all-PIDs snapshot. The tab is conditional now
  // (DriveDetail only shows it when there's engine data), so there's no empty-state here.
  import StatTile from './StatTile.svelte'
  import Chart from './Chart.svelte'
  import { coolantChartConfig, engineChartConfig } from '../lib/tripCharts.js'
  import { dist0, distUnit } from '../lib/format.js'

  let { trip, series = [] } = $props()

  let eng = $derived(trip?.engine || null)
  let hasEngineSeries = $derived(
    series.some((p) => p.coolant != null || p.load != null || p.fuel_lph != null))
  let coolantConfig = $derived(coolantChartConfig(series))
  let engineConfig = $derived(engineChartConfig(series))

  // ---- OBD vitals (empty until the OBD reader / app feeds engine data) ----
  let obdTiles = $derived.by(() => {
    if (!trip) return []
    const t = []
    if (trip.mpg) t.push({ l: 'MPG', v: trip.mpg })
    if (trip.avg_rpm) t.push({ l: 'RPM avg/max', v: `${trip.avg_rpm.toLocaleString()}/${(trip.max_rpm || 0).toLocaleString()}` })
    if (trip.max_coolant_c != null) t.push({ l: 'Coolant peak', v: trip.max_coolant_c + '°C' })
    return t
  })

  // ---- every PID we pulled (the "show everything" bag). Label map mirrors the app's
  //      Elm327Client.PID_TABLE; keep in sync. Raw now — we curate down later. ----
  const PID_META = {
    '04': ['Engine load', '%'], '05': ['Coolant', '°C'],
    '06': ['Short fuel trim B1', '%'], '07': ['Long fuel trim B1', '%'],
    '0B': ['Intake MAP', 'kPa'], '0C': ['RPM', ''], '0D': ['Speed', 'km/h'],
    '0E': ['Timing advance', '°'], '0F': ['Intake air temp', '°C'], '10': ['MAF', 'g/s'],
    '11': ['Throttle', '%'], '1F': ['Run time', 's'], '21': ['Dist w/ MIL on', 'km'],
    '2F': ['Fuel level', '%'], '30': ['Warm-ups since clr', ''], '31': ['Dist since clr', 'km'],
    '33': ['Barometric', 'kPa'], '42': ['Module voltage', 'V'], '43': ['Absolute load', '%'],
    '44': ['Equiv ratio λ', ''], '45': ['Rel throttle', '%'], '46': ['Ambient temp', '°C'],
    '47': ['Abs throttle B', '%'], '49': ['Accel pedal D', '%'], '4A': ['Accel pedal E', '%'],
    '4C': ['Cmd throttle', '%'], '4D': ['Time w/ MIL on', 'min'], '4E': ['Time since clr', 'min'],
    '59': ['Fuel rail P', 'kPa'], '5C': ['Oil temp', '°C'], '5E': ['Fuel rate', 'L/h'],
    RV: ['Battery', 'V'],
  }
  let pidRows = $derived.by(() => {
    const p = trip?.pids
    if (!p) return []
    return Object.entries(p).map(([k, v]) => {
      const m = PID_META[k] || [k, '']
      return { l: m[0], v: Number.isInteger(v) ? v : Math.round(v * 10) / 10, u: m[1] }
    })
  })
</script>

{#if obdTiles.length}
  <div class="tiles">
    {#each obdTiles as t}<StatTile label={t.l} value={t.v} sub={t.sub} />{/each}
  </div>
{/if}
{#if eng}
  <div class="kvgrid health">
    {#if eng.fuel_trim}
      <span class="k">Fuel trim</span><span class="v num">{eng.fuel_trim.combined > 0 ? '+' : ''}{eng.fuel_trim.combined}% <span class={eng.fuel_trim.ok ? 'ok' : 'warn'}>{eng.fuel_trim.ok ? '✓' : '⚠'}</span> <small>· {eng.fuel_trim.stft > 0 ? '+' : ''}{eng.fuel_trim.stft} short · {eng.fuel_trim.ltft > 0 ? '+' : ''}{eng.fuel_trim.ltft} long</small></span>
    {/if}
    {#if eng.warmup}
      <span class="k">Warm-up</span><span class="v num">{#if eng.warmup.reached_op}warmed in {eng.warmup.warm_min}m{:else}never reached temp <small>· short trip</small>{/if}</span>
    {/if}
    {#if eng.electrical}
      <span class="k">Electrical</span><span class="v num">{eng.electrical.min}V min <small>· {eng.electrical.avg}V avg</small> <span class={eng.electrical.min >= 12.2 ? 'ok' : 'warn'}>{eng.electrical.min >= 12.2 ? '✓' : '⚠'}</span></span>
    {/if}
    {#if eng.load}
      <span class="k">Engine load</span><span class="v num">{eng.load.avg}% avg <small>· {eng.load.max}% max</small></span>
    {/if}
    {#if eng.fuel}
      <span class="k">Fuel level</span><span class="v num">≈{eng.fuel.end_pct}% tank{#if eng.fuel.used_pct >= 6}<small> · {eng.fuel.used_pct}% used</small>{/if}</span>
    {/if}
  </div>
  {#if eng.diagnostics}
    <p class="diag mut">{eng.diagnostics.mil ? '⚠ MIL on' : '✓ No codes · MIL off'}{#if eng.diagnostics.dist_since_clr_km != null} · {dist0(eng.diagnostics.dist_since_clr_km).toLocaleString()} {distUnit()} / {eng.diagnostics.warmups_since_clr} warm-ups since cleared{/if}</p>
  {/if}
{/if}
{#if series.length && hasEngineSeries}
  {#if series.some((p) => p.coolant != null)}
    <div class="eyebrow chl">Coolant warm-up</div>
    <Chart config={coolantConfig} height={140} />
  {/if}
  {#if series.some((p) => p.load != null || p.fuel_lph != null)}
    <div class="eyebrow chl">Load &amp; fuel rate</div>
    <Chart config={engineConfig} height={160} />
  {/if}
{/if}
{#if pidRows.length}
  <details class="allpids">
    <summary class="eyebrow">All {pidRows.length} PIDs · end-of-drive snapshot</summary>
    <div class="kvgrid pids">
      {#each pidRows as p}
        <span class="k">{p.l}</span><span class="v num">{p.v}{#if p.u}<small> {p.u}</small>{/if}</span>
      {/each}
    </div>
  </details>
{/if}

<style>
  .health {
    margin-top: var(--sp-2);
  }
  .health .v small,
  .pids .v small {
    color: var(--text-mut);
  }
  .ok {
    color: var(--good);
  }
  .warn {
    color: var(--bad);
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: var(--sp-3);
    margin-bottom: var(--sp-3);
  }
  .diag {
    margin: var(--sp-3) 0 0;
    font-size: var(--fs-12);
    color: var(--text-mut);
  }
  .chl {
    margin: var(--sp-4) 0 var(--sp-2);
  }
  .allpids {
    margin-top: var(--sp-4);
    border-top: 1px solid var(--border);
    padding-top: var(--sp-3);
  }
  .allpids summary {
    cursor: pointer;
    color: var(--text-mut);
  }
  .pids {
    margin-top: var(--sp-3);
  }
</style>
