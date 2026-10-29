// The leg graph (INSIGHTS v4): different ways of going between 2 points, phone-complete.
//
// The model (INSIGHTS_V4.md — v1-v3's post-mortem lives there until v4 ships):
//  - **Anchor** — a point drives actually start/end at or that the user marked: saved
//    places (600 m snap ring, labelled), markers (user-authored comparison points —
//    MARKERS.md's promise, kept), layovers (real mid-drive stops), and minted endpoint
//    clusters for drives that end nowhere named.
//  - **Leg** — an ordered anchor pair (A → B) with ≥2 traversals. Directions are separate
//    legs (traffic is asymmetric). Identity is the node-pair hash, so the user's
//    per-traversal exclusions survive rebuilds.
//  - **Traversal** — one drive's slice between its anchors: endpoint→endpoint always, plus
//    pairs through the markers/layovers it crossed (places passed EN ROUTE are labels,
//    never pair anchors — that combinatorial pair-walk was v1's flooded list).
//  - **Way** — traversals clustered by CORRIDOR OVERLAP: two traversals are the same way
//    when each stays within a cell of the other's path for ≥ WAY_OVERLAP of its cells.
//    Wobble-tolerant by construction — v1-v3 content-addressed ways by exact cell-sequence
//    hash and GPS noise minted a phantom "new way" on nearly every drive.
//
// The fork machinery ported from backend/graph.py (`_lcs_match`/`_align_cells`/`_denoise`/
// `_cluster`) survives for PRESENTATION — the leg page's split/rejoin tables run it over
// way medoids — but it no longer decides identity or discovery.
//
// The graph is **derived, deletable, rebuildable** — a cache (`leg_graph` store), never a
// source of record. A new sealed drive inserts incrementally (minting anchors and legs as
// needed, so a new route appears the day it's driven); a full rebuild runs only when a node
// source changed (places/markers), a drive was removed, or explicitly (Settings → Advanced).
// The substrate is `drive_stats` (drivestats.js); raw fixes are never read here.
//
// Every pure part is exercised against REAL history by tools/insights-replay.mjs before it
// ships — that's the INSIGHTS_V4 P0 rule, not optional.

import * as idb from './idb.js'
import { dedupPreferLocal } from './localseg.js'
import { haversineKm, median, pyround, KM_TO_MI } from './segment.js'
import { effectiveLabel, shortAddress } from './labels.js'
import { CELL_M, DS_ALGO_V } from './drivestats.js'

// v4: THE MODEL RIGHTED — legs are anchor pairs again (what the user asked for: "different
// ways of going between 2 points"), ways are corridor-overlap clusters (not hashes), errand
// stops auto-exclude their traversal, and discovery is incremental (v3 froze fork discovery
// at build time, so a new route never appeared).
export const LG_ALGO_V = 4
const GRAPH_KEY = 'graph'
const M_PER_DEG_LAT = 111320

// Thresholds in cell units (graph.py's NOISE_EDGES/SPLIT_MIN_EDGES re-tuned per INSIGHTS §3).
const NOISE_CELLS = 2
const NOISE_SEC = 20
const SPLIT_MIN_CELLS = 4
const SPLIT_MIN_SEC = 300
const CLUSTER_FRAC = 0.5

const PLACE_SNAP_M = 600 // graph.py _snap's SNAP_KM, as a cell ring radius
const END_RING = 2 // ~240 m — endpoint anchors absorb parking-lot wobble
const MARKER_MERGE_KM = 0.5 // markers this close are one anchor (same spot, marked twice)
const MIN_LEG_CELLS = 8 // ~1 km — below this a "leg" is lot wobble, not a route choice
const MAX_TRAV_DUR_S = 3 * 3600
const MAX_MID_ANCHORS = 12 // markers/layovers per drive contributing pairs, bounded
// Two traversals whose corridors cover each other ≥ this are the same physical way. The
// coverage test is ±1 cell (~120 m) — tolerant to wobble by construction, so no
// hash-then-repair (v2's mergeWobbleWays) is needed.
export const WAY_OVERLAP = 0.75
// A single-cell stop this long inside a traversal is an errand (gas, drive-through), not
// route cost — the traversal is auto-excluded from stats (red lights stay: they ARE the
// route's cost). Shown flagged in the leg page's checklist.
export const ERRAND_STOP_S = 180

// ---- small pure helpers --------------------------------------------------------

export function hashStr(s) {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

export const legIdOf = (a, b) => 'g' + hashStr(a + '|' + b)

function cellCenter(cell) {
  const [ix, iy] = cell.split(',').map(Number)
  const lat = ((iy + 0.5) * CELL_M) / M_PER_DEG_LAT
  const lon = ((ix + 0.5) * CELL_M) / (M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180))
  return [lat, lon]
}

function ringCells(cell, r) {
  const [ix, iy] = cell.split(',').map(Number)
  const out = []
  for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) out.push(ix + dx + ',' + (iy + dy))
  return out
}

const KIND_RANK = { place: 0, marker: 1, layover: 2, end: 3 }

// ---- the ported fork machinery (graph.py with cell tokens) ---------------------
// runs: [{c, sec, km, stop, pt: [lat, lon]}] — one entry per cell in the traversal's slice;
// `sec`/`km` measure the step from this cell's entry to the next one's.

