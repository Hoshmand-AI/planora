// PDF schedule reader. A printed schedule has no table in it, only text in reading order: cells run together with
// single spaces, long names and even dates wrap onto several lines. Rows are put back together from what every
// schedule row has (an activity ID or a name, then its dates), and everything read this way is reported as a
// reading of a print, not as data.

import type { Activity } from '@/lib/db'
import { makeActivity, round2, type ParsedSchedule } from './types'
import { ExceptionCollector } from './exceptions'
import { lacksDataDate, noteMissingDataDate, MAX_SHEET_ROWS } from './excel-parser'
import { agreedDataDate, findDataDates, parseDateCell, parseNumber, readDateStyle, readDuration, weekdaysInclusive, farFromSpan, US_DATES, type DateStyle } from './field-values'
import { spanCheck, type Span } from './span-check'
import { matchHeader, type Field } from './sheet-header'
import { storableText } from './text-decode'
import { fmtDate } from '@/lib/format'

/** Text of one PDF page (1-based page number). */
export interface PdfPageText { page: number; text: string }

/** A PDF that can't be read: encrypted, damaged, or not a PDF at all. */
export class PdfReadError extends Error {}

/**
 * Extracts the text layer of a PDF, page by page. Works with pdf-parse v2 (PDFParse class) and the
 * v1 function export. Scanned PDFs (images only) come back with empty pages; callers decide what
 * to do with them.
 */
export async function extractPdfText(buffer: Buffer): Promise<{ pages: PdfPageText[]; text: string }> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('pdf-parse')
    if (typeof mod?.PDFParse === 'function') {
      const parser = new mod.PDFParse({ data: new Uint8Array(buffer) })
      try {
        const res = await parser.getText({ pageJoiner: '' }) as { pages: { num: number; text: string }[]; text: string }
        const pages = res.pages.map(p => ({ page: p.num, text: p.text || '' }))
        return { pages, text: pages.map(p => p.text).join('\n') }
      } finally {
        await parser.destroy?.().catch?.(() => {})
      }
    }
    const fn = typeof mod === 'function' ? mod : mod?.default
    const pages: PdfPageText[] = []
    const data = await fn(buffer, {
      pagerender: async (pageData: { pageIndex: number; getTextContent: () => Promise<{ items: { str: string; hasEOL?: boolean }[] }> }) => {
        const c = await pageData.getTextContent()
        const text = c.items.map(i => i.str + (i.hasEOL ? '\n' : '')).join('')
        pages.push({ page: pageData.pageIndex + 1, text })
        return text
      },
    })
    return { pages: pages.length ? pages.sort((a, b) => a.page - b.page) : [{ page: 1, text: String(data.text || '') }], text: String(data.text || '') }
  } catch (err) {
    if (err instanceof PdfReadError) throw err
    const name = (err as Error)?.name || ''
    // Damaged / not-a-PDF errors from pdf.js; anything else (e.g. the library failing to load) propagates.
    if (!/InvalidPDF|FormatError|Password|UnknownError/i.test(name) && !/password|invalid pdf|pdf header/i.test((err as Error)?.message || '')) throw err
    if (/Password/i.test(name) || /password/i.test((err as Error)?.message || '')) throw new PdfReadError('This PDF is password-protected. Remove the password (or print it to a new PDF) and upload it again.')
    throw new PdfReadError('This file could not be read as a PDF. It may be damaged; try exporting it to PDF again.')
  }
}

export async function parsePDF(buffer: Buffer, scheduleId: string): Promise<ParsedSchedule> {
  const { text } = await extractPdfText(buffer)
  return parsePdfText(text, scheduleId)
}

/** Dates as printed by P6 (02-Nov-26), MS Project (Mon 11/2/26) and others (2026-11-02, 02.11.2026). */
const DATE = '(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}|\\d{1,2}\\.\\d{1,2}\\.\\d{4}|\\d{1,2}-[A-Za-z]{3}-\\d{2,4}|\\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \\d{4})'
/** A date with the weekday before it and P6's marks after it: "A" is an actual date, "*" a constrained one. */
const DATED = new RegExp(`(?<![\\w/.-])(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\\.? )?(${DATE})(?![\\w/-])(\\*? ?A(?![\\w-])|\\*)?`, 'g')

/** The same without the `g` flag: a shared global pattern remembers where the last test stopped. */
const HAS_DATE = new RegExp(DATED.source)

/** What a printed column holds: a field, a number that is not read, or a text that is not read. */
type Column = Field | 'otherNumber' | 'otherText'
/** Days are what a printed number is read as, so only a title in days is recognised: "Dur (d)", "Duration Days". */
const IN_DAYS = '(?: ?\\(?(?:work(?:ing)? ?)?(?:days?|wd|d)\\)?)?'
/**
 * Column titles as printed, longest first. They cover the spreadsheet titles in sheet-header.ts, except the
 * abbreviations that are also words (AS, ES): a title that is missed here moves numbers into the wrong field.
 */
