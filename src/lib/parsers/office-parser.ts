// A schedule kept in a Word document or a PowerPoint deck: a table of activities with dates, sometimes spread
// over pages or slides, sometimes only lines of text. The tables are read out of the file (a .docx or .pptx is
// a ZIP of XML) and given to the same reader that takes a spreadsheet, so the columns it knows are the same:
// activity ID, name, duration, start, finish, predecessors and the rest. A file with no usable table is read
// line by line, like a printed schedule.
//
// What comes out is what the file holds. A table without predecessors gives activities with dates and no logic,
// and the upload says so; nothing is invented.

import { DocxReadError, readZipEntry } from '@/lib/rag/docx'
import { parseSpreadsheet } from './excel-parser'
import { parsePdfText } from './pdf-parser'
import type { ParsedSchedule } from './types'
import { ExceptionCollector } from './exceptions'
import { parseDateCell, parseDurationDays, US_DATES } from './field-values'
import { matchHeader, type Field } from './sheet-header'

const MAX_SLIDES = 400
const MAX_TABLE_ROWS = 20_000
/** Every table is compared with those before it; no schedule is spread over this many, or over tables this wide. */
const MAX_TABLES = 5000, MAX_JOINED_COLS = 200
// All the slides of a deck together may unpack to this much; one Word body is already capped by the ZIP reader.
const MAX_DECK_XML_BYTES = 60 * 1024 * 1024

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
  if (e[0] === '#') {
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
  }
  return ENTITIES[e.toLowerCase()] ?? ''
})

/**
 * The outermost `<tag …>…</tag>` elements of `xml`, in order; an element of the same tag nested inside one stays
 * inside it. One pass over the text, whatever it holds: an element that is never closed gives nothing.
 */
function spans(xml: string, tag: string): [from: number, to: number][] {
  const out: [number, number][] = []
  const re = new RegExp(`<(/?)${tag}(?=[\\s>/])[^<>]*>`, 'g')
  let depth = 0, start = 0
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[1]) {
      if (depth > 0 && --depth === 0) out.push([start, m.index + m[0].length])
    } else if (!m[0].endsWith('/>')) {
      if (depth++ === 0) start = m.index
    }
  }
  return out
}
const elements = (xml: string, tag: string) => spans(xml, tag).map(([from, to]) => xml.slice(from, to))
/** What an element holds, without its own opening and closing tags. */
const inner = (el: string) => el.slice(el.indexOf('>') + 1, el.lastIndexOf('<'))

/** The text runs of one paragraph, in order; a tab mark becomes a tab when `tabs` is set. One pass. */
function runText(p: string, ns: 'w' | 'a', tabs: boolean): string {
  const re = new RegExp(`<${ns}:t(?=[\\s>/])[^<>]*>|</${ns}:t>|<${ns}:tab/>`, 'g')
  let out = '', from = -1
  for (let m = re.exec(p); m; m = re.exec(p)) {
    if (m[0][1] === '/') { if (from >= 0) { out += decode(p.slice(from, m.index)); from = -1 } }
    else if (m[0].endsWith(':tab/>')) { if (tabs && from < 0) out += '\t' }
    else if (!m[0].endsWith('/>') && from < 0) from = m.index + m[0].length
  }
  return out
}

/** The text of one table cell: its paragraphs joined by a space. `ns` is the XML prefix (w for Word, a for PowerPoint). */
function cellText(cell: string, ns: 'w' | 'a'): string {
  return elements(cell, `${ns}:p`).map(p => runText(p, ns, false)).join(' ').replace(/\s+/g, ' ').trim()
}

