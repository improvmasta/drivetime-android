// Golden tests for the Insights pipeline's pure core: seal-time cell extraction + perf
// marks (drivestats.js) and the v4 leg graph (leggraph.js) — anchor-pair legs,
// corridor-overlap way clustering, errand exclusion, incremental discovery.
//
// These are synthetic fixtures for the PURE functions. The REAL gate is
// tools/insights-replay.mjs against an actual backup — synthetic-only validation is how
// v1-v3 shipped garbage three times (INSIGHTS_V4.md §1g).
//
// Run: `node tests/insights.test.mjs` (part of `npm test`).
import {
  cellOf, cellSeq, zeroToTarget, maxDecel, perfMarks,
} from '../src/lib/drivestats.js'
import {
  lcsMatch, decompose, clusterWays, buildNodes, mintEndNodes, resolveNode, anchorRuns,
  traversalsFor, insertTraversals, wayClusters, buildGraphPure, legListOf, legIdOf,
  insertFreshRows,
} from '../src/lib/leggraph.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

// ---- geometry helpers: build synthetic tracks on a ~120 m grid --------------------
// One cell is ~120 m; step latitude by ~1.5 cells so consecutive points land in distinct
// cells with no boundary flapping.
const LAT0 = 42.0
const LON0 = -72.6
const LATSTEP = 0.0016 // ~178 m
const LONSTEP = 0.0022 // ~180 m at 42°N

// ---- drivestats: cell sequence --------------------------------------------------
{
  // straight north track, 3 s cadence, one mid-track stop
  const pts = []
  for (let i = 0; i < 10; i++) {
    pts.push({ ts: 1000 + i * 3, lat: LAT0 + i * LATSTEP, lon: LON0, mph: 30 })
  }
  // sit stopped for 30 s at the same spot (same cell), then continue
  for (let j = 1; j <= 10; j++) pts.push({ ts: 1027 + j * 3, lat: LAT0 + 9 * LATSTEP, lon: LON0, mph: 0 })
  const seq = cellSeq(pts)
  ok(seq.length === 10, `cellSeq: 10 distinct cells expected, got ${seq.length}`)
  ok(seq.every((e, i) => i === 0 || e[1] > seq[i - 1][1]), 'cellSeq: enter ts must ascend')
  const last = seq[seq.length - 1]
  ok(last[4] >= 27, `cellSeq: stopped seconds accumulate in the stopped cell (got ${last[4]})`)
  ok(seq[0][4] === 0, 'cellSeq: a rolling cell carries no stopped time')
  ok(cellOf(LAT0, LON0) === seq[0][0], 'cellSeq: first cell is the first point&apos;s cell')

  // A→B→A boundary flap collapses (still matters: cleaner sequences make tighter
  // corridors, even though way identity no longer hashes them)
  const flap = [
    { ts: 0, lat: LAT0, lon: LON0, mph: 30 },
    { ts: 3, lat: LAT0, lon: LON0 + LONSTEP, mph: 30 }, // brief sidestep into the next cell
    { ts: 6, lat: LAT0, lon: LON0, mph: 30 },
    { ts: 9, lat: LAT0 + LATSTEP, lon: LON0, mph: 30 },
  ]
  const fs = cellSeq(flap)
  ok(fs.length === 2 && fs[0][0] === cellOf(LAT0, LON0),
    `cellSeq: a brief A→B→A flap folds back (got ${fs.length} cells)`)
  // …but a real loop away and back (long dwell) is geometry, not wobble
  const loop = [
    { ts: 0, lat: LAT0, lon: LON0, mph: 30 },
    { ts: 3, lat: LAT0, lon: LON0 + LONSTEP, mph: 0 },
    { ts: 120, lat: LAT0, lon: LON0 + LONSTEP, mph: 0 },
    { ts: 123, lat: LAT0, lon: LON0, mph: 30 },
  ]
  ok(cellSeq(loop).length === 3, 'cellSeq: a long dwell away and back is NOT a flap')
}