const segSeconds = (runs, i0, i1) => { let s = 0; for (let i = i0; i < i1; i++) s += runs[i].sec; return s }
const segKm = (runs, i0, i1) => { let s = 0; for (let i = i0; i < i1; i++) s += runs[i].km; return s }
function segGeom(runs, i0, i1) {
  const pts = []
  for (let i = i0; i < i1; i++) {
    const p = runs[i].pt
    if (!pts.length || pts[pts.length - 1][0] !== p[0] || pts[pts.length - 1][1] !== p[1]) pts.push(p)
  }
  return pts
}

/** LCS alignment of `seq` against `ref` → {refIndex: seqIndex} (both strictly increasing).
 *  A faithful port of graph.py `_lcs_match`. */
export function lcsMatch(ref, seq) {
  const n = ref.length
  const m = seq.length
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]
    const nxt = dp[i + 1]
    for (let j = m - 1; j >= 0; j--) {
      row[j] = ref[i] === seq[j] ? nxt[j + 1] + 1 : nxt[j] >= row[j + 1] ? nxt[j] : row[j + 1]
    }
  }
  const out = {}
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (ref[i] === seq[j]) { out[i] = j; i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  return out
}

function coalesce(cells) {
  const out = []
  for (const c of cells) {
    if (out.length && out[out.length - 1].kind === c.kind) {
      const sp = out[out.length - 1].spans
      for (const [s, [lo, hi]] of Object.entries(c.spans)) {
        const prev = sp[s] || [lo, hi]
        sp[s] = [Math.min(prev[0], lo), Math.max(prev[1], hi)]
      }
    } else {
      out.push({ kind: c.kind, spans: { ...c.spans } })
    }
  }
  return out
}

/** graph.py `_align_cells`: distinct ways (most-driven first) → ordered shared/variant cells. */
export function alignCells(items) {
  const keys = items.map((it) => it.key)
  const seq = Object.fromEntries(items.map((it) => [it.key, it.seq]))
  const ref = items[0].seq
  const matches = {}
  for (const k of keys) {
    matches[k] = seq[k] === ref || seq[k].join(' ') === ref.join(' ')
      ? Object.fromEntries(ref.map((_, i) => [i, i]))
      : lcsMatch(ref, seq[k])
  }
  const anchors = []
  for (let i = 0; i < ref.length; i++) if (keys.every((k) => i in matches[k])) anchors.push(i)
  const apos = Object.fromEntries(keys.map((k) => [k, anchors.map((a) => matches[k][a])]))

  const cells = []
  const add = (kind, spans) => {
    if (Object.values(spans).some(([lo, hi]) => hi > lo)) cells.push({ kind, spans })
  }
  const g = anchors.length
  add('variant', g
    ? Object.fromEntries(keys.map((k) => [k, [0, apos[k][0]]]))
    : Object.fromEntries(keys.map((k) => [k, [0, seq[k].length]])))
  for (let j = 0; j < g; j++) {
    add('shared', Object.fromEntries(keys.map((k) => [k, [apos[k][j], apos[k][j] + 1]])))
    add('variant', Object.fromEntries(keys.map((k) => [k, [apos[k][j] + 1, j + 1 < g ? apos[k][j + 1] : seq[k].length]])))
  }
  return coalesce(cells)
}

function cellMag(cell, runsByKey) {
  let edges = 0
  let secs = 0
  for (const [k, [lo, hi]] of Object.entries(cell.spans)) {
    if (hi - lo > edges) edges = hi - lo
    const s = segSeconds(runsByKey[k], lo, hi)
    if (s > secs) secs = s
  }
  return [edges, secs]
}

/** graph.py `_denoise` (minus the road-name doubling-back pass — cells carry no names). */
export function denoise(items, cells) {
  const runsByKey = Object.fromEntries(items.map((it) => [it.key, it.runs]))
  for (let pass = 0; pass < 8; pass++) {
    let changed = false
    for (const c of cells) {
      if (c.kind === 'variant') {
        const [e, s] = cellMag(c, runsByKey)
        if (e <= NOISE_CELLS && s <= NOISE_SEC) { c.kind = 'shared'; changed = true }
      }
    }
    cells = coalesce(cells)
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]
      if (c.kind === 'shared' && i > 0 && i < cells.length - 1) {
        const [e, s] = cellMag(c, runsByKey)
        if (e < SPLIT_MIN_CELLS && s < SPLIT_MIN_SEC) { c.kind = 'variant'; changed = true }
      }
    }
    cells = coalesce(cells)
    if (!changed) break
  }
  return cells
}

export const decompose = (items) => denoise(items, alignCells(items))

function sharedKm(a, b) {
  const m = lcsMatch(a.seq, b.seq)
  let s = 0
  for (const i of Object.keys(m)) s += a.runs[+i].km
  return s
}

/** graph.py `_cluster`: group ways sharing ≥ CLUSTER_FRAC of the shorter one's distance. */
export function clusterWays(infos) {
  const keys = infos.map((it) => it.key)
  const by = Object.fromEntries(infos.map((it) => [it.key, it]))
  const parent = Object.fromEntries(keys.map((k) => [k, k]))
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] } return x }
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const a = by[keys[i]]
      const b = by[keys[j]]
      const mn = Math.min(a.km, b.km) || 1e-9
      if (sharedKm(a, b) / mn >= CLUSTER_FRAC) parent[find(keys[i])] = find(keys[j])
    }
  }
  const groups = new Map()
  for (const k of keys) {
    const r = find(k)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r).push(k)
  }
  return [...groups.values()].sort((a, b) => keys.indexOf(a[0]) - keys.indexOf(b[0]))
}

// ---- anchors -------------------------------------------------------------------

/**
 * Seed nodes + the cell→node membership map. Trust order on a contested cell:
 * place > marker > layover > end; ties go to the nearer node center.
 */