/** Every table in a Word body or a PowerPoint slide, as rows of cell text. A table inside a cell is a table of its own. */
export function ooxmlTables(xml: string, ns: 'w' | 'a', depth = 0, minRows = 2): string[][][] {
  const tables: string[][][] = []
  for (const t of elements(xml, `${ns}:tbl`)) {
    const rows: string[][] = [], nested: string[][][] = []
    for (const r of elements(inner(t), `${ns}:tr`)) {
      const cells: string[] = []
      for (const c of elements(inner(r), `${ns}:tc`)) {
        let body = inner(c)
        // A table inside this cell is read on its own, and its text is not this cell's text.
        const inside = spans(body, `${ns}:tbl`)
        if (inside.length) {
          if (depth < 4) for (const [from, to] of inside) for (const nt of ooxmlTables(body.slice(from, to), ns, depth + 1, minRows)) nested.push(nt)
          body = [...inside.map(([from], i) => body.slice(i ? inside[i - 1][1] : 0, from)), body.slice(inside[inside.length - 1][1])].join('')
        }
        cells.push(cellText(body, ns))
        // Word writes a cell merged across columns once, with its span; PowerPoint writes the covered cells itself.
        if (ns === 'w') {
          const at = body.indexOf('<w:gridSpan')
          const span = at < 0 ? 1 : Number(/w:val="(\d+)"/.exec(body.slice(at, at + 80))?.[1] ?? 1)
          for (let i = 1; i < Math.min(span, 64); i++) cells.push('')
        }
      }
      if (cells.some(Boolean)) rows.push(cells)
      if (rows.length > MAX_TABLE_ROWS) break
    }
    if (rows.length >= minRows) tables.push(rows)
    for (const n of nested) tables.push(n)
  }
  return tables
}

/** The plain lines of a slide or a document body, one per paragraph. */
function ooxmlLines(xml: string, ns: 'w' | 'a'): string[] {
  return elements(xml, `${ns}:p`).map(p => runText(p, ns, true)).filter(l => l.trim())
}

