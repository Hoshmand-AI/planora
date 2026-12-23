// A written report as a PDF on US Letter: title block with the RunF9 mark, real headings, lists, and
// tables with wrapped cells, a header row repeated on every page and rows kept whole. A heading stays
// with what follows it. Every page carries the title, "Page n of N" and, for CUI and classified data,
// the banner at the top and bottom, with the designation block on the first page.
// Standard PDF fonts only, so nothing is fetched (works air-gapped).

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage, type RGB } from 'pdf-lib'
import type { ExportMarking } from '../markings'
import { columnWidths, documentParts, isKeyValue, numericColumns, orientedSections, type Block, type Run } from './blocks'
import { LOGO, LOGO_PNG_BASE64 } from './logo'

export interface DocumentMeta {
  /** Used when the text has no title of its own, and for the file's title */
  title: string
  marking?: ExportMarking | null
  /** Short text at the right of the title block and in the footer, e.g. "Prepared 12/23/2026 for Alpha Builders" */
  prepared?: string | null
}

const hex = (h: string): RGB => rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255)
const INK = hex('262626'), BODY = hex('363636'), NOTE = hex('5C5C5C'), HAIR = hex('D9D9D9'), HEAD_FILL = hex('F3F3F3'), LINK = hex('1F4E9E')
const FAIL = hex('A64848'), BANNER = rgb(0.48, 0.12, 0.07)
const SHORT = 612, LONG = 792, MX = 50, TOP = 58, BOTTOM = 54

/* ─── Text ───────────────────────────────────────────── */

/** Characters Helvetica lacks and the PDF Symbol font has. */
const SYMBOL = /[→←↔≥≤≠−×÷Δσμ∑√±]/
const HELVETICA_HAS = /[−×÷±μ]/
/** Text the standard fonts can show; anything else becomes the closest plain character, never "?" unless there is none. */
export function pdfText(text: string): string {
  return text
    .replace(/\u2212/g, '-').replace(/[\u2010\u2011]/g, '-').replace(/[\u2002-\u200a\u202f\u00a0]/g, ' ').replace(/[\u200b\ufeff\u00ad]/g, '')
    .replace(/✓|✔/g, 'yes').replace(/✗|✘/g, 'no').replace(/[◆◇■□▪●○]/g, '•').replace(/⚠/g, '!').replace(/…/g, '...').replace(/′/g, "'").replace(/″/g, '"')
    .replace(/[^\x20-\x7e\xa1-\xff–—‘’“”•€™ŒœŠšŽžŸƒ†‡‰‹›→←↔≥≤≠Δσ∑√]/gu, ch => {
      const bare = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      if (bare !== ch && /^[\x20-\x7e]+$/.test(bare)) return bare
      return ({ ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ı: 'i' } as Record<string, string>)[ch] ?? (/\s/.test(ch) ? ' ' : '?')
    })
}

type Style = 'regular' | 'bold' | 'italic' | 'mono'
class Fonts {
  private widths = new Map<string, number>()
  constructor(private f: Record<Style, PDFFont>, private symbol: PDFFont) {}
  style(r: Run, bold = false): Style { return r.code ? 'mono' : r.bold || bold ? 'bold' : r.italic ? 'italic' : 'regular' }
  /** Split a word where it needs the Symbol font. */
  parts(word: string, s: Style): { text: string; font: PDFFont }[] {
    if (!SYMBOL.test(word)) return [{ text: word, font: this.f[s] }]
    const out: { text: string; font: PDFFont }[] = []
    for (const ch of word) {
      const font = SYMBOL.test(ch) && !HELVETICA_HAS.test(ch) ? this.symbol : this.f[s]
      if (out.length && out[out.length - 1].font === font) out[out.length - 1].text += ch
      else out.push({ text: ch, font })
    }
    return out
  }
  width(word: string, s: Style, size: number): number {
    const k = `${s}|${word}`
    let w = this.widths.get(k)
    if (w === undefined) { w = this.parts(word, s).reduce((t, p) => t + p.font.widthOfTextAtSize(p.text, 100), 0) / 100; this.widths.set(k, w) }
    return w * size
  }
}

interface Word { text: string; style: Style; link: boolean; space: boolean; w: number }
interface Line { words: Word[]; width: number }

