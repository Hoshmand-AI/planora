// The one document model behind every written report: a small Markdown subset (what RunF9's report
// builders and the AI narratives write) parsed into blocks, which ./pdf.ts and ./docx.ts lay out.
// Headings, paragraphs, quotes, bullet and numbered lists, pipe tables with escaped pipes, **bold**,
// _italic_, `code` and links; a backslash makes the next character plain text (src/lib/md-text.ts). Nothing is
// interpreted as HTML. Pure.

import { hideEscapes, showEscapes } from '@/lib/md-text'
import { siteUrl } from '@/lib/site-url'

export interface Run { text: string; bold?: boolean; italic?: boolean; code?: boolean; link?: string }
export type Block =
  | { kind: 'heading'; level: number; runs: Run[] }
  | { kind: 'para'; runs: Run[] }
  | { kind: 'quote'; paras: Run[][] }
  | { kind: 'list'; items: { runs: Run[]; depth: number; marker: string }[] }
  | { kind: 'table'; head: Run[][]; rows: Run[][][] }
  | { kind: 'code'; lines: string[] }
  | { kind: 'rule' }

const INLINE = /\*\*([^*]+?)\*\*|`([^`]+?)`|\[([^\]\n]+)\]\((https?:[^)\s]+)\)|<(https?:[^>\s]+)>|(?<![\w*])_([^_\n]+?)_(?![\w])|(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g

/**
 * Only RunF9's own pages become links. A report quotes names from other people's schedules, and one written as a link
 * must not lead its reader anywhere; every other address prints as it was written.
 */
function isOwnPage(url: string): boolean {
  try {
    const u = new URL(url)
    return u.origin === new URL(siteUrl()).origin || (u.protocol === 'https:' && /(?:^|\.)hoshmand\.ai$/.test(u.hostname))
  } catch { return false }
}

/** Inline Markdown as runs. */
export function inlineRuns(source: string, style: Omit<Run, 'text'> = {}): Run[] {
  const text = hideEscapes(source)
  const out: Run[] = []
  const push = (t: string, s: Omit<Run, 'text'>) => { if (t) out.push({ text: showEscapes(t), ...s }) }
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    push(text.slice(last, m.index), style)
    if (m[1] !== undefined) out.push(...inlineRuns(m[1], { ...style, bold: true }))
    else if (m[2] !== undefined) push(m[2], { ...style, code: true })
    else if (m[3] !== undefined) { if (isOwnPage(m[4])) push(m[3], { ...style, link: m[4] }); else push(m[0], style) }
    else if (m[5] !== undefined) push(m[5], isOwnPage(m[5]) ? { ...style, link: m[5] } : style)
    else out.push(...inlineRuns(m[6] ?? m[7], { ...style, italic: true }))
    last = m.index + m[0].length
  }
  push(text.slice(last), style)
  return out
}
export const plain = (runs: Run[]) => runs.map(r => r.text).join('')

/** Cells of a pipe-table row; "\|" is a pipe inside a cell. */
export function tableCells(row: string): string[] {
  const s = row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '')
  const out: string[] = []
  let cur = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '\\') { cur += '\\\\'; i++ }
    else if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++ }
    else if (s[i] === '|') { out.push(cur.trim()); cur = '' }
    else cur += s[i]
  }
  out.push(cur.trim())
  return out
}
const isSeparator = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes('|')
const isRule = (l: string) => /^\s*([-*_])(\s*\1){2,}\s*$/.test(l)
const LIST = /^(\s*)(?:([-*•])|(\d{1,3})[.)])\s+(.*)$/

export function parseMarkdown(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out: Block[] = []
  let para: string[] = []
  const flush = () => { if (para.length) out.push({ kind: 'para', runs: inlineRuns(para.join(' ')) }); para = [] }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) { flush(); continue }
    if (/^\s*```/.test(line)) {
      flush()
      const body: string[] = []
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) body.push(lines[i])
      out.push({ kind: 'code', lines: body })
      continue
    }
    if (isRule(line)) { flush(); out.push({ kind: 'rule' }); continue }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) { flush(); out.push({ kind: 'heading', level: h[1].length, runs: inlineRuns(h[2].replace(/\s+#+\s*$/, '')) }); continue }
    if (line.includes('|') && i + 1 < lines.length && isSeparator(lines[i + 1])) {
      flush()
      const head = tableCells(line)
      const rows: Run[][][] = []
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) {
        const cells = tableCells(lines[i])
        rows.push(head.map((_, c) => inlineRuns(cells[c] ?? '')))
      }
      i--
      out.push({ kind: 'table', head: head.map(x => inlineRuns(x)), rows })
      continue
    }
    if (/^\s*>/.test(line)) {
      flush()
      const paras: string[][] = [[]]
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) {
        const t = lines[i].replace(/^\s*>\s?/, '')
        // Each quoted line is its own statement in RunF9's reports (notes, designation lines).
        if (t.trim()) paras.push([t]); else paras.push([])
      }
      i--
      out.push({ kind: 'quote', paras: paras.filter(p => p.length).map(p => inlineRuns(p.join(' '))) })
      continue
    }
    const li = LIST.exec(line)
    if (li) {
      flush()
      const items: { text: string; depth: number; marker: string }[] = []
      for (; i < lines.length; i++) {
        const m = LIST.exec(lines[i])
        if (m) items.push({ text: m[4], depth: Math.min(3, Math.floor(m[1].replace(/\t/g, '  ').length / 2)), marker: m[2] ? '•' : `${m[3]}.` })
        else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) items[items.length - 1].text += ` ${lines[i].trim()}`
        else break
      }
      i--
      out.push({ kind: 'list', items: items.map(x => ({ runs: inlineRuns(x.text), depth: x.depth, marker: x.marker })) })
      continue
    }
    para.push(line.trim())
  }
  flush()
  return out
}