export function buildNodes({ places = [], placeMeta = [], markers = [], layoverPts = [] }) {
  const metaById = new Map(placeMeta.map((m) => [m.place_id, m]))
  const nodes = {}
  const cellNode = {}

  const claim = (node, radius) => {
    nodes[node.id] = node
    for (const c of ringCells(node.cell, radius)) {
      const cur = cellNode[c]
      if (!cur) { cellNode[c] = node.id; continue }
      const curNode = nodes[cur]
      const [clat, clon] = cellCenter(c)
      const dNew = haversineKm(node.lat, node.lon, clat, clon)
      const dCur = haversineKm(curNode.lat, curNode.lon, clat, clon)
      if (KIND_RANK[node.kind] < KIND_RANK[curNode.kind]
        || (KIND_RANK[node.kind] === KIND_RANK[curNode.kind] && dNew < dCur)) cellNode[c] = node.id
    }
  }

  const placeRing = Math.round(PLACE_SNAP_M / CELL_M)
  for (const p of places) {
    if (p.lat == null || p.lon == null) continue
    const m = metaById.get(p.id)
    claim({
      id: 'p' + p.id, kind: 'place', cell: cellOfPt(p.lat, p.lon), lat: p.lat, lon: p.lon,
      label: effectiveLabel(p.label, m) || shortAddress(m?.address) || null,
    }, placeRing)
  }
  // The same spot marked on several drives is ONE anchor: a marker within
  // MARKER_MERGE_KM of an earlier one lends its cells to that node instead of minting a
  // near-duplicate — real history had two "Mass Turnpike" markers ~300 m apart, and every
  // leg through them listed twice.
  const markerNodes = []
  for (const mk of markers) {
    if (mk.lat == null || mk.lon == null) continue
    const near = markerNodes.find((n) => haversineKm(n.lat, n.lon, mk.lat, mk.lon) <= MARKER_MERGE_KM)
    if (near) {
      for (const c of ringCells(cellOfPt(mk.lat, mk.lon), 1)) {
        if (!cellNode[c]) cellNode[c] = near.id
      }
      if (!near.label && mk.label) near.label = mk.label
      continue
    }
    const node = {
      id: 'm' + mk.id, kind: 'marker', cell: cellOfPt(mk.lat, mk.lon), lat: mk.lat, lon: mk.lon,
      label: mk.label || null,
    }
    markerNodes.push(node)
    claim(node, 1)
  }
  // layovers cluster by cell: many gas stops at one station are one node
  const seen = new Set()
  for (const lp of layoverPts) {
    if (lp.lat == null || lp.lon == null) continue
    const c = cellOfPt(lp.lat, lp.lon)
    if (seen.has(c)) continue
    seen.add(c)
    if (cellNode[c]) continue // already a place/marker — trust order
    claim({ id: 'l' + c, kind: 'layover', cell: c, lat: lp.lat, lon: lp.lon, label: null }, 1)
  }
  return { nodes, cellNode, claim }
}

// duplicate of drivestats.cellOf, local so buildNodes stays pure-importable
function cellOfPt(lat, lon) {
  const iy = Math.floor((lat * M_PER_DEG_LAT) / CELL_M)
  const ix = Math.floor((lon * M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180)) / CELL_M)
  return ix + ',' + iy
}

/** The node claiming `cell`, looking one ring out (~120 m) for a near-miss. */
export function resolveNode(cellNode, cell) {
  if (cellNode[cell]) return cellNode[cell]
  for (const c of ringCells(cell, 1)) if (cellNode[c]) return cellNode[c]
  return null
}

/**
 * Mint 'end' anchors so every drive's first/last cell resolves to SOME node: an endpoint
 * that lands nowhere named becomes its own ~240 m cluster (deterministic: drives processed
 * in start order, and an endpoint within a ring of an existing node joins it instead).
 * Mutates nodes/cellNode via `claim` — used by both the full build and the incremental path.
 */
export function mintEndNodes(claim, cellNode, rows) {
  for (const r of [...rows].sort((a, b) => a.start_ts - b.start_ts)) {
    const cs = r.cells
    if (!cs || cs.length < 2) continue
    for (const e of [cs[0], cs[cs.length - 1]]) {
      const cell = e[0]
      if (resolveNode(cellNode, cell)) continue
      claim({ id: 'e' + cell, kind: 'end', cell, lat: e[2], lon: e[3], label: null }, END_RING)
    }
  }
}

// ---- traversals ----------------------------------------------------------------

/** Consecutive same-node runs of a drive's cell sequence: [{n, kind-ordered i0..i1}]. */
export function anchorRuns(cells, cellNode) {
  const out = []
  for (let i = 0; i < cells.length; i++) {
    const n = resolveNode(cellNode, cells[i][0])
    if (!n) continue
    const last = out[out.length - 1]
    if (last && last.n === n) { last.i1 = i; continue }
    out.push({ n, i0: i, i1: i })
  }
  return out
}

/**
 * One drive's traversals (INSIGHTS v4): its endpoint pair, plus pairs through the
 * markers/layovers it crossed. Each traversal is the tight slice between its anchors —
 * from the LAST cell inside A's ring (leaving A, dwell trimmed) to the FIRST cell inside
 * B's ring (arriving at B). Carries [ia, ib] indices into the drive's own cells so the
 * read side can re-slice geometry/timing without storing it twice, plus `err` when a
 * single-cell stop ≥ ERRAND_STOP_S sits inside (auto-excluded from stats).
 * `nodes` gates which runs may be mid-anchors (marker/layover only — never places).
 */
