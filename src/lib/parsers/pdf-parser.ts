// PDF schedule reader. A printed schedule has no table in it, only text in reading order: cells run together with
// single spaces, long names and even dates wrap onto several lines. Rows are put back together from what every
// schedule row has (an activity ID or a name, then its dates), and everything read this way is reported as a
// reading of a print, not as data.

import type { Activity } from '@/lib/db'
import { makeActivity, round2, type ParsedSchedule } from './types'
import { ExceptionCollector } from './exceptions'
import { lacksDataDate, noteMissingDataDate, MAX_SHEET_ROWS } from './excel-parser'
import { findDataDate, parseDateCell, parseNumber, readDateStyle, readDuration, weekdaysInclusive, US_DATES, type DateStyle } from './field-values'
import { matchHeader, type Field } from './sheet-header'
import { storableText } from './text-decode'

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

/** Column titles as printed, longest first, with the field each stands for (null = a column that is not read). */
const TITLES: [string, Field | null][] = [
  ['original duration', 'duration'], ['orig(?:inal)? dur', 'duration'], ['planned duration', 'duration'], ['remaining duration', 'remaining'], ['rem(?:aining)? dur', 'remaining'],
  ['at completion duration', null], ['actual duration', null], ['baseline duration', null], ['duration', 'duration'], ['od', 'duration'], ['rd', 'remaining'],
  ['(?:activity |physical |duration )?% complete', 'pct'], ['% comp', 'pct'], ['percent complete', 'pct'], ['total float', 'totalFloat'], ['total slack', 'totalFloat'], ['tf', 'totalFloat'], ['free float', 'freeFloat'], ['free slack', 'freeFloat'], ['ff', 'freeFloat'],
  ['(?:bl|baseline|target)(?: project)?\\d? start', 'baselineStart'], ['(?:bl|baseline|target)(?: project)?\\d? finish', 'baselineFinish'], ['actual start', 'actualStart'], ['actual finish', 'actualFinish'],
  ['late start', 'lateStart'], ['late finish', 'lateFinish'], ['(?:early |planned |scheduled )?start(?: date)?', 'start'], ['(?:early |planned |scheduled )?finish(?: date)?', 'finish'], ['end(?: date)?', 'finish'],
  ['(?:activity|task) id', 'code'], ['id', 'code'], ['(?:activity|task) name', 'name'], ['(?:activity |task )?description', 'name'], ['activity', 'name'], ['task', 'name'], ['name', 'name'],
  ['predecessors?(?: details)?', 'preds'], ['successors?(?: details)?', 'succs'], ['calendar', 'calendar'], ['resource names?', 'resource'], ['wbs', 'wbs'],
]
const TITLE = new RegExp(`(?<![\\w%])(?:${TITLES.map(([p]) => `(${p})`).join('|')})(?![\\w])`, 'gi')
const NUMBER_FIELDS: Field[] = ['duration', 'remaining', 'pct', 'totalFloat', 'freeFloat']
const DATE_COLUMNS: Field[] = ['start', 'finish', 'baselineStart', 'baselineFinish', 'actualStart', 'actualFinish', 'lateStart', 'lateFinish']

const UNIT = '(?:days?|dys?|d|hours?|hrs?|h|weeks?|wks?|w|months?|mons?|mo|e(?:days?|d|weeks?|wks?|w|hrs?|h))'
/** One number with nothing but its unit or percent sign around it, at the end (or the start) of the text. */
const LAST_NUMBER = new RegExp(`(?:^|\\s)([+-]?\\d[\\d.,]*(?: ?${UNIT}\\??| ?%)?)$`, 'i')
const FIRST_NUMBER = new RegExp(`^\\s*([+-]?\\d[\\d.,]*(?: ?${UNIT}\\??| ?%)?)(?=\\s|$)`, 'i')