const TITLES: [string, Column][] = [
  ['(?:activity |physical |duration )?(?:%|pct|percent) comp(?:lete)?', 'pct'], ['progress', 'pct'],
  ['(?:at completion|actual|act|baseline|bl\\d?|bl project) dur(?:ation)?' + IN_DAYS, 'otherNumber'], ['free (?:float|slack)' + IN_DAYS, 'freeFloat'], ['(?:total )?(?:float|slack)' + IN_DAYS, 'totalFloat'],
  ['rem(?:aining)?\\.? dur(?:ation)?' + IN_DAYS, 'remaining'], ['(?:orig(?:inal)?\\.? |planned |target )?dur(?:ation)?\\.?' + IN_DAYS, 'duration'], ['od', 'duration'], ['rd', 'remaining'], ['tf', 'totalFloat'], ['ff', 'freeFloat'],
  ['calendar days', 'otherNumber'], ['(?:work(?:ing)? )?days', 'duration'],
  ['(?:bl|baseline|target)(?: project)?\\d? start', 'baselineStart'], ['(?:bl|baseline|target)(?: project)?\\d? finish', 'baselineFinish'], ['act(?:ual)? start', 'actualStart'], ['act(?:ual)? finish', 'actualFinish'],
  ['late start', 'lateStart'], ['late finish', 'lateFinish'], ['(?:early |planned |scheduled )?start(?: date)?', 'start'], ['(?:early |planned |scheduled )?finish(?: date)?', 'finish'], ['begin', 'start'], ['end(?: date)?', 'finish'],
  ['(?:activity|task|act) type', 'otherText'], ['(?:activity|task) status', 'otherText'], ['(?:activity|task|act)\\.? (?:id|code|number|no)\\.?', 'code'], ['id', 'code'],
  ['(?:activity|task|act) name', 'name'], ['(?:activity |task )?description', 'name'], ['activity', 'name'], ['task', 'name'], ['name', 'name'],
  ['pred(?:ecessor)?s?(?: details)?', 'preds'], ['succ(?:essor)?s?(?: details)?', 'succs'], ['calendar(?: name)?', 'calendar'], ['resource(?: name| id)?s?', 'resource'], ['wbs(?: code| name)?', 'wbs'],
  ['(?:primary )?constraint(?: type)?', 'otherText'], ['critical', 'otherText'], ['type', 'otherText'], ['status', 'otherText'], ['budgeted (?:labor )?units', 'otherNumber'],
]
const TITLE = new RegExp(`(?<![\\w%])(?:${TITLES.map(([p]) => `(${p})`).join('|')})(?![\\w])`, 'gi')
const NUMBER_FIELDS: Column[] = ['duration', 'remaining', 'pct', 'totalFloat', 'freeFloat', 'otherNumber']
const DATE_COLUMNS: Column[] = ['start', 'finish', 'baselineStart', 'baselineFinish', 'actualStart', 'actualFinish', 'lateStart', 'lateFinish']

const UNIT = '(?:days?|dys?|d|hours?|hrs?|h|weeks?|wks?|w|months?|mons?|mo|e(?:days?|d|weeks?|wks?|w|hrs?|h))'
/** One number with nothing but its unit or percent sign around it, at the end (or the start) of the text. */
const LAST_NUMBER = new RegExp(`(?:^|\\s)([+-]?\\d[\\d.,]*(?: ?${UNIT}\\??| ?%)?)$`, 'i')
const FIRST_NUMBER = new RegExp(`^\\s*([+-]?\\d[\\d.,]*(?: ?${UNIT}\\??| ?%)?)(?=\\s|$)`, 'i')

