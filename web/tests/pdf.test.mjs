// The mileage summary PDF must be (a) a real PDF and (b) pure ASCII.
//
// (b) is not a style preference — it is what makes the feature work at all. On the phone the only
// way a generated file leaves the WebView is the export bridge, and every one of those Kotlin
// methods does `content.toByteArray(Charsets.UTF_8)`. ASCII survives that byte-for-byte; a single
// byte above 0x7F would be re-encoded into TWO bytes, shifting every xref offset that follows it
// and handing the user a corrupt document — which, being a silent corruption in a tax receipt, is
// worse than the `window.print()` no-op this replaced.
//
// So these tests hold the line at the two places a non-ASCII byte could get in: a user's tag name
// (they can type anything) and the writer's own output.
//
// Run: `node tests/pdf.test.mjs` (part of `npm test`).
import assert from 'node:assert/strict'
import { mileageSummaryPdf, textWidth } from '../src/lib/pdf.js'

const t = (name, fn) => { try { fn(); console.log('  ok -', name) } catch (e) { console.error('  FAIL -', name, '\n', e); process.exitCode = 1 } }

const REPORT = {
  totals: [
    { name: 'Business', miles: '1240.5', amount: '$830.94' },
    { name: 'Medical', miles: '31.2', amount: '$6.55' },
    { name: 'Untagged', miles: '88.0', amount: '-' },
  ],
  grand: { miles: '1359.7', amount: '$837.49', deductible_miles: '1271.7', deductible_amount: '$837.49' },
}
const META = { period: 'This year', scope: 'all tags', generated: '7/14/2026' }

console.log('pdf: the mileage receipt is a real PDF, and it is ASCII (or the bridge corrupts it)')

t('the output is a structurally complete PDF', () => {
  const pdf = mileageSummaryPdf(REPORT, META)
  assert.ok(pdf.startsWith('%PDF-1.4\n'), 'missing the PDF header')
  assert.ok(pdf.trimEnd().endsWith('%%EOF'), 'missing the EOF marker')
  for (const bit of ['/Type /Catalog', '/Type /Pages', '/Type /Page', 'stream', 'endstream', 'xref', 'trailer', 'startxref']) {
    assert.ok(pdf.includes(bit), `missing ${bit}`)
  }
})

t('EVERY byte is ASCII — the bridge does toByteArray(UTF_8), and non-ASCII would shift the xref', () => {
  const pdf = mileageSummaryPdf(REPORT, META)
  // eslint-disable-next-line no-control-regex
  const bad = [...pdf].filter((c) => c.codePointAt(0) > 0x7f)
  assert.equal(bad.length, 0, `non-ASCII in the PDF: ${JSON.stringify(bad.slice(0, 5))}`)
})

t('a tag name the user typed in any language cannot smuggle a non-ASCII byte in', () => {
  const pdf = mileageSummaryPdf(
    {
      totals: [
        { name: 'Café — déjà vu', miles: '10.0', amount: '$6.70' },   // Latin-1 + an em-dash
        { name: '日本語のタグ', miles: '5.0', amount: '$3.35' },          // beyond Latin-1 entirely
        { name: 'Paren(the)sis \\ back', miles: '1.0', amount: '$0.67' }, // PDF string metacharacters
      ],
      grand: REPORT.grand,
    },
    META
  )
  const bad = [...pdf].filter((c) => c.codePointAt(0) > 0x7f)
  assert.equal(bad.length, 0, 'a user tag name leaked a non-ASCII byte into the file')
  // Latin-1 survives as an octal escape (WinAnsiEncoding renders it); the parens are escaped, so
  // they cannot terminate the PDF string early and corrupt the object.
  assert.ok(pdf.includes('Caf\\351'), 'é should be octal-escaped, not dropped')
  assert.ok(pdf.includes('Paren\\(the\\)sis'), 'unescaped parens would end the string object early')
})

t('the xref offsets actually point at their objects (they are byte offsets into this exact string)', () => {
  const pdf = mileageSummaryPdf(REPORT, META)
  const startxref = Number(pdf.match(/startxref\n(\d+)/)[1])
  assert.equal(pdf.slice(startxref, startxref + 4), 'xref', 'startxref does not point at the xref table')

  const size = Number(pdf.match(/\/Size (\d+)/)[1])
  const table = pdf.slice(startxref)
  // Entry 0 is the free head; 1..size-1 must each land exactly on "<n> 0 obj".
  for (let i = 1; i < size; i++) {
    const m = table.match(new RegExp(`\\n(\\d{10}) 00000 n `, 'g'))
    assert.ok(m && m.length === size - 1, `expected ${size - 1} xref entries, got ${m ? m.length : 0}`)
    const off = Number(m[i - 1].trim().split(' ')[0])
    assert.ok(pdf.startsWith(`${i} 0 obj`, off), `xref entry ${i} points at "${pdf.slice(off, off + 12)}", not "${i} 0 obj"`)
  }
})

t('a long report paginates instead of running off the page, and every page is in the tree', () => {
  const many = { totals: [], grand: REPORT.grand }
  for (let i = 0; i < 60; i++) many.totals.push({ name: `Tag ${i}`, miles: '10.0', amount: '$6.70' })
  const pdf = mileageSummaryPdf(many, META)
  const pageObjs = (pdf.match(/\/Type \/Page[^s]/g) || []).length
  assert.ok(pageObjs > 1, '60 categories must not be crammed onto one page')
  assert.ok(pdf.includes(`/Count ${pageObjs}`), 'the page tree /Count must match the pages emitted')
  assert.ok(pdf.includes('Page 1 of'), 'a multi-page receipt should number its pages')
})

t('an empty report still produces a valid document, not a broken one', () => {
  const pdf = mileageSummaryPdf({ totals: [], grand: REPORT.grand }, META)
  assert.ok(pdf.startsWith('%PDF-1.4'))
  assert.ok(pdf.includes('No drives in this period'))
})

t('text widths are real Helvetica metrics — the money column is right-aligned against them', () => {
  // 'i' is narrow, 'M' is wide. If these ever collapse to a constant, the figures go ragged.
  assert.ok(textWidth('M', 10) > textWidth('i', 10) * 2, 'width table looks like a fixed width')
  assert.ok(textWidth('Business', 11, true) > textWidth('Business', 11), 'bold must measure wider than regular')
  // Regression pin on the money column, computed from the Helvetica AFM: 7 chars at 556/1000 em
  // ($ 1 2 3 4 5 6) + 2 at 278 (comma, period) = 4448; × 11pt = 48.93.
  assert.equal(Math.round(textWidth('$1,234.56', 11)), 49)
})

console.log('✅ pdf: valid structure, ASCII-safe against any tag name, honest xref, paginates')
