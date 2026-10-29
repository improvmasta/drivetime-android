// A minimal, dependency-free PDF writer — just enough for the mileage summary receipt.
//
// WHY THIS EXISTS. "PDF summary" used to be `window.print()` into a hidden iframe, inside an empty
// `catch {}`. Android's WebView does not implement `window.print()` (printing there requires the
// host app to drive `PrintManager` itself), so on the phone — the product — Export silently closed
// the dialog and produced nothing at all. On the website it worked, which is why it looked fine.
//
// WHY IT'S HAND-ROLLED, and not jsPDF. The generated file has to reach the user, and on the phone
// the ONLY route out of the WebView is the export bridge (`native.js` saveFile/saveFileAs/
// shareFile/exportToDrive — a WebView can't download a `blob:` URL). Every one of those bridge
// methods takes a **String** and does `content.toByteArray(Charsets.UTF_8)` on the Kotlin side.
//
// That constraint is the whole design: a PDF that uses only the **Base-14 standard fonts**
// (Helvetica — always present in every reader, never embedded) and **no compressed streams** is
// pure 7-bit ASCII, and ASCII survives a UTF-8 round-trip byte-for-byte. So this writer emits
// ASCII-only PDFs, which means the summary rides the *existing* export plumbing with no new native
// code and no new binary-capable bridge — and PDF gets the same Send-to menu (share sheet, folder,
// Drive, download) that CSV already has. A PDF library would have handed us bytes we had no way to
// deliver, plus a few hundred KB in a bundle that ships inside the APK.
//
// The two rules that keep the output valid, and the two ways to break it:
//   1. NOTHING NON-ASCII may reach the file. A byte > 0x7F would be UTF-8-encoded into *two* bytes
//      by the bridge, which would shift every xref offset after it and corrupt the document. Text
//      is therefore run through `pdfString()`, which octal-escapes Latin-1 (so an accented tag name
//      still renders, via WinAnsiEncoding — `\351` is four ASCII characters in the file and one
//      byte to the reader) and drops anything beyond it.
//   2. THE XREF OFFSETS ARE BYTE OFFSETS. Because the file is ASCII, `string.length` IS the byte
//      length, so offsets can be accumulated as we build. Both facts have to stay true together —
//      that is what `assertAscii()` guards.

// ---- page geometry (US Letter, 0.75in margins) ----
const PAGE_W = 612
const PAGE_H = 792
const MARGIN = 54
const CONTENT_W = PAGE_W - MARGIN * 2

// Helvetica / Helvetica-Bold advance widths (1/1000 em) for ASCII 32..126, from the standard AFMs.
// Needed to right-align the money column: a tax receipt with ragged figures reads as a draft.
const W_REG = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]
const W_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
]

/** Width of `text` at `size`, in points. Anything outside ASCII 32..126 bills as a lowercase o —
 *  an escaped Latin-1 glyph still occupies a slot on the page, so ignoring it would misalign. */
export function textWidth(text, size, bold = false) {
  const tbl = bold ? W_BOLD : W_REG
  let w = 0
  for (const ch of String(text)) {
    const c = ch.codePointAt(0)
    w += (c >= 32 && c <= 126 ? tbl[c - 32] : tbl[111 - 32]) || 0
  }
  return (w * size) / 1000
}

/** Escape a string for a PDF literal `(…)`. Latin-1 becomes an octal escape (rendered through
 *  WinAnsiEncoding); anything above U+00FF has no glyph in a Base-14 font and becomes '?'. The
 *  result is always ASCII — see rule 1 at the top. */
function pdfString(text) {
  let out = ''
  for (const ch of String(text ?? '')) {
    const c = ch.codePointAt(0)
    if (ch === '\\' || ch === '(' || ch === ')') out += '\\' + ch
    else if (c >= 32 && c <= 126) out += ch
    else if (c >= 160 && c <= 255) out += '\\' + c.toString(8).padStart(3, '0')
    else out += '?'
  }
  return out
}

const assertAscii = (s) => {
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7F]/.test(s)) throw new Error('pdf: non-ASCII byte would corrupt the xref offsets')
  return s
}

const n2 = (v) => Math.round(v * 100) / 100

/**
 * A page's content stream, built with a tiny drawing API. PDF's origin is BOTTOM-left; every
 * helper here takes a TOP-down `y` and flips it, because a document is laid out downward.
 */
function newPage() {
  const ops = []
  const api = {
    ops,
    /** Draw text. `align`: 'left' | 'right'. */
    text(s, x, y, { size = 10, bold = false, gray = 0, align = 'left' } = {}) {
      const str = pdfString(s)
      const px = align === 'right' ? x - textWidth(s, size, bold) : x
      ops.push(
        `BT /${bold ? 'F2' : 'F1'} ${size} Tf ${n2(gray)} g ` +
        `1 0 0 1 ${n2(px)} ${n2(PAGE_H - y)} Tm (${str}) Tj ET`
      )
      return api
    },
    /** A horizontal rule. */
    rule(x1, x2, y, { gray = 0.8, width = 0.5 } = {}) {
      ops.push(
        `${n2(gray)} G ${n2(width)} w ${n2(x1)} ${n2(PAGE_H - y)} m ` +
        `${n2(x2)} ${n2(PAGE_H - y)} l S`
      )
      return api
    },
    /** A filled rectangle (the deductible callout's tint). */
    box(x, y, w, h, { gray = 0.94 } = {}) {
      ops.push(`${n2(gray)} g ${n2(x)} ${n2(PAGE_H - y - h)} ${n2(w)} ${n2(h)} re f`)
      return api
    },
  }
  return api
}