/* ─── From a report to a document ────────────────────── */

export interface DocumentParts { title: string; subtitle: string | null; blocks: Block[] }

/**
 * A report's blocks as a document: its first heading becomes the title ("Executive Summary — Tower B"
 * gives a title and a subtitle), and the provenance table, which the on-screen report opens with, goes to
 * the end where a reader of a printed report looks for it.
 */
export function documentParts(markdown: string, fallbackTitle: string): DocumentParts {
  const all = parseMarkdown(unmarkText(markdown))
  const at = all.findIndex(b => b.kind === 'heading' && b.level === 1)
  let title = fallbackTitle
  let blocks = all
  if (at >= 0) { title = plain((all[at] as Extract<Block, { kind: 'heading' }>).runs); blocks = all.filter((_, i) => i !== at) }
  const cut = title.indexOf(' — ')
  const p = blocks.findIndex(b => b.kind === 'heading' && b.level === 2 && plain(b.runs) === 'Provenance')
  if (p >= 0) {
    // The section runs to the next heading, but only its table (and what follows directly) belongs to it.
    let end = p + 1
    while (end < blocks.length && blocks[end].kind === 'table') end++
    blocks = [...blocks.slice(0, p), ...blocks.slice(end), ...blocks.slice(p, end)]
  }
  return { title: cut > 0 ? title.slice(0, cut) : title, subtitle: cut > 0 ? title.slice(cut + 3) : null, blocks }
}

/** A report without the CUI banner and designation lines markText() put around it (documents carry them on every page). */
export function unmarkText(markdown: string): string {
  const m = /^\*\*(CUI|CLASSIFIED)\*\*\n\n(?:> [^\n]*\n)+\n---\n/.exec(markdown)
  if (!m) return markdown
  return markdown.slice(m[0].length).replace(new RegExp(`\\n---\\n\\n\\*\\*${m[1]}\\*\\*\\s*$`), '\n')
}