export function traversalsFor(startTs, cells, cellNode, nodes) {
  if (!cells || cells.length < 2) return []
  const runs = anchorRuns(cells, cellNode)
  if (runs.length < 2) return []
  const first = runs[0]
  const last = runs[runs.length - 1]
  if (first.i0 !== 0 || last.i1 !== cells.length - 1) {
    // endpoints unresolved (data older than the current node set): endpoint minting is a
    // build-time step, so just skip what we can't anchor
    return []
  }
  const mids = runs.slice(1, -1)
    .filter((r) => ['marker', 'layover'].includes(nodes[r.n]?.kind))
    .slice(0, MAX_MID_ANCHORS)
  const seq = [first, ...mids, last]
  const out = []
  const seenPairs = new Set()
  for (let i = 0; i < seq.length; i++) {
    for (let j = i + 1; j < seq.length; j++) {
      const a = seq[i]
      const b = seq[j]
      if (a.n === b.n) continue
      const key = a.n + '|' + b.n
      if (seenPairs.has(key)) continue // first crossing pair is the tight one
      const ia = a.i1 // leaving A
      const ib = b.i0 // arriving at B
      if (ib - ia < MIN_LEG_CELLS) continue
      const dur = cells[ib][1] - cells[ia][1]
      if (dur <= 0 || dur > MAX_TRAV_DUR_S) continue
      seenPairs.add(key)
      let stop = 0
      let err = false
      for (let k = ia; k < ib; k++) {
        stop += cells[k][4]
        if (cells[k][4] >= ERRAND_STOP_S) err = true
      }
      out.push({
        a: a.n, b: b.n, ts: startTs, ta: cells[ia][1], dur, stop: Math.round(stop),
        ia, ib, ...(err ? { err: 1 } : {}),
      })
    }
  }
  return out
}

/** Merge one drive's traversals into the legs map (keyed by leg id). */
export function insertTraversals(legs, travs) {
  for (const t of travs) {
    const id = legIdOf(t.a, t.b)
    let leg = legs[id]
    if (!leg) leg = legs[id] = { id, a: t.a, b: t.b, trav: [] }
    const { a, b, ...lean } = t
    leg.trav.push(lean)
  }
}

// ---- ways: corridor-overlap clustering ------------------------------------------

/** Cell set of a traversal's slice, from its drive's stats row. */
function travCells(t, byTs) {
  const cells = byTs.get(t.ts)?.cells
  if (!cells || !cells[t.ia] || !cells[t.ib]) return null
  const s = new Set()
  for (let k = t.ia; k <= t.ib; k++) s.add(cells[k][0])
  return s
}

/** Fraction of `a`'s cells lying within one cell (~120 m) of `b`'s corridor. */
function coverage(a, bNbhd) {
  if (!a.size) return 0
  let hit = 0
  for (const c of a) if (bNbhd.has(c)) hit++
  return hit / a.size
}

function nbhdOf(cells) {
  const s = new Set()
  for (const c of cells) for (const n of ringCells(c, 1)) s.add(n)
  return s
}

/**
 * Cluster a leg's traversals into EFFECTIVE WAYS by mutual corridor coverage
 * (≥ WAY_OVERLAP both directions ⇒ same physical way; union-find). Returns way items
 * shaped for the fork machinery, most-driven first:
 *   {key, seq, runs, n, travs} — seq/runs from the cluster's MEDOID traversal (the one
 * most similar to its cluster-mates), so the way's geometry is a real driven trace.
 */
export function wayClusters(travs, byTs) {
  const withCells = []
  for (const t of travs) {
    const cells = travCells(t, byTs)
    if (cells) withCells.push({ t, cells, nbhd: nbhdOf(cells) })
  }
  const n = withCells.length
  const sim = Array.from({ length: n }, () => new Array(n).fill(1))
  const parent = withCells.map((_, i) => i)
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] } return x }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const s = Math.min(
        coverage(withCells[i].cells, withCells[j].nbhd),
        coverage(withCells[j].cells, withCells[i].nbhd))
      sim[i][j] = sim[j][i] = s
      if (s >= WAY_OVERLAP) parent[find(i)] = find(j)
    }
  }
  const groups = new Map()
  withCells.forEach((_, i) => {
    const r = find(i)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r).push(i)
  })
  const items = []
  for (const idxs of groups.values()) {
    // medoid: the member most similar to the rest (ties → most cells, then oldest)
    let best = idxs[0]
    let bestScore = -1
    for (const i of idxs) {
      let s = 0
      for (const j of idxs) if (j !== i) s += sim[i][j]
      if (s > bestScore || (s === bestScore && withCells[i].cells.size > withCells[best].cells.size)) {
        best = i
        bestScore = s
      }
    }
    const rep = withCells[best].t
    const cells = byTs.get(rep.ts).cells
    const seq = []
    const runs = []
    for (let k = rep.ia; k <= rep.ib; k++) {
      const cur = cells[k]
      const nxt = cells[k + 1]
      seq.push(cur[0])
      runs.push({
        c: cur[0],
        sec: k < rep.ib && nxt ? Math.max(0, nxt[1] - cur[1]) : 0,
        km: k < rep.ib && nxt ? haversineKm(cur[2], cur[3], nxt[2], nxt[3]) : 0,
        stop: k < rep.ib ? cur[4] : 0,
        pt: [cur[2], cur[3]],
      })
    }
    items.push({
      key: 'w' + hashStr(rep.ts + ':' + rep.ia),
      seq, runs, n: idxs.length,
      travs: idxs.map((i) => withCells[i].t),
    })
  }
  return items.sort((a, b) => b.n - a.n)
}

