// Unit test for the A2 native-GPS bridge drain (STANDALONE.md): drainNativeFixes() pulls
// the Android shell's buffered fixes (window.DrivetimeNative.pullFixes) into the local
// `fixes` store, advancing a cursor so each fix is pulled once and re-pulls are idempotent.
// Runs against a real IndexedDB (fake-indexeddb) with a mocked bridge.
//
// Run: `node tests/nativefix.test.mjs` (part of `npm test`).
import 'fake-indexeddb/auto'

// Mock the Android bridge: pullFixes(since) returns the buffered fixes newer than `since`
// (exactly what the native WebFixBuffer.selectSince does), and records the cursor it saw.
globalThis.window = globalThis
const BUFFER = [
  { ts: 100, lat: 40.1, lon: -83.2, speed_mph: 12 },
  { ts: 101, lat: 40.11, lon: -83.21, speed_mph: 24 },
  { ts: 102, lat: 40.12, lon: -83.22, speed_mph: 30 },
]
let lastSince = null
globalThis.DrivetimeNative = {
  standalone: () => true,
  pullFixes: (since) => {
    lastSince = since
    return JSON.stringify(BUFFER.filter((f) => f.ts > since))
  },
}

const idb = await import('../src/lib/idb.js')
const sync = await import('../src/lib/sync.js')
const localseg = await import('../src/lib/localseg.js')

const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }

// 1. First drain pulls the whole buffer and advances the cursor to the newest ts.
let n = await sync.drainNativeFixes()
ok(n === 3, `first drain should add 3 fixes, added ${n}`)
ok((await localseg.fixCount()) === 3, 'fixes store should hold 3 fixes')
ok((await idb.getMeta('nativeFixTs', 0)) === 102, 'cursor should advance to 102')

// 2. Second drain passes the cursor and gets nothing new → idempotent, no growth.
n = await sync.drainNativeFixes()
ok(n === 0, `second drain should add 0, added ${n}`)
ok(lastSince === 102, `bridge should be asked for fixes since 102, got ${lastSince}`)
ok((await localseg.fixCount()) === 3, 'fixes store should still hold 3 (no duplicates)')

// 3. A new fix arrives → only it is pulled.
BUFFER.push({ ts: 103, lat: 40.13, lon: -83.23, speed_mph: 28 })
n = await sync.drainNativeFixes()
ok(n === 1, `drain after one new fix should add 1, added ${n}`)
ok((await idb.getMeta('nativeFixTs', 0)) === 103, 'cursor should advance to 103')

// 4. No bridge (plain browser) → no-op, no throw.
delete globalThis.DrivetimeNative
ok((await sync.drainNativeFixes()) === 0, 'no bridge → drain is a no-op')

if (fails.length) {
  console.error('❌ nativefix drain failures:')
  for (const f of fails) console.error('   ' + f)
  process.exit(1)
}
console.log('✅ nativefix: drainNativeFixes pulls native GPS into the replica once, cursor-advanced + idempotent, no-op without the bridge')
