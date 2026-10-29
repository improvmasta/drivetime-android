#!/usr/bin/env node
// INSIGHTS replay harness (INSIGHTS_V4 P0): run the on-device leg-graph build against a
// REAL backup zip, so algorithm changes are judged on real driving history before they
// ever reach the phone — never again three blind ships in a row.
//
//   node tools/insights-replay.mjs <backup.zip | app.json[.gz]>          # leg report
//   node tools/insights-replay.mjs <backup> --leg <legId>               # one leg, full JSON
//   node tools/insights-replay.mjs <backup> --json                     # raw graph JSON
//
// Reads the same stores the phone reads (drive_stats, places, place_meta, markers,
// detail_trips) and calls the SAME pure code the app runs: buildGraphPure → legListOf /
// analyzeLegOf / wayClusters. The backup zip stays out of git (personal location history).

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import {
  buildGraphPure, legListOf, analyzeLegOf, wayClusters,
} from '../src/lib/leggraph.js'
import { median } from '../src/lib/segment.js'
import { dedupPreferLocal } from '../src/lib/localseg.js'

const args = process.argv.slice(2)
const path = args.find((a) => !a.startsWith('--'))
if (!path) {
  console.error('usage: node tools/insights-replay.mjs <backup.zip|app.json[.gz]> [--leg <id>] [--json]')
  process.exit(2)
}
const legArg = args.includes('--leg') ? args[args.indexOf('--leg') + 1] : null
const asJson = args.includes('--json')

function loadAppJson(p) {
  if (p.endsWith('.zip')) {
    const raw = execSync(`unzip -p ${JSON.stringify(p)} app.json.gz`, { maxBuffer: 1 << 28 })
    return JSON.parse(gunzipSync(raw).toString('utf8'))
  }
  const buf = readFileSync(p)
  return JSON.parse(p.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8'))
}

const app = loadAppJson(path)
const st = app.stores || {}
const dsRows = st.drive_stats || []
const drives = st.detail_trips || []
const input = {
  sig: 'replay',
  places: st.places || [],
  placeMeta: st.place_meta || [],
  markers: st.markers || [],
  drives,
  dsRows,
}

const g = buildGraphPure(input)

if (asJson) {
  console.log(JSON.stringify(g, null, 1))
  process.exit(0)
}
if (legArg) {
  const byTs = new Map(dsRows.map((r) => [r.start_ts, r]))
  const res = analyzeLegOf(g, legArg, byTs, dedupPreferLocal(drives))
  console.log(JSON.stringify(res, null, 1))
  process.exit(0)
}

// ---- the report ------------------------------------------------------------------

const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`
const byTs = new Map(dsRows.map((r) => [r.start_ts, r]))
const label = (nid) => g.nodes[nid]?.label || `(${g.nodes[nid]?.kind || '?'} ${nid})`

console.log(`backup: ${path}`)
console.log(`drives: ${drives.length} detail_trips (${drives.filter((d) => d.hidden).length} hidden), ` +
  `${dsRows.length} drive_stats rows, ${input.places.length} places, ${input.markers.length} markers`)
const kindCount = {}
for (const n of Object.values(g.nodes)) kindCount[n.kind] = (kindCount[n.kind] || 0) + 1
const multi = Object.values(g.legs).filter((l) => l.trav.length >= 2)
console.log(`graph:  ${Object.keys(g.legs).length} legs (${multi.length} with ≥2 traversals) ` +
  `from ${g.drives.length} drives; ` +
  `nodes: ${Object.entries(kindCount).map(([k, n]) => `${n} ${k}`).join(', ')}`)

// what the phone's Insights list would actually show
const listed = legListOf(g, dsRows, { sort: 'driven' })
const listedIds = new Set(listed.map((l) => l.id))

const flagsOf = (leg) => {
  const flags = []
  const kept = leg.trav.filter((t) => !t.err)
  const durs = kept.map((t) => t.dur)
  const med = durs.length ? median(durs) : 0
  if (durs.some((d) => d > 2 * med)) flags.push('DUR-OUTLIER')
  const errs = leg.trav.filter((t) => t.err).length
  if (errs) flags.push(`ERRAND-EXCLUDED×${errs}`)
  if (!g.nodes[leg.a]?.label || !g.nodes[leg.b]?.label) flags.push('UNLABELED-END')
  return flags
}

console.log('\n== every leg with ≥2 traversals (singles stay stored, not shown) ==')
for (const leg of multi) {
  const kept = leg.trav.filter((t) => !t.err)
  const ways = wayClusters(kept, byTs)
  const flags = flagsOf(leg)
  const durs = kept.map((t) => t.dur).sort((a, b) => a - b)
  const stops = leg.trav.map((t) => t.stop)
  const spans = leg.trav.map((t) => t.ib - t.ia)
  console.log(`\n${leg.id}  ${label(leg.a)} → ${label(leg.b)}` +
    `${listedIds.has(leg.id) ? '   [SHOWN IN LIST]' : '   [hidden: <2 ways or <2 drives]'}`)
  console.log(`  ~${(median(spans) * 0.12).toFixed(1)} km | trav ${leg.trav.length} ` +
    `(${leg.trav.length - kept.length} errand-excl) | drives ${new Set(leg.trav.map((t) => t.ts)).size} | ` +
    `effective ways ${ways.length} [${ways.map((w) => w.n).join('+')}]`)
  console.log(`  durations: ${durs.map(mmss).join(', ')}`)
  if (Math.max(...stops, 0) > 0) console.log(`  stopped:   ${stops.map(mmss).join(', ')}`)
  if (flags.length) console.log(`  ⚑ ${flags.join(' | ')}`)
}

console.log('\n== what the Insights list shows (sort: most driven) ==')
if (!listed.length) console.log('  (empty)')
for (const l of listed) {
  console.log(`  ${l.aLabel} → ${l.bLabel}: ${l.ways} ways, ${l.n} trav, ` +
    `median ${mmss(l.median_s)}, spread ${mmss(l.spread_s)}, ${l.dist_mi} mi, value ${l.value}` +
    `${l.lowN ? '  (low-n way)' : ''}`)
}

const allFlags = multi.map((l) => flagsOf(l))
const counts = {}
for (const fs of allFlags) for (const f of fs) counts[f.split('×')[0]] = (counts[f.split('×')[0]] || 0) + 1
console.log('\n== summary ==')
console.log(`  legs: ${Object.keys(g.legs).length} (${multi.length} multi-traversal), ` +
  `listed: ${listed.length}, flagged: ${allFlags.filter((f) => f.length).length}`)
for (const [f, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log(`  ${f}: ${n}`)