// ---- build / incremental -------------------------------------------------------

async function nodeSourceSig() {
  const [places, markers] = await Promise.all([
    idb.getAll('places').catch(() => []),
    idb.getAll('markers').catch(() => []),
  ])
  const pk = places.map((p) => p.id).sort().join(',')
  const mk = markers.map((m) => `${m.id}:${m.updated_ts || 0}`).sort().join(',')
  return `${LG_ALGO_V}|${DS_ALGO_V}|` + hashStr(pk) + '|' + hashStr(mk)
}

let _building = null

/** The graph, built or incrementally refreshed. Single-flight; cheap when nothing changed. */
export function getGraph({ force = false } = {}) {
  if (!_building) {
    _building = _getGraph(force)
      .finally(() => { _building = null })
  }
  return _building
}

async function _getGraph(force) {
  const cached = await idb.get('leg_graph', GRAPH_KEY)
  const sig = await nodeSourceSig()
  const dsKeys = (await idb.getAll('drive_stats').catch(() => []))
  const usable = dsKeys.filter((r) => r.cells && r.cells.length)
  const liveTss = usable.map((r) => r.start_ts).sort((a, b) => a - b)

  if (!force && cached && cached.sig === sig) {
    const have = new Set(cached.drives)
    const fresh = usable.filter((r) => !have.has(r.start_ts))
    const removed = cached.drives.filter((ts) => !liveTss.includes(ts))
    if (!fresh.length && !removed.length) return cached
    if (!removed.length) return incremental(cached, fresh)
  }
  return fullBuild(sig, usable)
}

/** Which drives may contribute traversals: visible (not hidden) rows the phone can show. */
async function visibleTss() {
  const drives = dedupPreferLocal(await idb.getAll('detail_trips'))
  return new Set(drives.filter((d) => !d.hidden).map((d) => d.start_ts))
}

/** Layover points from the replica rows (each drive's stops JSON). */
function layoverPtsOf(drives) {
  const out = []
  for (const d of drives) {
    let stops = []
    try { stops = d.stops ? (typeof d.stops === 'object' ? d.stops : JSON.parse(d.stops)) : [] } catch (e) {}
    for (const s of stops) if (s && s.lat != null) out.push({ lat: s.lat, lon: s.lon })
  }
  return out
}

async function fullBuild(sig, dsRows) {
  const [places, placeMeta, markers, drives] = await Promise.all([
    idb.getAll('places').catch(() => []),
    idb.getAll('place_meta').catch(() => []),
    idb.getAll('markers').catch(() => []),
    idb.getAll('detail_trips'),
  ])
  const graph = buildGraphPure({ sig, places, placeMeta, markers, drives, dsRows })
  await idb.put('leg_graph', graph)
  return graph
}

/**
 * The whole graph build as a pure function of its inputs — no idb, no side effects.
 * `fullBuild` (the app) and `tools/insights-replay.mjs` (the real-data harness) both call
 * this, so what the harness prints is exactly what the phone computes.
 */
export function buildGraphPure({ sig = '', places = [], placeMeta = [], markers = [], drives = [], dsRows = [] }) {
  const deduped = dedupPreferLocal(drives)
  const visible = new Set(deduped.filter((d) => !d.hidden).map((d) => d.start_ts))
  const { nodes, cellNode, claim } = buildNodes({
    places, placeMeta, markers, layoverPts: layoverPtsOf(deduped),
  })
  const rows = dsRows.filter((r) => r.cells && r.cells.length && visible.has(r.start_ts))
  mintEndNodes(claim, cellNode, rows)

  const legs = {}
  for (const r of rows) {
    insertTraversals(legs, traversalsFor(r.start_ts, r.cells, cellNode, nodes))
  }
  // single-traversal pairs STAY in the store: an incremental insert may complete them
  // tomorrow (prune them and the first crossing of a new pair is lost until a rebuild) —
  // the read side lists only pairs with ≥2 drives and ≥2 ways
  return {
    k: GRAPH_KEY, sig, built_ts: Math.floor(Date.now() / 1000),
    nodes, cellNode, legs, drives: rows.map((r) => r.start_ts),
  }
}

/**
 * A fresh drive inserts fully (tens of ms): it may mint its own endpoint anchors and new
 * legs, so a route driven a new way TODAY appears today — v3 froze discovery at build time,
 * and the "drive it differently and it appears" promise was false. Pairs the fresh drive
 * traverses a second time simply gain a traversal.
 */
async function incremental(cached, freshRows) {
  const visible = await visibleTss()
  const rows = freshRows.filter((r) => r.cells && r.cells.length && visible.has(r.start_ts))
  insertFreshRows(cached, rows)
  for (const r of freshRows) cached.drives.push(r.start_ts)
  await idb.put('leg_graph', cached)
  return cached
}

/**
 * The incremental insert's pure core: fresh drives mint their endpoint anchors and slot
 * their traversals into the cached graph — existing legs gain traversals (singles were
 * kept for exactly this moment), unseen pairs open new legs. Tested to be equivalent to a
 * full rebuild over the same rows (the freshness property v3 lacked).
 */
export function insertFreshRows(cached, rows) {
  const claim = (node, radius) => {
    cached.nodes[node.id] = node
    for (const c of ringCells(node.cell, radius)) {
      if (!cached.cellNode[c]) cached.cellNode[c] = node.id
    }
  }
  mintEndNodes(claim, cached.cellNode, rows)
  for (const r of rows) {
    insertTraversals(cached.legs, traversalsFor(r.start_ts, r.cells, cached.cellNode, cached.nodes))
  }
}

