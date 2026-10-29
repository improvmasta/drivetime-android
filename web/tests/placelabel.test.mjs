// The offline mirror of places.label_coordinate (sync.js applyOptimistic 'labelPlace'): naming
// a stop must not clobber a DIFFERENT place you already named. Two plaza neighbours (Big Y,
// Walgreens) sit inside the label radius; the guard reuses a place only when it's close AND not
// already user-named something else, else it mints a new one. Mirrors backend test_places.
//
// Run: `node tests/placelabel.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'
import assert from 'node:assert/strict'
import * as idb from '../src/lib/idb.js'
import { applyOptimistic } from '../src/lib/sync.js'

const BASE = [42.10, -72.75]
const east = (m) => [BASE[0], BASE[1] + m / (111320 * Math.cos((BASE[0] * Math.PI) / 180))]

const t = (name, fn) => fn().then(() => console.log('  ok -', name), (e) => {
  console.error('  FAIL -', name, '\n', e); process.exitCode = 1
})

async function reset() {
  for (const s of ['places', 'place_meta']) {
    for (const r of await idb.getAll(s)) await idb.del(s, r.id ?? r.place_id)
  }
}
async function seed(id, lat, lon, userLabel) {
  await idb.put('places', { id, lat, lon, label: userLabel ?? `place_${id}` })
  if (userLabel) await idb.put('place_meta', { place_id: id, user_label: userLabel })
}
async function labels() {
  const ps = (await idb.getAll('places')).sort((a, b) => a.id - b.id)
  const out = []
  for (const p of ps) { const m = await idb.get('place_meta', p.id); out.push(m?.user_label ?? null) }
  return out
}
const label = (lat, lon, l) => applyOptimistic('labelPlace', { body: { lat, lon, label: l } })

console.log('placelabel: a label never clobbers a differently-named neighbour')

await t('naming a neighbour mints a new place, leaving the named one alone', async () => {
  await reset(); await seed(0, ...BASE, 'Big Y')
  await label(...east(40), 'Walgreens')          // 40 m, inside the radius, different name
  const ls = await labels()
  assert.equal(ls.length, 2, 'a second place was minted')
  assert.ok(ls.includes('Big Y') && ls.includes('Walgreens'), 'both names survive, Big Y untouched')
})

await t('re-labelling the same name reuses it even past a nearer neighbour', async () => {
  await reset(); await seed(0, ...BASE, 'Big Y'); await seed(1, ...east(40), 'Walgreens')
  await label(...east(30), 'Big Y')              // nearer Walgreens, but same name as place 0
  assert.deepEqual(await labels(), ['Big Y', 'Walgreens'], 'no duplicate Big Y minted')
})

await t('a neighbour beyond the label radius always mints', async () => {
  await reset(); await seed(0, ...BASE, 'Big Y')
  await label(...east(200), 'CVS')               // 200 m > LABEL_SNAP_KM
  assert.equal((await labels()).length, 2)
})

await t('an unnamed nearby place is still a rename target (claimed in place)', async () => {
  await reset(); await seed(0, ...BASE, null)     // exists but no user label
  await label(...east(20), 'Big Y')
  assert.deepEqual(await labels(), ['Big Y'], 'claimed the unnamed place, no mint')
})

await t('editing a label by place_id renames in place (the it-never-saves bug)', async () => {
  // A second edit used to hit the neighbour guard — the place's own old name read as a
  // different place — mint a duplicate, and leave the original untouched.
  await reset(); await seed(0, ...BASE, 'Costco')
  await applyOptimistic('labelPlace', { body: { lat: BASE[0], lon: BASE[1], label: 'Costco Gas', place_id: 0 } })
  assert.deepEqual(await labels(), ['Costco Gas'], 'the edit saves, no duplicate')
})

await t('rename intent with an unknown id falls back guard-free', async () => {
  // A provisional offline place id replayed against a replica that never stored it: the
  // coordinate fallback still honours the rename intent instead of minting a duplicate.
  await reset(); await seed(0, ...BASE, 'Costco')
  await applyOptimistic('labelPlace', { body: { lat: BASE[0], lon: BASE[1], label: 'Costco Gas', place_id: 999_999_999 } })
  assert.deepEqual(await labels(), ['Costco Gas'])
})

console.log('✅ placelabel: neighbours coexist; a label reuses only a close, same-named/unnamed place; an id-named edit always saves')