// Quoted whenever the text holds anything the spreadsheet reader could take for a column separator.
const csvCell = (v: string) => (/[",;\t\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
const toCsv = (rows: string[][]) => rows.map(r => r.map(csvCell).join(',')).join('\n')

const headerKey = (row: string[]) => row.map(c => c.toLowerCase()).join('\u0001')
const fieldsOf = (row: string[]) => row.map(c => matchHeader(c))
/** A schedule table names its activities and says when they are. */
const isScheduleHeader = (f: (Field | null)[]) => (f.includes('code') || f.includes('name')) && (['start', 'finish', 'duration'] as Field[]).filter(x => f.includes(x)).length >= 2

/** The rows of `next`, moved under the columns of `into`; a column `into` lacks is added to it. */
function appendByColumn(into: string[][], next: string[][]): void {
  const keyOf = (label: string, f: Field | null) => f ?? `"${label.toLowerCase()}"`
  const have = fieldsOf(into[0]), next0 = fieldsOf(next[0])
  const keys = into[0].map((c, i) => keyOf(c, have[i]))
  const target = next[0].map((c, i) => {
    const key = keyOf(c, next0[i])
    const at = keys.indexOf(key)
    if (at >= 0 || !c) return at
    keys.push(key)
    into[0].push(c)
    return keys.length - 1
  })
  for (const r of into) while (r.length < keys.length) r.push('')
  for (const r of next.slice(1)) {
    const row = keys.map(() => '')
    r.forEach((cell, i) => { if (target[i] >= 0) row[target[i]] = cell })
    into.push(row)
  }
}

/** True when a table without titles carries on the columns of `into`: its dates sit under the date columns. */
function continues(into: string[][], next: string[][]): boolean {
  const fields = fieldsOf(into[0])
  if (next[0].length !== into[0].length || next[0].filter(c => matchHeader(c)).length >= 2) return false
  const isDate = (c: string) => !!parseDateCell(c) || !!parseDateCell(c, { ...US_DATES, order: 'dmy' })
  const under = (fs: Field[], ok: (c: string) => boolean) => {
    const cells = fields.flatMap((f, i) => (f && fs.includes(f) ? next.map(r => r[i] ?? '') : [])).filter(Boolean)
    return cells.length ? cells.filter(ok).length / cells.length : null
  }
  const dates = under(['start', 'finish'], isDate), durations = under(['duration'], c => parseDurationDays(c) !== null)
  return dates !== null ? dates >= 0.6 && (durations ?? 1) >= 0.6 : fields.includes('duration') && !fields.includes('start') && !fields.includes('finish') && (durations ?? 0) >= 0.8
}

/**
 * A table that continues on the next page or slide. Tables with the same header are joined in the order they
 * appear, and so are schedule tables whose titles mean the same ("Start Date" for "Start", other column order) and
 * the rows of a table without titles that directly follows a schedule table and fits its columns. A table that
 * repeats activities already listed (a look-ahead, a milestone extract) stays on its own.
 */
export function joinContinuedTables(tables: string[][][]): string[][][] {
  const joined: string[][][] = [], byHeader = new Map<string, string[][]>()
  let last: string[][] | null = null
  if (tables.length > MAX_TABLES) throw new Error(`This document has more than ${MAX_TABLES.toLocaleString('en-US')} tables, so its schedule cannot be read. Upload the schedule as a spreadsheet.`)
  for (const t of tables) {
    const key = headerKey(t[0])
    const first = byHeader.get(key)
    if (first) {
      // The first table may have gained columns since; the titles still say where each cell goes.
      if (first[0].length === t[0].length) { for (const r of t.slice(1)) first.push([...r]) } else appendByColumn(first, t)
      last = first
      continue
    }
    if (last && isScheduleHeader(fieldsOf(last[0])) && continues(last, t)) { for (const r of t) last.push([...r]); continue }
    const fields = fieldsOf(t[0])
    if (isScheduleHeader(fields) && t.length > 1) {
      const into: string[][] | undefined = joined.find(j => {
        if (j[0].length + t[0].length > MAX_JOINED_COLS) return false
        const mine = fieldsOf(j[0])
        if (!isScheduleHeader(mine) || mine.includes('code') !== fields.includes('code')) return false
        const id: Field = mine.includes('code') ? 'code' : 'name'
        const listed = new Set(j.slice(1).map(r => (r[mine.indexOf(id)] ?? '').toLowerCase()))
        const ids = t.slice(1).map(r => (r[fields.indexOf(id)] ?? '').toLowerCase()).filter(Boolean)
        return (['start', 'finish', 'duration'] as Field[]).filter(x => mine.includes(x) && fields.includes(x)).length >= 2 && ids.filter(x => listed.has(x)).length <= ids.length * 0.2
      })
      if (into) { appendByColumn(into, t); last = into; continue }
    }
    const copy = t.map(r => [...r])
    byHeader.set(key, copy)
    joined.push(copy)
    last = copy
  }
  return joined.filter(t => t.length >= 2)
}

function readParts(data: Buffer, kind: 'docx' | 'pptx'): { tables: string[][][]; lines: string[] } {
  if (kind === 'docx') {
    const xml = readZipEntry(data, 'word/document.xml')
    if (!xml) throw new DocxReadError('This file is not a Word .docx document.')
    const text = xml.toString('utf8')
    return { tables: ooxmlTables(text, 'w', 0, 1), lines: ooxmlLines(text, 'w') }
  }
  const tables: string[][][] = [], lines: string[] = []
  let found = 0, total = 0
  for (let n = 1; n <= MAX_SLIDES; n++) {
    const xml = readZipEntry(data, `ppt/slides/slide${n}.xml`)
    // Slides are numbered from 1; a deck can skip a number after a slide is deleted, so a few misses are allowed.
    if (!xml) { if (n - found > 20) break; continue }
    found = n
    total += xml.length
    if (total > MAX_DECK_XML_BYTES) throw new DocxReadError('This .docx document is too large to read.')
    const text = xml.toString('utf8')
    for (const t of ooxmlTables(text, 'a', 0, 1)) tables.push(t)
    for (const l of ooxmlLines(text, 'a')) lines.push(l)
  }
  if (!found) throw new DocxReadError('This file is not a PowerPoint .pptx presentation.')
  return { tables, lines }
}

/** The tables of a Word document or a PowerPoint deck, continued tables joined (for the cost and resource readers). */
export const officeTables = (data: Buffer, kind: 'docx' | 'pptx'): string[][][] => joinContinuedTables(readParts(data, kind).tables)

/** Reads a schedule from a Word document or a PowerPoint deck. */
export async function parseOfficeDocument(data: Buffer, fileName: string, scheduleId: string, kind: 'docx' | 'pptx'): Promise<ParsedSchedule> {
  const what = kind === 'docx' ? 'Word document' : 'PowerPoint deck'
  let parts: { tables: string[][][]; lines: string[] }
  try { parts = readParts(data, kind) } catch (err) {
    if (err instanceof DocxReadError) throw new Error(err.message.replace(/\.docx/g, kind === 'docx' ? '.docx' : '.pptx'))
    throw new Error(`This ${what} could not be read. It may be damaged; save it again and upload it.`)
  }
  // Each table is offered to the spreadsheet reader; the one that gives the most activities is the schedule.
  let best: ParsedSchedule | null = null, bestTable: string[][] | null = null
  const read: { table: string[][]; dated: number }[] = []
  for (const table of joinContinuedTables(parts.tables)) {
    try {
      const parsed = await parseSpreadsheet(Buffer.from(toCsv(table), 'utf8'), fileName.replace(/\.[a-z0-9]+$/i, '.csv'), scheduleId)
      read.push({ table, dated: parsed.activities.filter(a => a.earlyStart || a.earlyFinish || a.duration > 0).length })
      if (!best || parsed.activities.length > best.activities.length) { best = parsed; bestTable = table }
    } catch { /* not a schedule table: a title block, a legend, a sign-off table */ }
  }
  const sourceType = kind === 'docx' ? 'word' as const : 'powerpoint' as const
  if (best && best.activities.length) {
    // Another table with activities in it that could not be joined: say what was left out.
    const unused = read.filter(r => r.table !== bestTable && r.dated > 0)
    const rowsOf = (n: number) => `${n.toLocaleString('en-US')} row${n === 1 ? '' : 's'}`
    const firstRow = (t: string[][]) => t[1].filter(Boolean).slice(0, 4).join(' | ')
    const ex = new ExceptionCollector('import', best.exceptions?.format ?? 'csv')
    for (const u of unused) ex.add({ severity: 'loss', entity: 'activity', field: 'Tables not imported', disposition: 'dropped', count: u.table.length - 1, example: firstRow(u.table), message: 'A table with activity rows was not imported; it has other columns or repeats activities of the table that was read' })
    const lost = unused.length ? [`${unused.length === 1 ? 'Another table' : `${unused.length} other tables`} in this ${what} ${unused.length === 1 ? 'was' : 'were'} NOT imported: ${unused.slice(0, 3).map(u => `${rowsOf(u.table.length - 1)} starting "${firstRow(u.table)}"`).join('; ')}. Give all schedule tables the same columns, or upload a spreadsheet.`] : []
    return {
      ...best, sourceType, exceptions: { direction: 'import', format: ex.format, records: [...ex.report().records, ...(best.exceptions?.records ?? [])] },
      warnings: [`Read from the schedule table in this ${what}. Only what the table holds was imported.`, ...lost, ...best.warnings],
    }
  }
  // No table the reader understands: read the text line by line, as for a printed schedule.
  const text = parts.lines.join('\n')
  if (!text.trim()) throw new Error(`This ${what} has no text to read (its schedule may be a picture). Export the schedule from the scheduling tool, or upload it as a PDF or a spreadsheet.`)
  const fromText = parsePdfText(text, scheduleId)
  if (!fromText.activities.length) {
    throw new Error(`No schedule was found in this ${what}: it needs a table (or lines) with activity names and dates. Export the schedule from the scheduling tool, or upload it as a spreadsheet.`)
  }
  return { ...fromText, sourceType, warnings: [`No schedule table was found in this ${what}, so its lines of text were read for activities and dates. Check the result against the original.`, ...fromText.warnings] }
}