// ---- reads ---------------------------------------------------------------------

const KIND_FALLBACK = { place: 'Place', marker: 'Marker', layover: 'Stop', end: 'Unnamed spot' }
function legLabel(g, leg, end) {
  const node = g.nodes[end === 'a' ? leg.a : leg.b]
  return node?.label || KIND_FALLBACK[node?.kind] || 'Unnamed spot'
}
const legPt = (g, leg, end) => {
  const node = g.nodes[end === 'a' ? leg.a : leg.b]
  return node ? [node.lat, node.lon] : null
}

/** A leg's kept traversals: the user's exclusions and the errand auto-exclusions out. */
const keptTravs = (leg, excl) => leg.trav.filter((t) => !excl.has(t.ts) && !t.err)

/**
 * The Insights leg list: every leg with ≥2 effective ways, with ranking stats.
 * sort: 'recent' (legs from your latest drives first) | 'driven' | 'value'
 * (decision value = time spread between ways × traversal count — INSIGHTS §8.2).
 */
export async function listLegs({ sort = 'recent' } = {}) {
  const g = await getGraph()
  const dsRows = await idb.getAll('drive_stats').catch(() => [])
  return legListOf(g, dsRows, { sort })
}

/** Pure read-side of listLegs — shared with the replay harness. */
export function legListOf(g, dsRows, { sort = 'recent' } = {}) {
  const byTs = new Map(dsRows.map((r) => [r.start_ts, r]))
  // the per-traversal exclusion overlay: legId → Set of excluded drive start_ts
  const exclByLeg = new Map()
  for (const r of dsRows) {
    for (const legId of r.excl || []) {
      if (!exclByLeg.has(legId)) exclByLeg.set(legId, new Set())
      exclByLeg.get(legId).add(r.start_ts)
    }
  }
  const out = []
  const keptBy = new Map()
  for (const leg of Object.values(g.legs)) {
    const kept = keptTravs(leg, exclByLeg.get(leg.id) || new Set())
    if (kept.length < 2) continue
    if (new Set(kept.map((t) => t.ts)).size < 2) continue
    // "different ways of going between 2 points": the leg lists when the ways genuinely
    // differ in geometry — corridor clusters, not hashes
    const ways = wayClusters(kept, byTs)
    if (ways.length < 2) continue
    keptBy.set(leg.id, kept)
    const meds = ways.map((w) => median(w.travs.map((t) => t.dur)))
    const spread = Math.max(...meds) - Math.min(...meds)
    const repKm = ways[0].runs.length ? segKm(ways[0].runs, 0, ways[0].runs.length) : 0
    out.push({
      id: leg.id,
      aLabel: legLabel(g, leg, 'a'), bLabel: legLabel(g, leg, 'b'),
      n: kept.length, drives: new Set(kept.map((t) => t.ts)).size, ways: ways.length,
      lowN: ways.some((w) => w.travs.length < 3),
      lastTs: Math.max(...kept.map((t) => t.ta)),
      median_s: Math.round(median(kept.map((t) => t.dur))),
      dist_mi: pyround(repKm * KM_TO_MI, 1),
      spread_s: Math.round(spread),
      value: Math.round(spread * kept.length),
    })
  }
  // Subsumption: one route choice must be ONE row. A drive from A past B to C mints the
  // pairs A→B, A→C and B→C; if the choice sits inside A→B, all three list. The tightest
  // pair that still shows the whole comparison (≥ ways, ≥ traversals, every slice inside)
  // hides its umbrellas. Transitive, so chains collapse to their minimal legs.
  const subOf = (x, y) => {
    const xs = new Map(keptBy.get(x.id).map((t) => [t.ts, t]))
    for (const ty of keptBy.get(y.id)) {
      const tx = xs.get(ty.ts)
      if (!tx || tx.ia < ty.ia || tx.ib > ty.ib) return false
    }
    return true
  }
  const drop = new Set()
  for (const x of out) {
    for (const y of out) {
      if (x === y || drop.has(x.id) || drop.has(y.id)) continue
      if (x.ways >= y.ways && x.n >= y.n && subOf(x, y)) {
        // identical twins (same span both ways) keep the smaller id, else the umbrella goes
        if (y.ways >= x.ways && y.n >= x.n && subOf(y, x)) drop.add(x.id < y.id ? y.id : x.id)
        else drop.add(y.id)
      }
    }
  }
  const shown = out.filter((l) => !drop.has(l.id))
  const cmp = {
    recent: (a, b) => b.lastTs - a.lastTs,
    driven: (a, b) => b.n - a.n || b.lastTs - a.lastTs,
    value: (a, b) => b.value - a.value || b.n - a.n,
  }[sort] || ((a, b) => b.lastTs - a.lastTs)
  return shown.sort(cmp)
}

/** Per-traversal timing over a sub-span [lo, hi) of its way's cell sequence. */
function travSample(trav, byTs, lo, hi) {
  const cells = byTs.get(trav.ts)?.cells
  if (!cells) return null
  const i0 = trav.ia + lo
  const i1 = trav.ia + hi
  if (i1 > trav.ib || !cells[i0] || !cells[Math.min(i1, trav.ib)]) return null
  const tEnd = i1 >= trav.ib ? cells[trav.ib][1] : cells[i1][1]
  let stop = 0
  let km = 0
  for (let k = i0; k < i1 && k < trav.ib; k++) {
    stop += cells[k][4]
    km += haversineKm(cells[k][2], cells[k][3], cells[k + 1][2], cells[k + 1][3])
  }
  return { sec: tEnd - cells[i0][1], stop, km }
}

