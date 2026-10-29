// The same physical drive, under two different start_ts, is ONE drive.
//
// The phone and the server run the same segmenter over different fix streams (the native
// logger fans each fix to an uploader whose queue drops oldest, and to the WebView buffer).
// A single dropped or late fix near a drive's start moves the leading-stop trim onto the next
// sample, so the two producers mint different `start_ts` — and every mechanism we had keyed on
// exact equality. A real drive ("Lake Bray") rendered twice, permanently, once the phone's row
// sealed. These tests pin the interval-overlap rule that collapses the pair, and pin the cases
// it must NOT collapse: a neighbouring drive that merely grazes a tail, and a server-only drive
// the phone never captured.
//
// Run: `node tests/dedup-overlap.test.mjs` (part of `npm test`).
import assert from 'node:assert/strict'
import { dedupPreferLocal, sameDrive, localId } from '../src/lib/localseg.js'

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

const local = (start_ts, end_ts) => ({ id: localId(start_ts), start_ts, end_ts, _local: 1 })
const server = (id, start_ts, end_ts) => ({ id, start_ts, end_ts })
const ids = (rows) => rows.map((r) => r.id).sort()

console.log('dedup-overlap: one physical drive is one row, however its boundary drifted')

// --- the predicate itself -------------------------------------------------------------------

ok(sameDrive({ start_ts: 1000, end_ts: 2000 }, { start_ts: 1000, end_ts: 2000 }),
  'identical intervals are the same drive')
ok(sameDrive({ start_ts: 1000, end_ts: 2000 }, { start_ts: 1004, end_ts: 2000 }),
  'a 4s leading-trim drift is the same drive')
ok(sameDrive({ start_ts: 1000, end_ts: 2000 }, { start_ts: 1400, end_ts: 2000 }),
  '60% overlap is the same drive')
ok(!sameDrive({ start_ts: 1000, end_ts: 2000 }, { start_ts: 1900, end_ts: 3000 }),
  'a 100s graze of a 1000s drive is NOT the same drive')
ok(!sameDrive({ start_ts: 1000, end_ts: 2000 }, { start_ts: 2000, end_ts: 3000 }),
  'drives that merely touch at a boundary are distinct')
// The short-drive guard. Without `dur = max(1, …)` a degenerate zero-length row drives the
// threshold to 0, and then `overlap >= 0` swallows every row it so much as touches.
ok(!sameDrive({ start_ts: 1000, end_ts: 2000 }, { start_ts: 1500, end_ts: 1500 }),
  'a zero-length row does not collapse the drive it touches')
ok(!sameDrive({ start_ts: 1000, end_ts: 2000 }, { start_ts: 2000, end_ts: 2000 }),
  'a zero-length row at the boundary is not a duplicate')

// --- dedupPreferLocal -----------------------------------------------------------------------

{ // exact duplicate: the old pass-1 behavior, unchanged
  const out = dedupPreferLocal([server(1, 1000, 2000), local(1000, 2000)])
  ok(out.length === 1 && out[0]._local, 'exact start_ts: the phone row wins')
}

{ // the Lake Bray case: server row drifted 4s late
  const out = dedupPreferLocal([server(1, 1004, 2000), local(1000, 2000)])
  ok(out.length === 1 && out[0]._local, '±δ drift: the phone row wins and the server row is dropped')
}

{ // one server row merged across two local legs (server missed the gap-split)
  const out = dedupPreferLocal([server(1, 1000, 4000), local(1000, 2000), local(3000, 4000)])
  ok(out.length === 2 && out.every((r) => r._local),
    'a server row spanning two local legs is dropped, both legs survive')
}

{ // two server legs under one merged local row (server split where the phone didn't)
  const out = dedupPreferLocal([server(1, 1000, 2000), server(2, 3000, 4000), local(1000, 4000)])
  ok(out.length === 1 && out[0]._local,
    'two server legs under one local row are both dropped')
}

{ // a genuine neighbour must survive: it grazes the local drive's tail but is its own drive
  const out = dedupPreferLocal([local(1000, 2000), server(1, 1900, 3000)])
  ok(out.length === 2, 'an adjacent server drive that merely grazes a tail is preserved')
  ok(out.some((r) => r.id === 1), 'the neighbouring server drive is the one preserved')
}

{ // history the phone never captured is server-owned
  const out = dedupPreferLocal([local(5000, 6000), server(1, 1000, 2000)])
  assert.deepEqual(ids(out), [1, localId(5000)], 'a server-only drive survives untouched')
}

{ // two server rows never collapse each other, however much they overlap
  const out = dedupPreferLocal([server(1, 1000, 2000), server(2, 1004, 2000)])
  ok(out.length === 2, 'server rows do not dedup each other — only a phone row displaces one')
}

{ // a local row is never dropped by a server row
  const out = dedupPreferLocal([server(1, 1000, 4000), local(1500, 1600)])
  ok(out.some((r) => r._local), 'the phone row always survives')
}

{ // backward compat: rows without end_ts behave exactly as the old exact-start dedup
  const out = dedupPreferLocal([
    { id: 1, start_ts: 1000 }, { id: localId(1000), start_ts: 1000, _local: 1 },
    { id: 2, start_ts: 9000 },
  ])
  assert.deepEqual(ids(out), [2, localId(1000)], 'end_ts-less rows fall back to exact dedup')
}

{ // ordering must not matter
  const rows = [local(1000, 2000), server(1, 1004, 2000)]
  ok(dedupPreferLocal(rows).length === 1 && dedupPreferLocal([...rows].reverse()).length === 1,
    'dedup is order-independent')
}

if (fails.length) {
  for (const f of fails) console.error('  FAIL -', f)
  process.exit(1)
}
console.log("  ok - all cases")