// ---- drivestats: perf marks -----------------------------------------------------
{
  // 0→60 in exactly 8 s (7.5 mph/s ramp), 1 s cadence → gps-1s method
  const pts = []
  for (let i = 0; i <= 10; i++) pts.push({ ts: 500 + i, lat: LAT0, lon: LON0, mph: Math.min(75, i * 7.5) })
  const z = zeroToTarget(pts, 60)
  ok(z && Math.abs(z.s - 8) < 0.2, `z60: expected ~8 s, got ${z && z.s}`)
  ok(z.method === 'gps-1s', `z60 method: expected gps-1s, got ${z && z.method}`)

  // 3 s cadence → 'gps' tag, interpolated crossing
  const pts3 = []
  for (let i = 0; i <= 10; i++) pts3.push({ ts: 500 + i * 3, lat: LAT0, lon: LON0, mph: Math.min(75, i * 22.5) })
  const z3 = zeroToTarget(pts3, 60)
  ok(z3 && z3.method === 'gps', `z60 @3s method: expected gps, got ${z3 && z3.method}`)

  // hard brake: 45 → 15 mph over 3 s = -10 mph/s
  const brakePts = [
    { ts: 100, lat: LAT0, lon: LON0, mph: 45 },
    { ts: 103, lat: LAT0, lon: LON0, mph: 15 },
    { ts: 106, lat: LAT0, lon: LON0, mph: 0 },
  ]
  const d = maxDecel(brakePts)
  ok(d && Math.abs(d.mphs + 10) < 0.01, `maxDecel: expected -10 mph/s, got ${d && d.mphs}`)

  // a native accel event with a harder rate outranks the GPS delta and carries method 'accel'
  const p = perfMarks(brakePts, [{ ts: 101, kind: 'brake', mphs: -12, mag: 5.2, from: 45, to: 9 }])
  ok(p.brake.method === 'accel' && p.brake.mphs === -12, 'perf: native accel brake outranks GPS delta')
  ok(p.events.length === 1, 'perf: events carried on the row')
}

// ---- leggraph: the kept fork machinery (presentation layer) -----------------------
{
  const A = ['h1', 'h2', 'h3', 'a1', 'a2', 'a3', 'a4', 'a5', 't1', 't2', 't3']
  const B = ['h1', 'h2', 'h3', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 't1', 't2', 't3']
  const runsOf = (seq) => seq.map((c) => ({ c, sec: 30, km: 0.12, stop: 0, pt: [LAT0, LON0] }))
  const m = lcsMatch(A, B)
  ok(Object.keys(m).length === 6, `lcs: 6 shared tokens expected, got ${Object.keys(m).length}`)

  const cells = decompose([
    { key: 'A', seq: A, runs: runsOf(A) },
    { key: 'B', seq: B, runs: runsOf(B) },
  ])
  const variants = cells.filter((c) => c.kind === 'variant')
  ok(variants.length === 1, `decompose: one diverge→reconverge expected, got ${variants.length}`)

  const shared = Array.from({ length: 10 }, (_, i) => 's' + i)
  const wA = { key: 'A', seq: [...shared, 'x1'], km: 1.32 }
  const wB = { key: 'B', seq: [...shared, 'y1'], km: 1.32 }
  const wC = { key: 'C', seq: ['z1', 'z2', 'z3', 'z4', 'z5'], km: 0.6 }
  for (const wI of [wA, wB, wC]) wI.runs = wI.seq.map((c) => ({ c, sec: 30, km: 0.12, stop: 0, pt: [LAT0, LON0] }))
  const clusters = clusterWays([wA, wB, wC])
  ok(clusters.length === 2, `cluster: expected 2 branches, got ${clusters.length}`)
}

// ---- leggraph v4: tracks, anchors, traversals -------------------------------------
// Straight way: due north up LON0, 20 steps. Detour way: same endpoints, bulging 8 cells
// east through the middle (shares only head+tail thirds ⇒ corridor overlap far below the
// same-way bar).
const straightPts = (t0) => {
  const pts = []
  for (let i = 0; i <= 20; i++) pts.push({ ts: t0 + i * 30, lat: LAT0 + i * LATSTEP, lon: LON0, mph: 25 })
  return pts
}
const detourPts = (t0, stopAt = null) => {
  const pts = []
  for (let i = 0; i <= 20; i++) {
    const east = i >= 6 && i <= 14 ? 8 * LONSTEP : 0
    let ts = t0 + i * 30
    pts.push({ ts, lat: LAT0 + i * LATSTEP, lon: LON0 + east, mph: 25 })
    if (stopAt != null && i === stopAt) {
      // sit for four minutes — an errand, not a light (stop time accrues from a 0-mph fix)
      pts.push({ ts: ts + 3, lat: LAT0 + i * LATSTEP, lon: LON0 + east, mph: 0 })
      pts.push({ ts: ts + 243, lat: LAT0 + i * LATSTEP, lon: LON0 + east, mph: 0 })
      t0 += 240
    }
  }
  return pts
}
// wobbled straight: same road, every third point half a cell east — different exact cells,
// same corridor (the case that minted phantom "ways" in v1-v3)
const wobblePts = (t0) => {
  const pts = []
  for (let i = 0; i <= 20; i++) {
    const east = i % 3 === 0 ? 0.7 * LONSTEP : 0
    pts.push({ ts: t0 + i * 30, lat: LAT0 + i * LATSTEP, lon: LON0 + east, mph: 25 })
  }
  return pts
}