function statsOf(samples) {
  const secs = samples.map((s) => s.sec)
  const stops = samples.map((s) => s.stop)
  const kms = samples.map((s) => s.km)
  const meanS = secs.length ? secs.reduce((a, b) => a + b, 0) / secs.length : null
  const distMi = kms.length ? pyround((kms.reduce((a, b) => a + b, 0) / kms.length) * KM_TO_MI, 2) : 0
  return {
    n: secs.length,
    mean_s: meanS != null ? Math.round(meanS) : null,
    median_s: secs.length ? Math.round(median(secs)) : null,
    stopped_s: stops.length ? Math.round(stops.reduce((a, b) => a + b, 0) / stops.length) : null,
    avg_mph: meanS ? pyround(distMi / (meanS / 3600), 1) : null,
    dist_mi: distMi,
  }
}

/**
 * Full fork analysis of one leg — the leg page's data. The effective ways come from
 * corridor clustering; the ported graph.py machinery then decomposes their medoids into
 * the split/rejoin tables (nested sub-forks preserved). Output shape matches what
 * LegPage renders.
 */
export async function analyzeLeg(legId) {
  const g = await getGraph()
  const leg = Object.values(g.legs).find((l) => l.id === legId)
  if (!leg) return null
  const tss = [...new Set(leg.trav.map((t) => t.ts))]
  const byTs = new Map()
  for (const ts of tss) {
    const row = await idb.get('drive_stats', ts)
    if (row) byTs.set(ts, row)
  }
  const drives = dedupPreferLocal(await idb.getAll('detail_trips'))
  return analyzeLegOf(g, legId, byTs, drives)
}

/** Pure analysis core of analyzeLeg — shared with the replay harness. */
export function analyzeLegOf(g, legId, byTs, drives) {
  const leg = Object.values(g.legs).find((l) => l.id === legId)
  if (!leg) return null
  const tss = [...new Set(leg.trav.map((t) => t.ts))]
  const excl = new Set(tss.filter((ts) => (byTs.get(ts)?.excl || []).includes(legId)))
  const kept = keptTravs(leg, excl)
  const items = wayClusters(kept, byTs)
  if (!items.length) return null

  // colours: rank order of ways (most-driven first), like graph.py's leaf palette walk
  const wayColor = Object.fromEntries(items.map((it, i) => [it.key, i]))
  const travWay = new Map()
  for (const it of items) for (const t of it.travs) travWay.set(t, it.key)

  const choices = []
  const build = (scope, win, path, depth) => {
    const sub = scope.map((it) => ({
      key: it.key,
      seq: it.seq.slice(win[it.key][0], win[it.key][1]),
      runs: it.runs.slice(win[it.key][0], win[it.key][1]),
    }))
    let cells
    try { cells = decompose(sub) } catch (e) { return [] }
    const here = []
    for (let ci = 0; ci < cells.length; ci++) {
      const cell = cells[ci]
      if (cell.kind !== 'variant') continue
      const absspan = Object.fromEntries(scope.map((it) => {
        const [lo, hi] = cell.spans[it.key]
        return [it.key, [win[it.key][0] + lo, win[it.key][0] + hi]]
      }))
      const infos = scope.map((it) => ({
        key: it.key,
        seq: it.seq.slice(absspan[it.key][0], absspan[it.key][1]),
        runs: it.runs.slice(absspan[it.key][0], absspan[it.key][1]),
        km: segKm(it.runs, absspan[it.key][0], absspan[it.key][1]),
      }))
      let clusters = clusterWays(infos)
      if (clusters.length === 1 || depth >= 4) clusters = scope.map((it) => [it.key])
      const variants = []
      for (const cl of clusters) {
        const clItems = scope.filter((it) => cl.includes(it.key))
        const rep = clItems[0]
        const samples = []
        for (const it of clItems) {
          const [lo, hi] = absspan[it.key]
          for (const t of it.travs) {
            const s = travSample(t, byTs, lo, hi)
            if (s) samples.push(s)
          }
        }
        const spanRuns = rep.runs.slice(absspan[rep.key][0], absspan[rep.key][1])
        const st = statsOf(samples)
        const v = {
          leg_id: rep.key,
          leg_ids: cl,
          label: spanRuns.length ? null : 'direct',
          ways: [],
          dist_mi: st.dist_mi,
          geom: segGeom(rep.runs, absspan[rep.key][0], absspan[rep.key][1]),
          mid: spanRuns.length ? spanRuns[Math.floor(spanRuns.length / 2)].pt : null,
          stats: st,
          color: wayColor[rep.key] ?? 0,
          sub: [],
        }
        if (cl.length > 1) {
          v.sub = build(clItems, absspan, `${path}.${ci}`, depth + 1)
        }
        variants.push(v)
      }
      variants.sort((a, b) => (a.stats.mean_s == null) - (b.stats.mean_s == null)
        || (a.stats.mean_s || 0) - (b.stats.mean_s || 0))
      variants.forEach((v, i) => { if (!v.label) v.label = 'Way ' + String.fromCharCode(65 + i) })
      here.push({
        from_label: depth === 0 ? legLabel(g, leg, 'a') : 'split',
        to_label: depth === 0 ? legLabel(g, leg, 'b') : 'rejoin',
        variants,
      })
    }
    return here
  }
  choices.push(...build(items, Object.fromEntries(items.map((it) => [it.key, [0, it.seq.length]])), 'r', 0))

  // whole-way summary rows (the map + fastest ★): full-span stats per way
  const ways = items.map((it) => {
    const samples = it.travs.map((t) => ({
      sec: t.dur, stop: t.stop,
      km: segKm(it.runs, 0, it.runs.length),
    }))
    return {
      way: it.key, n: it.n, color: wayColor[it.key],
      geom: segGeom(it.runs, 0, it.runs.length),
      mid: it.runs.length ? it.runs[Math.floor(it.runs.length / 2)].pt : null,
      stats: statsOf(samples),
    }
  })
  const meds = ways.map((w) => w.stats.median_s).filter((x) => x != null)
  const best = meds.length ? Math.min(...meds) : null
  for (const w of ways) {
    w.fastest = best != null && w.stats.median_s === best
    w.delta_s = best != null && w.stats.median_s != null ? w.stats.median_s - best : null
  }

  // per-traversal checklist (excluded ones stay listed, toggleable; errands flagged auto)
  const byStart = new Map(drives.map((d) => [d.start_ts, d]))
  const travRows = leg.trav
    .map((t) => ({
      ts: t.ts, ta: t.ta, dur: t.dur, stop: t.stop, way: travWay.get(t) ?? null,
      color: wayColor[travWay.get(t)] ?? 0,
      when: byStart.get(t.ts)?.start_local || null,
      drive_id: byStart.get(t.ts)?.id || null,
      quality: byTs.get(t.ts)?.quality || null,
      excluded: excl.has(t.ts) || !!t.err,
      auto: !!t.err,
    }))
    .sort((a, b) => b.ta - a.ta)

  const aNode = g.nodes[leg.a]
  const bNode = g.nodes[leg.b]
  return {
    id: leg.id,
    aLabel: legLabel(g, leg, 'a'), bLabel: legLabel(g, leg, 'b'),
    aNamed: !!aNode?.label, bNamed: !!bNode?.label,
    aPt: legPt(g, leg, 'a'), bPt: legPt(g, leg, 'b'),
    n: kept.length, drives: new Set(kept.map((t) => t.ts)).size,
    ways, choices, travRows,
  }
}