/** "CIV-10100" → "A-9": the IDs of one schedule share a few patterns, words that start a wrapped line do not. */
const family = (s: string) => s.replace(/[A-Z]+/g, 'A').replace(/\d+/g, '9')
const firstToken = (line: string) => /^\S+/.exec(line)?.[0] ?? ''
const idLike = (t: string) => t.length >= 2 && t.length <= 30 && /\d/.test(t) && /[A-Z]/.test(t) && /^[A-Z0-9][A-Z0-9._/#-]*$/.test(t) && !new RegExp(`^${DATE}$`).test(t) && !new RegExp(`^\\d+${UNIT}$`, 'i').test(t)
/** Words that introduce a date which is not an activity's: a run date, a data date, a page footer;
 * or a bullet, as in the page title "All activities \u00b7 03/02/2026 \u2013 11/20/2026" */
const NOT_A_ROW = /[\u00b7\u2022]\s*$|(?:date|printed|run|as of|page|revision|rev\.?|issued|updated?|layout|filter|project (?:start|finish)|must finish by)[\s:\u00b7\u2022|\u2013\u2014-]*$/i

/** Puts back together a date or an ID that a narrow column broke at its hyphens ("02-\nNov-\n26", "CIV-\n10100"). */
function mendBreaks(text: string): string {
  return text
    .replace(/(?<![\w-])(\d{1,2})-\s{0,8}(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\s{0,8}(\d{4}|\d{2})(?!\w)/g, '$1-$2-$3')
    .replace(/(?<![\w-])(\d{4})-\s{0,8}(\d{2})-\s{0,8}(\d{2})(?![\w-])/g, '$1-$2-$3')
    .replace(/(^|\n)([A-Z][A-Z0-9]{0,11}-)[ \t]{0,8}\n[ \t]{0,8}(\d+)(?=\s)/g, '$1$2$3')
}

const isField = (c: Column): c is Field => c !== 'otherNumber' && c !== 'otherText'

/** The printed column order, from the longest run of column titles in the text. */
function printedColumns(text: string): Column[] {
  const flat = text.replace(/\s+/g, ' ').slice(0, 200_000)
  let best: Column[] = [], run: Column[] = [], end = -1
  for (const m of flat.matchAll(TITLE)) {
    const field = TITLES[m.slice(1).findIndex(g => g !== undefined)][1]
    if (m.index > end + 3) run = []
    run.push(field)
    end = m.index + m[0].length
    if (run.length > best.length) best = [...run]
  }
  return best.includes('start') && best.includes('finish') && best.length >= (best.includes('name') ? 3 : 4) ? best : []
}

/** `band`: the ID is a WBS code, not an activity's. `minor`: the ID looks like few others, so the row is checked further. */
interface TextRow { id: string; text: string; band?: boolean; minor?: boolean }

/** What a row may hold before its first date: a longer text is prose that only starts like a row. */
const MAX_NAME_TEXT = 300
/** Room left in a row that has no date yet for one more line of its name. */
const fits = (row: TextRow, line: string) => { const at = line.search(HAS_DATE); return row.text.length + (at < 0 ? line.length : at) <= MAX_NAME_TEXT }
/** Marks, numbers or a date that continue a row after its first date. */
const goesOn = (line: string) => /^(?:A\b|\*|[+-]?\d[\d.,]*(?:\s|%|$))/.test(line) || line.search(HAS_DATE) === 0

/** How many numbers and dates a row has, for comparing it with the other rows of the table. */
interface Shape { before: number; dates: number; after: number }
const mostCommon = (values: number[]) => { const n = new Map<number, number>(); for (const v of values) n.set(v, (n.get(v) ?? 0) + 1); return [...n].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0 }

/**
 * Which first words are activity IDs. The IDs of the table are the largest family whose rows carry dates and numbers;
 * another family belongs to it when its rows have the same shape, and holds WBS bands when its rows have dates but no
 * numbers where the activities have them. Single rows with an unusual ID ("NTP-1" among A1000s) are judged one by one.
 */
function idFamilies(lines: string[]): { ids: Set<string>; bands: Set<string>; isId: (id: string, at: number) => boolean; judge: (at: number) => 'row' | 'band' | 'missed' | null } {
  const starts: { at: number; row: TextRow }[] = []
  for (const [at, line] of lines.entries()) {
    const t = firstToken(line), cur = starts[starts.length - 1]?.row
    if (idLike(t)) starts.push({ at, row: { id: t, text: line.slice(t.length).trim() } })
    else if (cur && (HAS_DATE.test(cur.text) ? goesOn(line) : fits(cur, line))) cur.text += ` ${line}`
  }
  // "B2" and "P50" are of one family with A1000 but not written like it: among many IDs, such a row is judged by its shape.
  const lengths = new Map<string, number>(), sizes = new Map<string, number>()
  for (const id of new Set(starts.map(s => s.row.id))) { const x = id.replace(/\d/g, '9').replace(/[A-Z]/g, 'A'); lengths.set(x, (lengths.get(x) ?? 0) + 1); sizes.set(family(id), (sizes.get(family(id)) ?? 0) + 1) }
  const usualId = (id: string) => lengths.get(id.replace(/\d/g, '9').replace(/[A-Z]/g, 'A'))! >= sizes.get(family(id))! * 0.1
  /** "P50 / P80 ... Data date 03/02/2026": the only date is a label's, not the row's. */
  const labelled = (at: number) => { const r = read.get(at); return !!r?.dates.length && NOT_A_ROW.test(r.name) }
  const read = new Map<number, PrintedRow>()
  const families = new Map<string, { ids: Set<string>; rows: PrintedRow[] }>()
  for (const { at, row } of starts) {
    const f = families.get(family(row.id)) ?? families.set(family(row.id), { ids: new Set(), rows: [] }).get(family(row.id))!
    f.ids.add(row.id)
    const r = readRow(row)
    if (r && r.name.length <= MAX_NAME_TEXT) { read.set(at, r); if (r.dates.length) f.rows.push(r) }
  }
  const all = [...families]
  const shapeOf = (r: PrintedRow): Shape => ({ before: r.numbers.length, dates: r.dates.length, after: r.after.length })
  const weight = ([, f]: (typeof all)[number]) => new Set(f.rows.filter(r => r.numbers.length + r.after.length).map(r => r.id)).size * 4 + new Set(f.rows.map(r => r.id)).size
  const main = [...all].sort((a, b) => weight(b) - weight(a) || b[1].ids.size - a[1].ids.size)[0]
  if (!main || !main[1].rows.length) {
    // No row with an ID has a date: a table of durations, or no table at all.
    const most = Math.max(0, ...all.map(([, f]) => f.ids.size))
    return { ids: new Set(all.filter(([, f]) => f.ids.size >= Math.max(1, most * 0.1)).map(([f]) => f)), bands: new Set(), isId: () => true, judge: () => null }
  }
  const shapes = main[1].rows.map(shapeOf)
  const usual: Shape = { before: mostCommon(shapes.map(x => x.before)), dates: mostCommon(shapes.map(x => x.dates)), after: mostCommon(shapes.map(x => x.after)) }
  const numbered = usual.before + usual.after > 0
  const judgeRow = (r: PrintedRow): 'row' | 'band' | 'missed' => {
    const x = shapeOf(r)
    if (!x.dates) return 'row' // a name and a duration with its unit
    // A milestone can print one of its two dates. How many numbers is not compared: a name may end in one ("Package 12").
    const dated = x.dates === usual.dates || (x.dates === 1 && usual.after > 0)
    if (dated && x.before >= Math.min(1, usual.before) && x.after >= Math.min(1, usual.after)) return 'row'
    return numbered && x.dates === usual.dates && (usual.before && !x.before || usual.after && !x.after) && /[._/-]/.test(r.id) ? 'band' : 'missed'
  }
  const ids = new Set([main[0]]), bands = new Set<string>()
  for (const [name, f] of all) {
    if (name === main[0] || f.ids.size < Math.max(2, main[1].ids.size * 0.1) || f.rows.length < 2) continue
    const verdicts = f.rows.map(judgeRow)
    if (verdicts.filter(v => v === 'row').length * 2 >= verdicts.length) ids.add(name)
    else if (verdicts.filter(v => v === 'band').length * 2 > verdicts.length) bands.add(name)
  }
  const judge = (at: number) => {
    const r = read.get(at)
    if (!r || !/[A-Za-z]{2}/.test(r.name) || r.name.length > 150 || NOT_A_ROW.test(r.name)) return null
    return judgeRow(r)
  }
  return { ids, bands, isId: (id, at) => usualId(id) && !labelled(at), judge }
}

/** Lines joined into rows: a row starts at its activity ID and takes in the lines its name and dates wrapped onto. */
function printedRows(text: string): { rows: TextRow[]; missed: string[] } {
  const lines = mendBreaks(text).split('\n').map(l => l.replace(/[\s\u00a0]+/g, ' ').trim()).filter(Boolean).map(l => l.slice(0, 2000))
  const { ids, bands, isId, judge } = idFamilies(lines)
  const has = (s: string) => HAS_DATE.test(s)
  // MS Project prints its row number as the ID, and some layouts a row number before the activity ID.
  const numbered = lines.filter(l => /^\d{1,6} (?!%)\S*[A-Za-z]/.test(l) && !new RegExp(`^\\d+ ${UNIT}\\b`, 'i').test(l) && has(l))
  const dated = lines.filter(has).length
  const rowNumbers = !ids.size && numbered.length >= 2 && numbered.length >= dated * 0.6
  const rows: TextRow[] = [], missed: string[] = []
  let cur: TextRow | null = null
  const start = (row: TextRow) => { cur = row; rows.push(row) }
  lines.forEach((whole, at) => {
    let line = whole
    const open = cur as TextRow | null
    // "12 A1010 Excavate": the row number is not the activity ID.
    const second = /^\d{1,6} (\S+) /.exec(line)?.[1]
    if (ids.size && second && idLike(second) && ids.has(family(second))) line = line.slice(line.indexOf(' ') + 1)
    const t = firstToken(line), rest = line.slice(t.length).trim()
    if (ids.size && idLike(t)) {
      if (ids.has(family(t)) && isId(t, at)) return start({ id: t, text: rest })
      if (bands.has(family(t))) return start({ id: t, text: rest, band: true })
      // An unusual ID while the row above still waits for its dates is a word of that row's name.
      const verdict = open?.id && !has(open.text) && fits(open, line) ? null : judge(at)
      if (verdict === 'row') return start({ id: t, text: rest, minor: true })
      if (verdict === 'band') return start({ id: t, text: rest, band: true })
      if (verdict === 'missed' && rows.some(r => r.id)) { missed.push(line.slice(0, 80)); cur = null; return }
    } else if (rowNumbers && /^\d{1,6} \S*[A-Za-z]/.test(line)) return start({ id: t, text: rest })
    // The rest of a row: a name that wrapped before its dates, or the marks and numbers printed after them.
    if (open?.id && (has(open.text) ? goesOn(line) : fits(open, line))) { open.text += ` ${line}`; return }
    start({ id: '', text: line })
  })
  return { rows, missed }
}

/** Numbers standing alone at the end of `left`, right to left peeled off; what remains is the name. */
function trailingNumbers(left: string): { name: string; numbers: string[] } {
  const numbers: string[] = []
  let name = left.trim()
  for (let m = LAST_NUMBER.exec(name); m && numbers.length < 8; m = LAST_NUMBER.exec(name)) { numbers.unshift(m[1]); name = name.slice(0, m.index).trim() }
  return { name, numbers }
}
function leadingNumbers(right: string): string[] {
  const out: string[] = []
  let rest = right
  for (let m = FIRST_NUMBER.exec(rest); m && out.length < 8; m = FIRST_NUMBER.exec(rest)) { out.push(m[1]); rest = rest.slice(m[0].length) }
  return out
}

interface PrintedRow { id: string; band?: boolean; minor?: boolean; name: string; numbers: string[]; dates: { text: string; actual: boolean }[]; after: string[] }

function readRow(row: TextRow): PrintedRow | null {
  const found = [...row.text.matchAll(DATED)]
  if (!found.length) {
    // An undated activity: its ID, a name and a duration with a unit.
    const { name, numbers } = trailingNumbers(row.text)
    const timed = numbers.some(n => /[a-z]/i.test(n))
    return row.id && timed && /[A-Za-z]{2}/.test(name) ? { id: row.id, minor: row.minor, name, numbers, dates: [], after: [] } : null
  }
  const left = row.text.slice(0, found[0].index).trim()
  const last = found[found.length - 1]
  const right = row.text.slice(last.index + last[0].length)
  const { name, numbers } = trailingNumbers(left)
  if (!row.id) {
    // Without an ID, a sentence that mentions a date must not become an activity.
    if (!/[A-Za-z]{2}/.test(name) || name.length > 150 || NOT_A_ROW.test(name)) return null
    if (found.length < 2 && !numbers.length) return null
    if ((right.match(/[A-Za-z]{3,}/g) ?? []).length > 6) return null
    const between = found.slice(1).map((d, i) => row.text.slice(found[i].index + found[i][0].length, d.index)).join(' ')
    if (/[A-Za-z]{2,}/.test(between)) return null
  }
  return { id: row.id, band: row.band, minor: row.minor, name, numbers, dates: found.map(d => ({ text: d[1], actual: /A$/.test(d[2] ?? '') })), after: leadingNumbers(right) }
}

const DAY_FIRST: DateStyle = { order: 'dmy', dots: 'dmy' }
/** Work days (Monday to Friday) and calendar days between a row's first two dates. */
function spanOf(r: PrintedRow, style: DateStyle): { work: number; all: number } | null {
  const [a, b] = [r.dates[0], r.dates[1]].map(d => (d ? parseFlexDate(d.text, style) : null))
  return a && b && b >= a ? { work: weekdaysInclusive(a, b), all: Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1 } : null
}
/** The first of the last `cells` numbers before the dates that is not a percentage: the duration, when a row has that many cells. */
const durationAt = (r: PrintedRow, cells: number) => (cells && r.numbers.length >= cells ? r.numbers.slice(-cells).find(n => !n.includes('%')) : undefined)

/**
 * How many numbers stand between the name and the dates when no titles say so. A name can end in a number
 * ("Pour Level 2"), so the count of numbers alone misleads: the right count is the one whose durations fit the rows'
 * own dates. `usual` is what most rows have; it stays unless another count fits clearly better.
 */
function cellsBeforeDates(all: PrintedRow[], usual: number, style: DateStyle): { cells: number; score: number } {
  const rows = all.slice(0, 2000) // plenty to tell
  const most = Math.max(0, ...rows.map(r => r.numbers.length))
  const spans = rows.map(r => (r.numbers.length ? spanOf(r, style) : null))
  const scores = Array.from({ length: most + 1 }, (_, cells) => rows.reduce((n, r, i) => {
    const span = spans[i], days = readDuration(durationAt(r, cells) ?? null)?.days
    if (!span || days === undefined) return n
    const off = Math.min(Math.abs(span.work - days), Math.abs(span.all - days))
    return n + (off < 1 ? 4 : off <= Math.max(1, days * 0.1) ? 2 : farFromSpan(days, span.work, span.all) ? 0 : 1)
  }, 0))
  const score = Math.max(...scores)
  // Nothing fits, and other rows have no number at all: the numbers are the ends of names.
  const compared = spans.filter(Boolean).length
  if (compared && score < compared && rows.filter(r => !r.numbers.length && r.dates.length > 1).length >= rows.length / 3) return { cells: 0, score }
  return { cells: score > scores[usual] * 1.1 ? scores.lastIndexOf(score) : usual, score }
}

/** The heuristic reader behind parsePDF, on the PDF's text layer. No activities when the text holds no schedule rows. */
export function parsePdfText(input: string, scheduleId: string): ParsedSchedule {
  const text = storableText(input).replace(/\r\n?/g, '\n')
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  const isTitles = (l: string) => { const rest = l.replace(TITLE, ' ').replace(/[^A-Za-z]/g, ''); return !!matchHeader(l) || rest.length < l.replace(/[^A-Za-z]/g, '').length * 0.4 }
  const projectName = lines.find(l => !isTitles(l) && /[A-Za-z]/.test(l))?.replace(/\s+/g, ' ').slice(0, 200) || 'Imported PDF Schedule'
  const columns = printedColumns(text)
  const printed = printedRows(text)
  const read = printed.rows.map(readRow).filter((r): r is PrintedRow => !!r)
  const withIds = read.some(r => r.id && !r.band)

  const ex = new ExceptionCollector('import', 'pdf')
  const alerts: string[] = [], notes: string[] = []
  const kept = read.slice(0, MAX_SHEET_ROWS), cut = read.length - kept.length
  if (cut > 0) {
    alerts.push(`This PDF has more than ${MAX_SHEET_ROWS.toLocaleString('en-US')} rows: the last ${cut.toLocaleString('en-US')} were NOT imported. Upload the P6 (.xer) or MS Project (.xml) file instead.`)
    ex.add({ severity: 'loss', entity: 'activity', field: 'Rows beyond the limit', disposition: 'dropped', count: cut, message: 'Rows past the reader\'s limit were not imported' })
  }

  /* columns: by the printed titles when a row has as many values as there are titles, else by the usual order */
  const dateCols = columns.filter(c => DATE_COLUMNS.includes(c))
  const firstDate = columns.findIndex(c => DATE_COLUMNS.includes(c)), lastDate = columns.length - 1 - [...columns].reverse().findIndex(c => DATE_COLUMNS.includes(c))
  const leftCols = columns.slice(Math.max(0, columns.indexOf('name') + 1), Math.max(0, firstDate)).filter(c => NUMBER_FIELDS.includes(c))
  const rightAll = columns.slice(lastDate + 1)
  // Numbers can only be told apart up to the first text column ("Predecessors: 4" is not float).
  const firstText = rightAll.findIndex(c => !NUMBER_FIELDS.includes(c))
  const rightCols = firstText < 0 ? rightAll : rightAll.slice(0, firstText)
  // How many numbers most rows have before their dates: a name that ends in a number ("Dig level 2") has one more.
  const counts = new Map<number, number>()
  const work = kept.filter(r => !r.band && (r.id || !withIds))
  for (const r of work) counts.set(r.numbers.length, (counts.get(r.numbers.length) ?? 0) + 1)
  const usual = [...counts].filter(([n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0
  // Titles that run from the name straight to the dates say that there is no number between them.
  const titled = leftCols.length > 0 || columns.includes('name')
  const cellsFor = (s: DateStyle) => (titled ? { cells: leftCols.length, score: 0 } : cellsBeforeDates(work, usual, s))
  const [us, dayFirst] = [cellsFor(US_DATES), cellsFor(DAY_FIRST)]
  const guess = (dayFirst.score > us.score ? dayFirst : us).cells
  const durationText = (r: PrintedRow) => {
    const at = leftCols.indexOf('duration')
    return (titled ? (at >= 0 && r.numbers.length >= leftCols.length ? r.numbers[r.numbers.length - leftCols.length + at] : r.numbers[0]) : durationAt(r, guess) ?? r.numbers[0]) ?? null
  }

  const dataDateTexts = findDataDates(lines.map(l => [l]))
  const { style, note: dateNote } = readDateStyle([
    ...kept.filter(r => !r.band).map(r => ({ texts: r.dates.map(d => slashed(d.text)), start: slashed(r.dates[0]?.text), finish: slashed(r.dates[1]?.text), days: readDuration(durationText(r))?.days ?? null })),
    { texts: dataDateTexts.map(d => (typeof d.value === 'string' ? slashed(d.value) : null)), title: true },
  ])
  if (dateNote) { alerts.push(dateNote); ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Date order', disposition: 'converted', count: kept.length, message: dateNote }) }

  const want = cellsFor(style).cells
  const activities: Activity[] = []
  const spans: Span[] = [], dropped: string[] = []
  let band = '', bands = 0
  const bandNames: string[] = [], unnumbered: string[] = [], spanned: string[] = [], unread: string[] = [], unnamed: string[] = []
  let floats = 0
  /** A row whose dates sum up the activities printed below it: a band titled "L1 Structure", say, with rolled-up values. */
  const sumsUp = (at: number): boolean => {
    const span = (r: PrintedRow) => { const d = r.dates.map(x => parseFlexDate(x.text, style)); return [d[0] ?? '', d[1] ?? d[0] ?? ''] }
    const [s, f] = span(kept[at])
    let min = '', max = ''
    const spans = new Set<string>()
    for (let k = at + 1; s && f && k < Math.min(kept.length, at + 2000); k++) {
      if (!kept[k].id || kept[k].band || kept[k].minor) continue
      const [a, b] = span(kept[k])
      if (!a || !b) continue
      if (a < s || b > f) return false
      spans.add(`${a} ${b}`)
      if (!min || a < min) min = a
      if (b > max) max = b
      if (spans.size >= 2 && min === s && max === f) return true
    }
    return false
  }
  for (const [at, r] of kept.entries()) {
    if (r.band || (r.minor && sumsUp(at))) {
      band = [r.id, r.name, ...(r.band ? r.numbers : [])].join(' ').trim()
      bands++
      bandNames.push(band)
      continue
    }
    // A full cell touches the next one: "Completion0" is the end of the name and the first number.
    const glued = r.numbers.length === want - 1 ? /^(.*[a-z]{3,})(\d{1,4})$/.exec(r.name) : null
    if (glued) { r.name = glued[1]; r.numbers.unshift(glued[2]) }
    // Numbers beyond the printed columns belong to the name.
    const extra = Math.max(0, r.numbers.length - want)
    const name = [r.name, ...r.numbers.slice(0, extra)].join(' ').trim()
    const numbers = r.numbers.slice(extra)
    if (withIds && !r.id) {
      // A row without an ID among rows that have one is a WBS band with rolled-up values.
      if (r.dates.length && name && !NOT_A_ROW.test(name)) { band = name; bands++; bandNames.push(name) }
      continue
    }
    const value = new Map<Field, string>()
    if (leftCols.length && numbers.length === leftCols.length) leftCols.forEach((c, i) => { if (isField(c)) value.set(c, numbers[i]) })
    else {
      const plain = numbers.filter(n => !n.includes('%'))
      if (plain[0]) value.set('duration', plain[0])
      if (plain[1]) value.set('remaining', plain[1])
    }
    const pctText = [...numbers, ...r.after].find(n => n.includes('%'))
    if (pctText && !value.has('pct')) value.set('pct', pctText)
    const after = r.after.filter(n => !n.includes('%'))
    const rightNumbers = rightCols.filter(c => c !== 'pct' || !pctText)
    if (columns.length) {
      const placed = after.length >= rightNumbers.length ? rightNumbers.length : 0
      rightNumbers.forEach((c, i) => { if (placed && isField(c)) value.set(c, after[i]) })
      // Beyond a text column the numbers are that column's ("Predecessors: 4"); otherwise nothing says what they are.
      if (after.length > placed && (firstText < 0 || (rightNumbers.length && !placed))) dropped.push(`${r.id || name} (${after.slice(placed).join(' ')})`)
    } else if (after.length) {
      value.set('totalFloat', after[after.length - 1])
      if (after.length > 1) dropped.push(`${r.id || name} (${after.slice(0, -1).join(' ')})`)
    }

    const on = new Map<Field, { iso: string; actual: boolean }>()
    const cols: Column[] = dateCols.length && r.dates.length === dateCols.length ? dateCols : ['start', 'finish']
    r.dates.slice(0, cols.length).forEach((d, i) => {
      const iso = parseFlexDate(d.text, style)
      if (iso) on.set(cols[i] as Field, { iso, actual: d.actual })
      else unread.push(`${r.id || name} (${d.text})`)
    })
    const days = (f: Field) => { const t = value.get(f); return t === undefined ? null : readDuration(t)?.days ?? null }
    let start = on.get('start') ?? null, finish = on.get('finish') ?? null
    let duration = days('duration')
    if (duration === null && start && finish) { duration = weekdaysInclusive(start.iso, finish.iso); spanned.push(r.id || name) }
    // A milestone prints one date; which column it stood in is lost in the text.
    if (duration === 0 && start && !finish) finish = start
    else if (duration === 0 && finish && !start) start = finish
    const actualStart = on.get('actualStart')?.iso ?? (start?.actual ? start.iso : null)
    const actualFinish = on.get('actualFinish')?.iso ?? (finish?.actual ? finish.iso : null)
    const pctRaw = value.get('pct')
    const pct = Math.max(0, Math.min(100, (pctRaw ? parseNumber(pctRaw.replace('%', '')) : null) ?? (actualFinish ? 100 : 0)))
    const status: Activity['status'] = actualFinish || pct >= 100 ? 'complete' : actualStart || pct > 0 ? 'in_progress' : 'not_started'
    if (value.has('duration') && duration && start && finish && finish.iso >= start.iso && status !== 'in_progress') {
      spans.push({ id: r.id || name, days: duration, work: weekdaysInclusive(start.iso, finish.iso), all: Math.round((Date.parse(finish.iso) - Date.parse(start.iso)) / 86_400_000) + 1 })
    }
    const totalFloat = days('totalFloat')
    if (totalFloat !== null) floats++
    if (!r.id) unnumbered.push(name)
    if (!name) unnamed.push(r.id)
    const remaining = days('remaining')
    activities.push(makeActivity(scheduleId, {
      activityId: r.id || `PDF-${activities.length + 1}`,
      name: name || r.id,
      wbs: band,
      duration: duration ?? 0,
      remainingDuration: remaining ?? (status === 'complete' ? 0 : status === 'in_progress' && pct > 0 ? Math.max(1, round2(((duration ?? 0) * (100 - pct)) / 100)) : duration ?? 0),
      percentComplete: pct,
      earlyStart: start?.iso ?? null,
      earlyFinish: finish?.iso ?? null,
      actualStart,
      actualFinish,
      baselineStart: on.get('baselineStart')?.iso ?? null,
      baselineFinish: on.get('baselineFinish')?.iso ?? null,
      lateStart: on.get('lateStart')?.iso ?? null,
      lateFinish: on.get('lateFinish')?.iso ?? null,
      totalFloat: totalFloat ?? 0,
      freeFloat: days('freeFloat') ?? 0,
      isCritical: totalFloat !== null && totalFloat <= 0 && status !== 'complete',
      status,
      activityType: duration === 0 ? 'milestone' : 'task',
    }))
  }

  const { date: dataDate, differ } = agreedDataDate(dataDateTexts, v => parseFlexDate(String(v).replace(DATE_AT_START, '$1'), style))
  if (differ.length) {
    alerts.push(`This PDF prints different data dates (${differ.slice(0, 4).map(d => fmtDate(d)).join(', ')}), so none was used. Set the data date.`)
    ex.add({ severity: 'loss', entity: 'project', lead: true, field: 'Data date', disposition: 'dropped', count: differ.length, examples: differ, message: 'The print gives different data dates; none was used' })
  }
  if (printed.missed.length) {
    alerts.push(`${printed.missed.length.toLocaleString('en-US')} row${printed.missed.length === 1 ? '' : 's'} that may be activities ${printed.missed.length === 1 ? 'was' : 'were'} NOT imported, because ${printed.missed.length === 1 ? 'it does' : 'they do'} not have the columns of the other rows: ${printed.missed.slice(0, 3).map(m => `"${m}"`).join(', ')}${printed.missed.length > 3 ? ', …' : ''}`)
    ex.add({ severity: 'loss', entity: 'activity', field: 'Rows not imported', disposition: 'dropped', count: printed.missed.length, examples: printed.missed, message: 'The row starts like an activity ID but does not have the numbers and dates of the other rows' })
  }
  if (dataDate) ex.add({ severity: 'info', entity: 'project', lead: true, field: 'Data date', disposition: 'converted', example: dataDate, message: 'The data date was read from the printed text' })
  const needsDataDate = !dataDate && lacksDataDate(activities)
  if (needsDataDate) noteMissingDataDate(ex, activities, t => alerts.push(t))

  const off = spanCheck(spans, 'print')
  if (off) { alerts.unshift(off.text); ex.add(off.record) }
  if (dropped.length) {
    alerts.push(`Numbers printed after the dates of ${dropped.length.toLocaleString('en-US')} row${dropped.length === 1 ? '' : 's'} were not imported, because no column title says what they are: ${dropped.slice(0, 3).join(', ')}${dropped.length > 3 ? ', …' : ''}`)
    ex.add({ severity: 'loss', entity: 'activity', field: 'Numbers after the dates', disposition: 'dropped', count: dropped.length, examples: dropped, message: 'Numbers printed after the dates without a column title RunF9 knows were not imported' })
  }

  const count = Math.max(1, activities.length)
  ex.add({ severity: 'loss', entity: 'relationship', field: 'Logic', disposition: 'dropped', count, message: 'A PDF carries no machine-readable logic; no relationships were imported' })
  ex.add({ severity: 'warning', entity: 'calendar', field: 'Calendar', disposition: 'defaulted', message: 'A PDF carries no calendars; the standard Monday–Friday, 8-hour calendar is used' })
  ex.add({ severity: 'warning', entity: 'activity', field: 'Rows', disposition: 'converted', count, message: 'Activities were read from the printed text, not from data; verify IDs, names, durations and dates' })
  if (unnumbered.length) ex.add({ severity: 'warning', entity: 'activity', field: 'Activity ID', disposition: 'defaulted', count: unnumbered.length, examples: unnumbered, message: 'No activity ID was printed, so the rows were numbered PDF-1, PDF-2, ...; updates cannot be matched by ID' })
  if (unnamed.length) ex.add({ severity: 'warning', entity: 'activity', field: 'Activity Name', disposition: 'defaulted', count: unnamed.length, examples: unnamed, message: 'No name could be read next to the ID; the ID was used' })
  if (spanned.length) {
    alerts.push(`${spanned.length === activities.length ? 'No durations are' : `${spanned.length.toLocaleString('en-US')} rows have no duration`} printed: the Monday–Friday days between start and finish were used`)
    ex.add({ severity: 'warning', entity: 'activity', field: 'Duration', disposition: 'defaulted', count: spanned.length, examples: spanned, message: 'No duration printed: the Monday–Friday days between start and finish were used' })
  }
  if (unread.length) {
    alerts.push(`${unread.length.toLocaleString('en-US')} printed date${unread.length === 1 ? '' : 's'} could not be read and ${unread.length === 1 ? 'was' : 'were'} left blank: ${unread.slice(0, 3).join(', ')}${unread.length > 3 ? ', …' : ''}`)
    ex.add({ severity: 'loss', entity: 'activity', field: 'Dates', disposition: 'dropped', count: unread.length, examples: unread, message: 'The printed text is not a date RunF9 can read; it was left blank' })
  }
  if (bands) ex.add({ severity: 'warning', entity: 'activity', field: 'Grouping rows', disposition: 'converted', count: bands, examples: bandNames, message: 'Rows without an activity ID, or with a WBS code and no duration, were read as the group titles of the activities below them' })
  if (floats && !columns.length) ex.add({ severity: 'warning', entity: 'activity', field: 'Total Float', disposition: 'converted', count: floats, message: 'The last number after the dates was read as total float (no column titles were found)' })
  ex.add({ severity: 'loss', entity: 'other', field: 'Constraints, codes, resources', disposition: 'dropped', count, message: 'Constraints, activity codes and resources are not read from a PDF. Actual dates, percent complete and float are read where they are printed' })

  const starts = activities.map(a => a.actualStart || a.earlyStart).filter((d): d is string => !!d).sort()
  const finishes = activities.map(a => a.actualFinish || a.earlyFinish || a.earlyStart).filter((d): d is string => !!d).sort()
  notes.push('PDF has no logic/calendars; relationships are not available', 'Activities were extracted heuristically from PDF text; verify IDs, durations and dates')
  return {
    projectName,
    dataDate,
    needsDataDate,
    // Earliest and latest activity date (a run or print date in the page header is not the project's)
    projectStart: starts[0] ?? null,
    projectFinish: finishes[finishes.length - 1] ?? null,
    activities,
    relationships: [],
    calendars: [],
    defaultCalendarId: null,
    warnings: [...alerts, ...notes],
    exceptions: ex.report(),
    sourceType: 'pdf',
  }
}

const DATE_AT_START = new RegExp(`^(${DATE}).*$`)
/** "11-02-26" is printed for 11/02/26 in some layouts. */
const slashed = (s: string | undefined): string | null => (s === undefined ? null : s.trim().replace(/^(\d{1,2})-(\d{1,2})-(\d{2,4})(?!\d)/, '$1/$2/$3'))

/**
 * A printed date as YYYY-MM-DD, read as written (US month/day order unless `style` says otherwise).
 * `new Date(str)` read it as local midnight and toISOString() shifted it to the previous day on any
 * server east of UTC.
 */
export function parseFlexDate(str: string, style: DateStyle = US_DATES): string | null {
  return parseDateCell(slashed(str), style)
}