/** A label/value table ("Item | Value"): shown without that header row, the labels standing out instead. */
export const isKeyValue = (t: Extract<Block, { kind: 'table' }>): boolean => t.head.length === 2 && plain(t.head[0]) === 'Item' && plain(t.head[1]) === 'Value'

/** Tables with this many columns or more are laid out on landscape pages. */
export const WIDE_COLUMNS = 11
export const isWideTable = (b: Block): boolean => b.kind === 'table' && b.head.length >= WIDE_COLUMNS

/** Blocks grouped by page orientation: a wide table takes the headings and short text right above it along. */
export function orientedSections(blocks: Block[]): { landscape: boolean; blocks: Block[] }[] {
  const wide = new Set<number>()
  blocks.forEach((b, i) => {
    if (!isWideTable(b)) return
    wide.add(i)
    // Back to the nearest heading, over a short run of introduction.
    let j = i - 1
    while (j >= 0 && i - j <= 3 && blocks[j].kind === 'para') j--
    if (j >= 0 && blocks[j].kind === 'heading') { while (j >= 0 && blocks[j].kind === 'heading') j--; for (let k = j + 1; k < i; k++) wide.add(k) }
  })
  // What follows a wide table stays with it until the next heading, so a page never turns back for two lines.
  let open = false
  blocks.forEach((b, i) => { if (wide.has(i)) open = true; else if (b.kind === 'heading') open = false; else if (open) wide.add(i) })
  const out: { landscape: boolean; blocks: Block[] }[] = []
  blocks.forEach((b, i) => {
    const l = wide.has(i), cur = out[out.length - 1]
    if (cur && cur.landscape === l) cur.blocks.push(b)
    else out.push({ landscape: l, blocks: [b] })
  })
  return out
}

/** Cells that are figures (numbers, signed days, percentages, money, a dash) read from the right. */
const NUMERIC = /^(?:[+\-−]?\$?[\d,]+(?:\.\d+)?\s?%?|—|-|n\/a|done|)$/
export function numericColumns(t: Extract<Block, { kind: 'table' }>): boolean[] {
  return t.head.map((h, c) => {
    if (/^(#|id)$/i.test(plain(h)) && c === 0) return false
    const vals = t.rows.map(r => plain(r[c]))
    return vals.some(v => /\d/.test(v)) && vals.every(v => NUMERIC.test(v.trim()))
  })
}

/**
 * Column widths for a table `total` wide, from each column's longest word (min) and longest content (max):
 * columns get what they need, and the text columns share what is left. null when even the longest words
 * do not fit, so the caller can use a smaller size.
 */
export function columnWidths(min: number[], max: number[], total: number, numeric: boolean[] = []): number[] | null {
  const sum = (x: number[]) => x.reduce((t, v) => t + v, 0)
  if (sum(min) > total) return null
  if (sum(max) <= total) {
    // Room to spare: the widest column takes it, so figures stay close to their labels; a small table keeps its size.
    const slack = total - sum(max)
    const w = [...max]
    const text = max.map((m, i) => (numeric[i] ? 0 : m))
    const widest = text.indexOf(Math.max(...text))
    if (text[widest] > total * 0.18 || (max.length <= 2 && !numeric[widest])) w[widest] += slack
    else return max.map(v => v + slack * (v / sum(max)))
    return w
  }
  const room = total - sum(min), want = min.map((m, i) => max[i] - m)
  // Square roots keep one very long column from starving the others.
  const weight = want.map(v => Math.sqrt(Math.max(0, v)))
  const w = [...min]
  let left = room
  let open = want.map((v, i) => i).filter(i => want[i] > 0)
  while (left > 0.5 && open.length) {
    const t = sum(open.map(i => weight[i]))
    let used = 0
    for (const i of open) { const add = Math.min(want[i] - (w[i] - min[i]), (left * weight[i]) / t); w[i] += add; used += add }
    left -= used
    open = open.filter(i => want[i] - (w[i] - min[i]) > 0.5)
    if (used < 0.5) break
  }
  return w
}