const places = [
  { id: 1, lat: LAT0, lon: LON0, label: 'Home' },
  { id: 2, lat: LAT0 + 20 * LATSTEP, lon: LON0, label: 'Work' },
]

{
  const { nodes, cellNode, claim } = buildNodes({ places, placeMeta: [], markers: [], layoverPts: [] })
  ok(nodes.p1 && nodes.p2, 'nodes: both places became nodes')
  ok(cellNode[cellOf(LAT0, LON0)] === 'p1', 'nodes: the place cell maps to its node')

  // markers at (nearly) the same spot merge into ONE anchor
  const { nodes: mn } = buildNodes({
    places: [], placeMeta: [], layoverPts: [],
    markers: [
      { id: 'aa', lat: LAT0 + 5 * LATSTEP, lon: LON0, label: 'Turnpike' },
      { id: 'bb', lat: LAT0 + 5 * LATSTEP + 0.002, lon: LON0, label: 'Turnpike again' },
      { id: 'cc', lat: LAT0 + 15 * LATSTEP, lon: LON0, label: 'Far away' },
    ],
  })
  ok(Object.keys(mn).length === 2,
    `nodes: near-duplicate markers merge into one anchor (got ${Object.keys(mn).length})`)

  // endpoint minting: a drive ending nowhere named gets an 'end' anchor; a second drive
  // ending a cell away joins it instead of minting a sibling
  const r1 = { start_ts: 1, cells: cellSeq(straightPts(1).map((p) => ({ ...p, lat: p.lat + 30 * LATSTEP }))) }
  const r2cells = cellSeq(straightPts(500).map((p) => ({ ...p, lat: p.lat + 30 * LATSTEP, lon: p.lon + 0.9 * LONSTEP })))
  mintEndNodes(claim, cellNode, [r1, { start_ts: 500, cells: r2cells }])
  const endIds = new Set(Object.keys(nodes).filter((k) => k.startsWith('e')))
  ok(endIds.size === 2, `mint: 2 end anchors for the shared start+end (got ${endIds.size})`)
  ok(resolveNode(cellNode, r2cells[0][0]) === resolveNode(cellNode, r1.cells[0][0]),
    'mint: the neighbouring endpoint joins the existing anchor')
}

{
  // three drives Home→Work: straight ×2 (one wobbled), detour ×1
  const { nodes, cellNode } = buildNodes({ places, placeMeta: [], markers: [], layoverPts: [] })
  const rows = [
    { start_ts: 1000, cells: cellSeq(straightPts(1000)) },
    { start_ts: 2000, cells: cellSeq(wobblePts(2000)) },
    { start_ts: 3000, cells: cellSeq(detourPts(3000)) },
  ]
  const byTs = new Map(rows.map((r) => [r.start_ts, r]))
  const legs = {}
  for (const r of rows) insertTraversals(legs, traversalsFor(r.start_ts, r.cells, cellNode, nodes))
  const legId = legIdOf('p1', 'p2')
  const leg = legs[legId]
  ok(leg && leg.trav.length === 3, `trav: Home→Work traversed 3× (got ${leg?.trav.length})`)
  ok(!legs[legIdOf('p2', 'p1')], 'trav: no reverse-direction phantom')

  // corridor clustering: wobble folds, the detour stays its own way
  const ways = wayClusters(leg.trav, byTs)
  ok(ways.length === 2, `ways: 2 effective ways (got ${ways.length}) — wobble must not mint one`)
  const main = ways[0]
  ok(main.n === 2, `ways: the straight way carries 2 traversals (got ${main.n})`)

  // identical drives time identically; the slice is dwell-trimmed at both anchors
  const durs = leg.trav.map((t) => t.dur)
  ok(durs[0] === durs[1], `trav: identical drives time identically (${durs[0]} vs ${durs[1]})`)

  // errand: the detour driven again with a 4-min mid-way stop is auto-excluded
  const errRow = { start_ts: 4000, cells: cellSeq(detourPts(4000, 10)) }
  const travs = traversalsFor(4000, errRow.cells, cellNode, nodes)
  ok(travs.length === 1 && travs[0].err === 1,
    `errand: a 4-min mid-leg stop flags the traversal (got ${JSON.stringify(travs.map((t) => t.err))})`)

  // a round trip (Home→…→Home) is not a leg
  const round = cellSeq([...straightPts(9000), ...straightPts(9700).map((p, i) => ({
    ts: p.ts, lat: LAT0 + (20 - Math.min(i, 20)) * LATSTEP, lon: LON0 + LONSTEP, mph: 25 }))])
  const rl = {}
  insertTraversals(rl, traversalsFor(9000, round, cellNode, nodes))
  ok(!rl[legIdOf('p1', 'p1')], 'trav: a round trip mints no self-leg')
}