/** Words of the runs; `space` = a space comes before it. */
function words(runs: Run[], f: Fonts, size: number, bold: boolean): Word[] {
  const out: Word[] = []
  let space = false
  for (const r of runs) {
    const style = f.style(r, bold)
    for (const piece of pdfText(r.text).split(/(\s+)/)) {
      if (!piece) continue
      if (/^\s+$/.test(piece)) { space = true; continue }
      out.push({ text: piece, style, link: !!r.link, space, w: f.width(piece, style, size) })
      space = false
    }
  }
  return out
}

/** Wrap to `max`; a word wider than the line (a hash, a long path) is broken. */
function wrapWords(ws: Word[], f: Fonts, size: number, max: number): Line[] {
  const lines: Line[] = []
  let cur: Line = { words: [], width: 0 }
  const end = () => { lines.push(cur); cur = { words: [], width: 0 } }
  for (let w of ws) {
    const gap = w.space && cur.words.length ? f.width(' ', w.style, size) : 0
    if (cur.words.length && cur.width + gap + w.w > max && w.space) end()
    while (w.w > max) {
      if (cur.words.length) end()
      let n = Math.max(1, Math.floor((w.text.length * max) / w.w))
      while (n > 1 && f.width(w.text.slice(0, n), w.style, size) > max) n--
      while (n < w.text.length - 1 && f.width(w.text.slice(0, n + 1), w.style, size) <= max) n++
      const head = w.text.slice(0, n)
      cur.words.push({ ...w, text: head, w: f.width(head, w.style, size), space: false })
      end()
      const rest = w.text.slice(n)
      w = { ...w, text: rest, w: f.width(rest, w.style, size), space: false }
      if (!rest) break
    }
    if (!w.text) continue
    const g = w.space && cur.words.length ? f.width(' ', w.style, size) : 0
    cur.words.push({ ...w, space: g > 0 })
    cur.width += g + w.w
  }
  if (cur.words.length) lines.push(cur)
  return lines.length ? lines : [{ words: [], width: 0 }]
}

/* ─── Layout ─────────────────────────────────────────── */

const LEAD = 1.38
const HEADING: Record<number, { size: number; before: number; after: number }> = { 1: { size: 15, before: 18, after: 6 }, 2: { size: 13, before: 18, after: 6 }, 3: { size: 10.5, before: 12, after: 4 } }
const headingOf = (level: number) => HEADING[Math.min(3, Math.max(1, level))]
const PARA = 9.5
const CELL_X = 5, CELL_Y = 3.6

interface TableLayout { size: number; widths: number[]; numeric: boolean[]; head: Line[][]; headH: number; rows: Line[][][]; rowH: number[] }