/**
 * Assemble the finished PDF from its pages. Objects are laid out in a fixed order so the xref can
 * be built by accumulating string lengths — valid ONLY because every byte here is ASCII.
 */
function buildPdf(pages) {
  const objs = []
  const nPages = pages.length
  // 1 catalog, 2 page-tree, 3+4 fonts, then two objects per page (page, content).
  const pageId = (i) => 5 + i * 2
  const contentId = (i) => 6 + i * 2

  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objs[2] =
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] ` +
    `/Count ${nPages} >>`
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'

  pages.forEach((p, i) => {
    const stream = p.ops.join('\n')
    objs[pageId(i)] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId(i)} 0 R >>`
    // /Length is the stream's BYTE length — the same as its character count, because ASCII.
    objs[contentId(i)] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  })

  let out = '%PDF-1.4\n'
  const offsets = []
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = out.length
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`
  }
  const startxref = out.length
  const size = objs.length // ids 1..objs.length-1, plus the free entry 0
  // xref entries are exactly 20 bytes each — readers are entitled to seek by multiplication.
  out += `xref\n0 ${size}\n0000000000 65535 f \n`
  for (let i = 1; i < objs.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`
  return assertAscii(out)
}

// ── the mileage summary receipt ───────────────────────────────────────────────────────────────
// The document the old print path was always meant to produce (its `summaryHtml` is the spec): a
// one-page tax/reimbursement receipt — per-category miles and money, a total, and the deductible
// figure called out — NOT a row dump. That is what CSV is for, and it is why this ignores the
// dialog's column/date-format options entirely: they describe the CSV.

const RULE = 0.82
const DIM = 0.42

/** Repeat the table's column headings — on every page, so a continued table still reads. */
function tableHead(p, y, cols) {
  p.text('CATEGORY', MARGIN, y, { size: 8, bold: true, gray: DIM })
  p.text('MILES', cols.miles, y, { size: 8, bold: true, gray: DIM, align: 'right' })
  p.text('AMOUNT', cols.amount, y, { size: 8, bold: true, gray: DIM, align: 'right' })
  p.rule(MARGIN, PAGE_W - MARGIN, y + 6, { gray: RULE })
  return y + 22
}

/**
 * Build the mileage summary PDF. Returns the file as an ASCII string, ready to hand straight to
 * `native.js`'s export bridge (phone) or a Blob (browser).
 *
 * @param {object} scoped  the export's scoped report: { totals: [{name, miles, amount}], grand }
 * @param {object} meta    { period, scope, generated }
 */
export function mileageSummaryPdf(scoped, meta = {}) {
  const cols = { miles: PAGE_W - MARGIN - 130, amount: PAGE_W - MARGIN }
  const pages = []
  let p = newPage()
  pages.push(p)

  let y = MARGIN + 14
  p.text('Mileage summary', MARGIN, y, { size: 20, bold: true })
  y += 20
  if (meta.period) {
    p.text(meta.period, MARGIN, y, { size: 10, gray: DIM })
    y += 14
  }
  if (meta.scope) {
    p.text(meta.scope, MARGIN, y, { size: 10, gray: DIM })
    y += 14
  }
  y += 10
  y = tableHead(p, y, cols)

  const rows = scoped?.totals || []
  const BOTTOM = PAGE_H - MARGIN - 90 // leave room for the total + callout + footer
  for (const r of rows) {
    if (y > BOTTOM) {
      p = newPage()
      pages.push(p)
      y = tableHead(p, MARGIN + 14, cols)
    }
    p.text(r.name ?? 'Untagged', MARGIN, y, { size: 11 })
    p.text(r.miles, cols.miles, y, { size: 11, align: 'right' })
    p.text(r.amount, cols.amount, y, { size: 11, align: 'right' })
    p.rule(MARGIN, PAGE_W - MARGIN, y + 7, { gray: 0.92 })
    y += 22
  }
  if (!rows.length) {
    p.text('No drives in this period.', MARGIN, y, { size: 11, gray: DIM })
    y += 22
  }

  // Total.
  const g = scoped?.grand || {}
  p.rule(MARGIN, PAGE_W - MARGIN, y - 8, { gray: RULE, width: 1 })
  p.text('Total', MARGIN, y + 6, { size: 11, bold: true })
  if (g.miles != null) p.text(g.miles, cols.miles, y + 6, { size: 11, bold: true, align: 'right' })
  if (g.amount != null) p.text(g.amount, cols.amount, y + 6, { size: 11, bold: true, align: 'right' })
  y += 32

  // The figure the whole document exists for.
  if (g.deductible_amount != null) {
    p.box(MARGIN, y, CONTENT_W, 34)
    p.text('Deductible / reimbursable', MARGIN + 10, y + 22, { size: 11, bold: true })
    const right = `${g.deductible_miles ?? ''}${g.deductible_miles != null ? '   ' : ''}${g.deductible_amount}`
    p.text(right, PAGE_W - MARGIN - 10, y + 22, { size: 11, bold: true, align: 'right' })
    y += 48
  }

  // Footer, on every page — a receipt handed to an accountant should say where it came from.
  const foot = meta.generated
    ? `Generated by drivetime on ${meta.generated}. Keep with your records.`
    : 'Generated by drivetime. Keep with your records.'
  pages.forEach((pg, i) => {
    pg.text(foot, MARGIN, PAGE_H - MARGIN + 14, { size: 8, gray: 0.55 })
    if (pages.length > 1) {
      pg.text(`Page ${i + 1} of ${pages.length}`, PAGE_W - MARGIN, PAGE_H - MARGIN + 14,
        { size: 8, gray: 0.55, align: 'right' })
    }
  })

  return buildPdf(pages)
}