// ---- leggraph v4: the built graph + the list --------------------------------------
{
  const drives = [
    { start_ts: 1000, end_ts: 1600, hidden: 0 },
    { start_ts: 2000, end_ts: 2600, hidden: 0 },
    { start_ts: 3000, end_ts: 3600, hidden: 0 },
  ]
  const dsRows = [
    { start_ts: 1000, end_ts: 1600, cells: cellSeq(straightPts(1000)), excl: [] },
    { start_ts: 2000, end_ts: 2600, cells: cellSeq(wobblePts(2000)), excl: [] },
    { start_ts: 3000, end_ts: 3600, cells: cellSeq(detourPts(3000)), excl: [] },
  ]
  const g = buildGraphPure({ sig: 't', places, placeMeta: [], markers: [], drives, dsRows })
  const listed = legListOf(g, dsRows, { sort: 'driven' })
  ok(listed.length === 1, `list: exactly one leg listed (got ${listed.length})`)
  ok(listed[0] && listed[0].aLabel === 'Home' && listed[0].bLabel === 'Work',
    `list: the pair is Home → Work (got ${listed[0]?.aLabel} → ${listed[0]?.bLabel})`)
  ok(listed[0] && listed[0].ways === 2, `list: 2 ways (got ${listed[0]?.ways})`)
  ok(listed[0] && listed[0].lowN === true, 'list: a way driven once is marked low-n')

  // same route driven twice with no alternate: NOT listed
  const g2 = buildGraphPure({
    sig: 't', places, placeMeta: [], markers: [],
    drives: drives.slice(0, 2), dsRows: dsRows.slice(0, 2),
  })
  ok(legListOf(g2, dsRows.slice(0, 2)).length === 0, 'list: one way driven twice is not a comparison')

  // subsumption: a marker mid-way up the straight route makes sub-pairs; the choice spans
  // the whole leg, so the umbrella Home→Work is the one that shows the 2-way comparison,
  // and the marker sub-pairs (1 way each) never list — but a marker pair capturing the
  // SAME comparison at the same tightness would hide the umbrella (exercised on real data)
  const markers = [{ id: 9, lat: LAT0 + 3 * LATSTEP, lon: LON0, label: 'M' }]
  const g3 = buildGraphPure({ sig: 't', places, placeMeta: [], markers, drives, dsRows })
  const l3 = legListOf(g3, dsRows, { sort: 'driven' })
  ok(l3.length === 1 && l3[0].aLabel === 'Home' && l3[0].bLabel === 'Work',
    `subsume: one row, the recognizable pair (got ${l3.map((l) => l.aLabel + '→' + l.bLabel).join(', ')})`)

  // FRESHNESS (v3's fatal flaw): the detour driven for the first time AFTER the build
  // must appear via the incremental path, and the result must equal a full rebuild
  const gInc = buildGraphPure({
    sig: 't', places, placeMeta: [], markers: [],
    drives: drives.slice(0, 2), dsRows: dsRows.slice(0, 2),
  })
  ok(legListOf(gInc, dsRows.slice(0, 2)).length === 0, 'fresh: nothing to compare before the new way')
  insertFreshRows(gInc, [dsRows[2]])
  const incList = legListOf(gInc, dsRows, { sort: 'driven' })
  const fullList = legListOf(g, dsRows, { sort: 'driven' })
  ok(JSON.stringify(incList) === JSON.stringify(fullList),
    'fresh: incremental insert ≡ full rebuild — the new way appears the day it is driven')

  // hidden drives contribute nothing
  const g4 = buildGraphPure({
    sig: 't', places, placeMeta: [], markers: [],
    drives: drives.map((d) => ({ ...d, hidden: 1 })), dsRows,
  })
  ok(Object.keys(g4.legs).length === 0, 'build: hidden drives are out')
}

if (fails.length) {
  console.error(`❌ insights FAILED (${fails.length}):\n  ` + fails.join('\n  '))
  process.exit(1)
}
console.log('✅ insights: cellSeq + perf marks + v4 leg graph (anchors, corridor ways, errands, list) OK')