export async function renderDocumentPdf(markdown: string, meta: DocumentMeta): Promise<Uint8Array> {
  const { title, subtitle, blocks } = documentParts(markdown, meta.title)
  const mk = meta.marking ?? null
  const doc = await PDFDocument.create()
  doc.setTitle(subtitle ? `${title} — ${subtitle}` : title)
  doc.setProducer('RunF9'); doc.setCreator('RunF9'); doc.setLanguage('en-US')
  if (mk) doc.setSubject(mk.banner)
  const [regular, bold, italic, mono, symbol] = await Promise.all([StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.Courier, StandardFonts.Symbol].map(n => doc.embedFont(n)))
  const f = new Fonts({ regular, bold, italic, mono }, symbol)
  const logo: PDFImage = await doc.embedPng(Buffer.from(LOGO_PNG_BASE64, 'base64'))

  let page!: PDFPage
  let landscape = false
  let y = 0
  const width = () => (landscape ? LONG : SHORT) - 2 * MX
  const topY = () => (landscape ? SHORT : LONG) - TOP
  const newPage = () => { page = doc.addPage(landscape ? [LONG, SHORT] : [SHORT, LONG]); y = topY() }
  const room = () => y - BOTTOM
  const ensure = (h: number) => { if (room() < h && y < topY()) newPage() }

  const drawLine = (l: Line, x: number, base: number, size: number, color: RGB, right?: number) => {
    let cx = right !== undefined ? right - l.width : x
    // Neighbouring words of one style are drawn together: far fewer operators in a long table.
    let i = 0
    while (i < l.words.length) {
      const w = l.words[i]
      let text = w.text, wide = w.w
      if (w.space) cx += f.width(' ', w.style, size)
      let j = i + 1
      while (j < l.words.length && l.words[j].style === w.style && l.words[j].link === w.link) {
        const n = l.words[j]
        if (n.space) { text += ' '; wide += f.width(' ', n.style, size) }
        text += n.text; wide += n.w; j++
      }
      let px = cx
      for (const p of f.parts(text, w.style)) { page.drawText(p.text, { x: px, y: base, size, font: p.font, color: w.link ? LINK : color }); px += p.font.widthOfTextAtSize(p.text, size) }
      cx += wide
      i = j
    }
  }
  const textLines = (runs: Run[], size: number, max: number, isBold = false) => wrapWords(words(runs, f, size, isBold), f, size, max)
  const writeLines = (lines: Line[], size: number, color: RGB, x: number) => {
    lines.forEach((l, i) => {
      // Never leave a single line of a paragraph at the top or bottom of a page.
      const keep = lines.length > 2 && (i === 0 || i === lines.length - 2) ? 2 : 1
      ensure(size * LEAD * keep)
      drawLine(l, x, y - size, size, color)
      y -= size * LEAD
    })
  }

  /* Tables */
  const layouts = new Map<Block, TableLayout>()
  const layoutTable = (t: Extract<Block, { kind: 'table' }>, total: number): TableLayout => {
    const hit = layouts.get(t)
    if (hit) return hit
    const kv = isKeyValue(t)
    const numeric = kv ? [false, false] : numericColumns(t)
    const inner = total - t.head.length * CELL_X * 2
    let widths: number[] | null = null
    let size = 0
    for (const s of t.head.length > 7 ? [7.8, 7.2, 6.6, 6.2] : [8.6, 8, 7.4, 6.8]) {
      size = s
      const min = t.head.map(() => 0), max = t.head.map(() => 0)
      const cap = Math.max(60, inner / 3)
      const measure = (runs: Run[], c: number, isBold: boolean) => {
        let line = 0
        for (const w of words(runs, f, s, isBold)) { min[c] = Math.max(min[c], Math.min(cap, w.w)); line += w.w + (w.space ? f.width(' ', w.style, s) : 0) }
        max[c] = Math.max(max[c], line)
      }
      t.head.forEach((h, c) => {
        // A header wraps before it widens a column of short values.
        for (const w of words(h, f, s, true)) min[c] = Math.max(min[c], Math.min(cap, w.w))
        max[c] = min[c]
      })
      for (const r of t.rows) r.forEach((cell, c) => measure(cell, c, kv && c === 0))
      // Where there is room, headers get theirs on one line.
      const headMax = t.head.map(h => words(h, f, s, true).reduce((n, w) => n + w.w + (w.space ? f.width(' ', w.style, s) : 0), 0))
      const wanted = max.map((m, c) => Math.max(m, headMax[c]) + 0.5)
      const floor = min.map(m => m + 0.5)
      widths = columnWidths(floor, wanted.reduce((x, v) => x + v, 0) <= inner ? wanted : max.map((m, c) => Math.max(m + 0.5, floor[c])), inner, numeric)
      if (widths) break
      if (s === (t.head.length > 7 ? 6.2 : 6.8)) { const k = inner / floor.reduce((x, v) => x + v, 0); widths = floor.map(v => v * k) }
    }
    const w = widths!
    const cells = (row: Run[][], isBold: boolean) => row.map((c, i) => wrapWords(words(c, f, size, isBold), f, size, w[i]))
    const h = (cs: Line[][]) => Math.max(...cs.map(c => c.length)) * size * 1.25 + CELL_Y * 2
    const head = cells(t.head, true), rows = t.rows.map(r => (kv ? [cells([r[0]], true)[0], wrapWords(words(r[1], f, size, false), f, size, w[1])] : cells(r, false)))
    const out = { size, widths: w, numeric, head, headH: kv ? 0 : h(head), rows, rowH: rows.map(h) }
    layouts.set(t, out)
    return out
  }
  const drawRow = (l: TableLayout, cells: Line[][], h: number, isHead: boolean, x0: number, total: number) => {
    if (isHead && !h) return
    if (isHead) page.drawRectangle({ x: x0, y: y - h, width: total, height: h, color: HEAD_FILL })
    let x = x0
    cells.forEach((lines, c) => {
      const cw = l.widths[c] + CELL_X * 2
      const text = lines.length === 1 ? lines[0].words.map(v => v.text).join(' ') : ''
      const color = isHead ? INK : /^(FAIL|Failed)$/.test(text) ? FAIL : BODY
      lines.forEach((ln, i) => drawLine(ln, x + CELL_X, y - CELL_Y - l.size - i * l.size * 1.25 + 1, l.size, color, l.numeric[c] ? x + cw - CELL_X : undefined))
      x += cw
    })
    page.drawLine({ start: { x: x0, y: y - h }, end: { x: x0 + total, y: y - h }, thickness: isHead ? 0.8 : 0.4, color: isHead ? NOTE : HAIR })
    y -= h
  }
  const drawTable = (t: Extract<Block, { kind: 'table' }>) => {
    const l = layoutTable(t, width())
    const total = l.widths.reduce((s, v) => s + v + CELL_X * 2, 0)
    ensure(l.headH + (l.rowH[0] ?? 0) + (l.rowH[1] ?? 0))
    drawRow(l, l.head, l.headH, true, MX, total)
    l.rows.forEach((cells, i) => {
      const full = topY() - BOTTOM - l.headH
      if (l.rowH[i] > full) {
        // One row longer than a page: its lines continue on the next page, under the header again.
        let from = 0
        const tallest = Math.max(...cells.map(c => c.length))
        while (from < tallest) {
          let fits = Math.floor((room() - CELL_Y * 2) / (l.size * 1.25))
          if (fits < 3) { newPage(); drawRow(l, l.head, l.headH, true, MX, total); fits = Math.floor((room() - CELL_Y * 2) / (l.size * 1.25)) }
          const part = cells.map(c => c.slice(from, from + fits))
          drawRow(l, part, Math.max(...part.map(c => c.length)) * l.size * 1.25 + CELL_Y * 2, false, MX, total)
          from += fits
        }
        return
      }
      if (room() < l.rowH[i]) { newPage(); drawRow(l, l.head, l.headH, true, MX, total) }
      drawRow(l, cells, l.rowH[i], false, MX, total)
    })
    y -= 10
  }

  /** The least height block i needs to start on a page together with what must stay with it. */
  const lead = (bs: Block[], i: number): number => {
    const b = bs[i]
    if (!b) return 0
    switch (b.kind) {
      case 'heading': { const h = headingOf(b.level); return h.before + textLines(b.runs, h.size, width(), true).length * h.size * 1.25 + h.after + lead(bs, i + 1) }
      case 'table': { const l = layoutTable(b, width()); return Math.min(l.headH + (l.rowH[0] ?? 0) + (l.rowH[1] ?? 0), (topY() - BOTTOM) * 0.6) }
      case 'para': {
        const n = textLines(b.runs, PARA, width()).length
        const next = bs[i + 1]
        // A short introduction goes with the table or list it introduces.
        return n <= 4 && next && (next.kind === 'table' || next.kind === 'list' || (next.kind === 'heading' && next.level > 2)) ? n * PARA * LEAD + 6 + Math.min(lead(bs, i + 1), 260) : Math.min(n, 2) * PARA * LEAD
      }
      case 'list': return Math.min(2, textLines(b.items[0].runs, PARA, width() - 14).length) * PARA * LEAD
      case 'quote': return Math.min(3, textLines(b.paras[0] ?? [], PARA, width() - 12).length) * PARA * LEAD
      default: return PARA * LEAD
    }
  }

  /* Title block */
  const sections = orientedSections(blocks)
  newPage()
  {
    const h = 24, w = (h * LOGO.width) / LOGO.height
    page.drawImage(logo, { x: MX, y: y - h + 6, width: w, height: h })
    if (mk) {
      let dy = y - 2
      mk.designation.forEach((l, i) => {
        for (const ln of textLines([{ text: l, bold: i === 0 }], 7.5, 300)) { drawLine(ln, SHORT - MX - 300, dy - 6, 7.5, BODY); dy -= 9.6 }
      })
      y = Math.min(y - h - 14, dy - 14)
    } else {
      if (meta.prepared) { const l = textLines([{ text: meta.prepared }], 8.5, 300)[0]; drawLine(l, 0, y - 12, 8.5, NOTE, SHORT - MX) }
      y -= h + 18
    }
    writeLines(textLines([{ text: title }], 21, width(), true), 21, INK, MX)
    if (subtitle) { y += 2; writeLines(textLines([{ text: subtitle }], 12.5, width()), 12.5, NOTE, MX) }
    if (mk && meta.prepared) writeLines(textLines([{ text: meta.prepared }], 8.5, width()), 8.5, NOTE, MX)
    y -= 6
    page.drawLine({ start: { x: MX, y }, end: { x: SHORT - MX, y }, thickness: 0.8, color: HAIR })
    y -= 12
  }

  for (const [n, sec] of sections.entries()) {
    if (sec.landscape !== landscape) {
      landscape = sec.landscape
      if (n > 0 || landscape) newPage()
    }
    sec.blocks.forEach((b, i) => {
      if (b.kind === 'heading') {
        const h = headingOf(b.level)
        ensure(Math.min(lead(sec.blocks, i), (topY() - BOTTOM) * 0.75))
        if (y < topY()) y -= h.before - 6
        for (const l of textLines(b.runs, h.size, width(), true)) { drawLine(l, MX, y - h.size, h.size, INK); y -= h.size * 1.25 }
        y -= h.after
      } else if (b.kind === 'para') {
        ensure(Math.min(lead(sec.blocks, i), 300))
        const note = b.runs.every(r => r.italic)
        writeLines(textLines(note ? b.runs.map(r => ({ ...r, italic: false })) : b.runs, note ? 8.5 : PARA, width()), note ? 8.5 : PARA, note ? NOTE : BODY, MX)
        y -= 6
      } else if (b.kind === 'quote') {
        for (const p of b.paras) {
          const lines = textLines(p, PARA, width() - 14)
          ensure(Math.min(lines.length * PARA * LEAD, 200))
          const top = y, at = page
          writeLines(lines, PARA, BODY, MX + 12)
          if (at === page) page.drawLine({ start: { x: MX + 3, y: top }, end: { x: MX + 3, y: y + 1 }, thickness: 1.6, color: HAIR })
          y -= 5
        }
      } else if (b.kind === 'list') {
        for (const it of b.items) {
          const x = MX + 4 + it.depth * 14, tx = x + (it.marker === '•' ? 11 : 16)
          const lines = textLines(it.runs, PARA, width() - (tx - MX))
          ensure(Math.min(2, lines.length) * PARA * LEAD)
          page.drawText(it.marker, { x, y: y - PARA, size: PARA, font: regular, color: NOTE })
          writeLines(lines, PARA, BODY, tx)
          y -= 2.5
        }
        y -= 5
      } else if (b.kind === 'table') drawTable(b)
      else if (b.kind === 'code') {
        for (const raw of b.lines) writeLines(textLines([{ text: raw || ' ', code: true }], 8, width()), 8, BODY, MX)
        y -= 6
      } else if (y < topY()) { ensure(14); page.drawLine({ start: { x: MX, y: y - 4 }, end: { x: MX + width(), y: y - 4 }, thickness: 0.6, color: HAIR }); y -= 14 }
    })
  }

  /* Running header and footer, once the number of pages is known */
  const pages = doc.getPages()
  const running = pdfText(subtitle ? `${title} · ${subtitle}` : title).replace(/[→←↔≥≤≠Δσ∑√]/g, '-')
  pages.forEach((p, i) => {
    const { width: W, height: H } = p.getSize()
    if (mk) {
      const bw = bold.widthOfTextAtSize(mk.banner, 10)
      p.drawText(mk.banner, { x: (W - bw) / 2, y: H - 24, size: 10, font: bold, color: BANNER })
      p.drawText(mk.banner, { x: (W - bw) / 2, y: 14, size: 10, font: bold, color: BANNER })
    }
    const no = `Page ${i + 1} of ${pages.length}`, nw = regular.widthOfTextAtSize(no, 8)
    p.drawLine({ start: { x: MX, y: 40 }, end: { x: W - MX, y: 40 }, thickness: 0.4, color: HAIR })
    let t = running
    const fits = W - 2 * MX - nw - 20
    if (regular.widthOfTextAtSize(t, 8) > fits) { while (t.length > 1 && regular.widthOfTextAtSize(`${t}...`, 8) > fits) t = t.slice(0, -1); t = `${t.trimEnd()}...` }
    p.drawText(t, { x: MX, y: 29, size: 8, font: regular, color: NOTE })
    p.drawText(no, { x: W - MX - nw, y: 29, size: 8, font: regular, color: NOTE })
  })
  return doc.save()
}