/**
 * The DriveDetail hook: did this drive take a slower way through a leg it traversed?
 * Returns the worst offender {legId, aLabel, bLabel, delta_s} (or the fastest-way
 * confirmation {legId, ..., delta_s: 0}), or null when the drive crossed no comparable leg.
 */
export async function driveInsight(start_ts) {
  const g = await getGraph().catch(() => null)
  if (!g) return null
  const byTs = new Map()
  const rowFor = async (ts) => {
    if (!byTs.has(ts)) byTs.set(ts, await idb.get('drive_stats', ts))
    return byTs.get(ts)
  }
  let worst = null
  for (const leg of Object.values(g.legs)) {
    const mine = leg.trav.filter((t) => t.ts === start_ts && !t.err)
    if (!mine.length) continue
    for (const t of leg.trav) await rowFor(t.ts)
    const excl = new Set(leg.trav.map((t) => t.ts)
      .filter((ts) => (byTs.get(ts)?.excl || []).includes(leg.id)))
    const kept = keptTravs(leg, excl)
    const ways = wayClusters(kept, byTs)
    if (ways.length < 2) continue
    const medByWay = new Map(ways.map((w) => [w.key, median(w.travs.map((x) => x.dur))]))
    const best = Math.min(...medByWay.values())
    const travWay = new Map()
    for (const w of ways) for (const t of w.travs) travWay.set(`${t.ts}:${t.ia}`, w.key)
    for (const t of mine) {
      const wk = travWay.get(`${t.ts}:${t.ia}`)
      const delta = Math.round((wk ? medByWay.get(wk) : best) - best)
      if (!worst || delta > worst.delta_s) {
        worst = {
          legId: leg.id, delta_s: delta,
          aLabel: legLabel(g, leg, 'a'), bLabel: legLabel(g, leg, 'b'),
        }
      }
    }
  }
  return worst
}

/**
 * Best-effort on-device naming of a leg's ways: reverse-geocode each variant's mid-branch
 * point (the geonames.js Nominatim path — cached in geo_cache, rate-limited there, offline
 * degrades to the letter label). Mutates labels in place; returns true when anything changed,
 * so the caller can repaint. Duplicate road names get a distinguishing letter (graph.py
 * `_distinguish`'s job, letter-grade since cells carry no second road).
 */
export async function nameChoices(choices) {
  const { cacheReverse } = await import('./geonames.js')
  let named = false
  const walk = async (chs) => {
    for (const ch of chs) {
      for (const v of ch.variants) {
        if (v.mid && v.label !== 'direct') {
          const g = await cacheReverse(v.mid[0], v.mid[1]).catch(() => null)
          const road = g?.address ? String(g.address).split(',')[0].trim() : null
          if (road) { v.named = 'via ' + road; named = true }
        }
        if (v.sub?.length) await walk(v.sub)
      }
    }
    for (const ch of chs) {
      const seen = new Map()
      for (const v of ch.variants) {
        if (!v.named) continue
        const n = seen.get(v.named) || 0
        seen.set(v.named, n + 1)
        v.label = n === 0 ? v.named : `${v.named} (${String.fromCharCode(65 + n)})`
      }
    }
  }
  await walk(choices)
  return named
}

/** Drop the cache; the next read rebuilds from drive_stats (Settings → Advanced). */
export async function resetGraph() {
  await idb.del('leg_graph', GRAPH_KEY)
}