/** "CIV-10100" → "A-9": the IDs of one schedule share a few patterns, words that start a wrapped line do not. */
const family = (s: string) => s.replace(/[A-Z]+/g, 'A').replace(/\d+/g, '9')
const firstToken = (line: string) => /^\S+/.exec(line)?.[0] ?? ''
const idLike = (t: string) => t.length >= 2 && t.length <= 30 && /\d/.test(t) && /[A-Z]/.test(t) && /^[A-Z0-9][A-Z0-9._/#-]*$/.test(t) && !new RegExp(`^${DATE}$`).test(t) && !new RegExp(`^\\d+${UNIT}$`, 'i').test(t)
/** Words that introduce a date which is not an activity's: a run date, a data date, a page footer. */
const NOT_A_ROW = /(?:date|printed|run|as of|page|revision|rev\.?|issued|updated?|layout|filter|project (?:start|finish)|must finish by)\s*:?\s*$/i

/** Puts back together a date or an ID that a narrow column broke at its hyphens ("02-\nNov-\n26", "CIV-\n10100"). */
function mendBreaks(text: string): string {
  return text
    .replace(/(?<![\w-])(\d{1,2})-\s{0,8}(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\s{0,8}(\d{4}|\d{2})(?!\w)/g, '$1-$2-$3')
    .replace(/(?<![\w-])(\d{4})-\s{0,8}(\d{2})-\s{0,8}(\d{2})(?![\w-])/g, '$1-$2-$3')
    .replace(/(^|\n)([A-Z][A-Z0-9]{0,11}-)[ \t]{0,8}\n[ \t]{0,8}(\d+)(?=\s)/g, '$1$2$3')
}

/** The printed column order, from the longest run of column titles in the text. */
function printedColumns(text: string): Field[] {
  const flat = text.replace(/\s+/g, ' ').slice(0, 200_000)
  let best: (Field | null)[] = [], run: (Field | null)[] = [], end = -1
  for (const m of flat.matchAll(TITLE)) {
    const field = TITLES[m.slice(1).findIndex(g => g !== undefined)][1]
    if (m.index > end + 3) run = []
    run.push(field)
    end = m.index + m[0].length
    if (run.length > best.length) best = [...run]
  }
  return best.includes('start') && best.includes('finish') && best.length >= 4 ? best.filter((f): f is Field => !!f) : []
}

/** Lines joined into rows: a row starts at its activity ID and takes in the lines its name and dates wrapped onto. */
function printedRows(text: string): { id: string; text: string }[] {
  const lines = mendBreaks(text).split('\n').map(l => l.replace(/[\s\u00a0]+/g, ' ').trim()).filter(Boolean).map(l => l.slice(0, 2000))
  const families = new Map<string, Set<string>>()
  for (const l of lines) { const t = firstToken(l); if (idLike(t)) (families.get(family(t)) ?? families.set(family(t), new Set()).get(family(t))!).add(t) }
  const most = Math.max(0, ...[...families.values()].map(s => s.size))
  const ids = new Set([...families].filter(([, s]) => s.size >= Math.max(1, most * 0.1)).map(([f]) => f))
  const has = (s: string) => HAS_DATE.test(s)
  // MS Project prints its row number as the ID, and some layouts a row number before the activity ID.
  const numbered = lines.filter(l => /^\d{1,6} (?!%)\S*[A-Za-z]/.test(l) && !new RegExp(`^\\d+ ${UNIT}\\b`, 'i').test(l) && has(l))
  const dated = lines.filter(has).length
  const rowNumbers = !ids.size && numbered.length >= 2 && numbered.length >= dated * 0.6
  const idOf = (l: string) => {
    const t = firstToken(l)
    if (ids.size) return idLike(t) && ids.has(family(t)) ? t : ''
    return rowNumbers && /^\d{1,6} \S*[A-Za-z]/.test(l) ? t : ''
  }
  const rows: { id: string; text: string }[] = []
  let cur: { id: string; text: string } | null = null
  for (let line of lines) {
    // "12 A1010 Excavate": the row number is not the activity ID.
    const second = /^\d{1,6} (\S+) /.exec(line)?.[1]
    if (ids.size && second && idLike(second) && ids.has(family(second))) line = line.slice(line.indexOf(' ') + 1)
    const id = idOf(line)
    if (id) { cur = { id, text: line.slice(id.length).trim() }; rows.push(cur); continue }
    // The rest of a row: a name that wrapped before its dates, or the marks and numbers printed after them.
    if (cur?.id && (!has(cur.text) || /^(?:A\b|\*|[+-]?\d[\d.,]*(?:\s|%|$))/.test(line) || (has(line) && line.search(HAS_DATE) === 0))) { cur.text += ` ${line}`; continue }
    cur = { id: '', text: line }
    rows.push(cur)
  }
  return rows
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

interface PrintedRow { id: string; name: string; numbers: string[]; dates: { text: string; actual: boolean }[]; after: string[] }

function readRow(row: { id: string; text: string }): PrintedRow | null {
  const found = [...row.text.matchAll(DATED)]
  if (!found.length) {
    // An undated activity: its ID, a name and a duration with a unit.
    const { name, numbers } = trailingNumbers(row.text)
    const timed = numbers.some(n => /[a-z]/i.test(n))
    return row.id && timed && /[A-Za-z]{2}/.test(name) ? { id: row.id, name, numbers, dates: [], after: [] } : null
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
  return { id: row.id, name, numbers, dates: found.map(d => ({ text: d[1], actual: /A$/.test(d[2] ?? '') })), after: leadingNumbers(right) }
}

/** The heuristic reader behind parsePDF, on the PDF's text layer. No activities when the text holds no schedule rows. */
export function parsePdfText(input: string, scheduleId: string): ParsedSchedule {
  const text = storableText(input).replace(/\r\n?/g, '\n')
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  const isTitles = (l: string) => { const rest = l.replace(TITLE, ' ').replace(/[^A-Za-z]/g, ''); return !!matchHeader(l) || rest.length < l.replace(/[^A-Za-z]/g, '').length * 0.4 }
  const projectName = lines.find(l => !isTitles(l) && /[A-Za-z]/.test(l))?.replace(/\s+/g, ' ').slice(0, 200) || 'Imported PDF Schedule'
  const columns = printedColumns(text)
  const read = printedRows(text).map(readRow).filter((r): r is PrintedRow => !!r)
  const withIds = read.some(r => r.id)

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
  for (const r of kept) if (r.id || !withIds) counts.set(r.numbers.length, (counts.get(r.numbers.length) ?? 0) + 1)
  const usual = [...counts].filter(([n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0

  const dataDateText = findDataDate(lines.map(l => [l]))
  const { style, note: dateNote } = readDateStyle([
    ...kept.map(r => ({ texts: r.dates.map(d => slashed(d.text)), start: slashed(r.dates[0]?.text), finish: slashed(r.dates[1]?.text), days: readDuration(r.numbers[r.numbers.length > 1 && !leftCols.length ? r.numbers.length - Math.min(usual, r.numbers.length) : 0] ?? null)?.days ?? null })),
    { texts: [typeof dataDateText?.value === 'string' ? slashed(dataDateText.value) : null] },
  ])
  if (dateNote) { alerts.push(dateNote); ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Date order', disposition: 'converted', count: kept.length, message: dateNote }) }

  const activities: Activity[] = []
  let band = '', bands = 0
  const bandNames: string[] = [], unnumbered: string[] = [], spanned: string[] = [], unread: string[] = [], unnamed: string[] = []
  let floats = 0
  for (const r of kept) {
    const want = leftCols.length || (columns.length ? 0 : usual)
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
    if (leftCols.length && numbers.length === leftCols.length) leftCols.forEach((c, i) => value.set(c, numbers[i]))
    else {
      const plain = numbers.filter(n => !n.includes('%'))
      if (plain[0]) value.set('duration', plain[0])
      if (plain[1]) value.set('remaining', plain[1])
    }
    const pctText = [...numbers, ...r.after].find(n => n.includes('%'))
    if (pctText && !value.has('pct')) value.set('pct', pctText)
    const after = r.after.filter(n => !n.includes('%'))
    const rightNumbers = rightCols.filter(c => c !== 'pct' || !pctText)
    if (columns.length) rightNumbers.forEach((c, i) => { if (after[i] !== undefined && after.length >= rightNumbers.length) value.set(c, after[i]) })
    else if (after.length) value.set('totalFloat', after[after.length - 1])

    const on = new Map<Field, { iso: string; actual: boolean }>()
    const cols: Field[] = dateCols.length && r.dates.length === dateCols.length ? dateCols : ['start', 'finish']
    r.dates.slice(0, cols.length).forEach((d, i) => {
      const iso = parseFlexDate(d.text, style)
      if (iso) on.set(cols[i], { iso, actual: d.actual })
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

  const dataDate = dataDateText ? parseFlexDate(String(dataDateText.value).replace(DATE_AT_START, '$1'), style) : null
  if (dataDate) ex.add({ severity: 'info', entity: 'project', lead: true, field: 'Data date', disposition: 'converted', example: dataDate, message: 'The data date was read from the printed text' })
  const needsDataDate = !dataDate && lacksDataDate(activities)
  if (needsDataDate) noteMissingDataDate(ex, activities, t => alerts.push(t))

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
  if (bands) ex.add({ severity: 'warning', entity: 'activity', field: 'Grouping rows', disposition: 'converted', count: bands, examples: bandNames, message: 'Rows without an activity ID were read as the group titles of the activities below them' })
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
