// Spreadsheet schedule parser: .xlsx (exceljs) and .csv (built-in RFC 4180 reader).
// Real-world exports label columns inconsistently, so headers are matched through a synonym table.

import type { Activity, Relationship } from '@/lib/db'
import type { Weekday, WorkCalendar } from '@/lib/planning/types'
import { countWorkDaysInclusive } from '@/lib/planning/calendar'
import ExcelJS from 'exceljs'
import { randomUUID as uuid } from 'crypto'
import { ParsedSchedule, makeActivity, round2, constraintFromLabel } from './types'
import { spreadsheetResourceData } from './resources'
import { isCostColumn } from './costs'
import { ExceptionCollector } from './exceptions'
import { decodeText, storableText } from './text-decode'
import { zipEntries } from './zip-directory'
import {
  agreedDataDate, calendarSpanWorkDays, cellText, elapsedLagDays, findDataDates, isBlankDate, looksGrouped, looksPointGrouped, parseDateCell, parseDurationDays, parseNumber, readDateStyle, readDuration,
  usesDecimalComma, weekdaysInclusive, type Cell, type DateSample, type NumberStyle,
} from './field-values'
import { detectHeader, fromMsProject, inMsProjectFormat, matchHeader, normHeader, unitNear, UNIT_DAYS, UNIT_NAME, type ColumnUnit, type Field, type HeaderInfo } from './sheet-header'
import { arrangeRows, isYesNo, type SheetRow } from './sheet-rows'
import { pickSheet } from './sheet-pick'
import { spanCheck, type Span } from './span-check'
import { fmtDate } from '@/lib/format'
import { applyExactSheet } from './exact-sheet'
import { isRunF9InfoSheet, readCalendarSheet, readSettingsSheet, readWbsSheet, WBS_SHEET } from './calendar-sheet'

export { parseDateCell, parseDurationDays } from './field-values'

/* ─── CSV ───────────────────────────────────────────────── */

/** RFC 4180 CSV reader: quoted fields, "" escapes, embedded newlines, CRLF/LF, BOM. Auto-detects , ; or tab. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '')
  const delim = detectDelimiter(src)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      field += ch; i++; continue
    }
    if (ch === '"' && field === '') { inQuotes = true; i++; continue }
    if (ch === delim) { row.push(field); field = ''; i++; continue }
    if (ch === '\r' || ch === '\n') {
      row.push(field); rows.push(row); row = []; field = ''
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1
      continue
    }
    field += ch; i++
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}

function detectDelimiter(src: string): string {
  // Count candidate delimiters outside quotes over the first ~20 lines
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 }
  let inQ = false
  let lines = 0
  for (let i = 0; i < src.length && lines < 20; i++) {
    const c = src[i]
    if (c === '"') inQ = !inQ
    else if (!inQ && c === '\n') lines++
    else if (!inQ && c in counts) counts[c]++
  }
  const [best, n] = Object.entries(counts).sort((x, y) => y[1] - x[1])[0]
  return n > 0 ? best : ','
}

/* ─── value parsing ─────────────────────────────────────── */

function truthy(v: Cell): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  return /^(y|yes|true|1|x|critical)$/i.test(cellText(v))
}

function parseTypeLabel(v: string): Activity['activityType'] | null {
  const n = v.toLowerCase().replace(/[^a-z]/g, '')
  if (!n) return null
  if (n.includes('mile')) return 'milestone'
  if (n === 'loe' || n.includes('levelofeffort') || n === 'ttloe') return 'loe'
  if (n.includes('summary') || n === 'ttwbs' || n.includes('hammock')) return 'summary'
  return 'task'
}

/** P6 "Start Milestone" / TT_Mile occur at the start of their day, "Finish Milestone" / TT_FinMile at the end. */
function milestoneKindOf(v: string): Activity['milestoneKind'] {
  const n = v.toLowerCase().replace(/[^a-z]/g, '')
  if (n === 'startmilestone' || n === 'ttmile') return 'start'
  if (n === 'finishmilestone' || n === 'ttfinmile') return 'finish'
  return null
}

function parseStatusLabel(v: string): Activity['status'] | null {
  const n = v.toLowerCase().replace(/[^a-z]/g, '')
  if (!n) return null
  if (n.startsWith('complete') || n === 'done' || n === 'tkcomplete') return 'complete'
  if (n.includes('progress') || n === 'active' || n === 'started' || n === 'tkactive') return 'in_progress'
  if (n.includes('notstarted') || n === 'planned' || n === 'tknotstart') return 'not_started'
  return null
}

/* ─── predecessor tokens ────────────────────────────────── */

interface PredRef {
  ref: string
  type: Relationship['type']
  lag: number
  /** "1FS+7 edays": the calendar days the lag stands for (`lag` is their share of a five-day week until the dates are known) */
  elapsedDays?: number
  /** "1FS+50%": percent of the predecessor's duration; `elapsedPercent` for "50e%" */
  percent?: number
  elapsedPercent?: boolean
  /** The lag was there but its unit or number could not be read */
  unreadable?: boolean
}

/** Candidate interpretations of one predecessor token, most specific first; `numbers` is how the file writes numbers. */
export function predCandidates(token: string, numbers: NumberStyle = {}): PredRef[] {
  const t = token.trim()
  if (!t) return []
  // A predecessor reference is short; a huge cell is taken as written (and never run through the patterns below).
  if (t.length > 120) return [{ ref: t, type: 'FS', lag: 0 }]
  const out: PredRef[] = []
  const T = (s: string) => s.toUpperCase() as Relationship['type']
  const link = (ref: string, type: Relationship['type'], num: string, unit: string): PredRef => {
    const n = num.replace(/\s/g, ''), u = unit.toLowerCase().replace(/\s/g, '')
    if (u === '%' || u === 'e%') return { ref, type, lag: 0, percent: parseNumber(n, numbers) ?? 0, ...(u === 'e%' ? { elapsedPercent: true } : {}) }
    const d = readDuration(`${n}${u}`, numbers)
    return { ref, type, lag: d?.days ?? 0, ...(d?.elapsedDays !== undefined ? { elapsedDays: d.elapsedDays } : {}), ...(d ? {} : { unreadable: true }) }
  }
  const UNIT = '([a-z]*|e?\\s*%)'
  // "A1010 SS 5d" / "A1010: FF 2" (P6 style, unsigned lag after the type)
  let m = t.match(new RegExp(`^(.*?)[\\s:,]*\\b(FS|SS|FF|SF)[\\s:]+([+-]?\\s*\\d+(?:[.,]\\d+)?)\\s*${UNIT}\\??$`, 'i'))
  if (m && m[1]) out.push(link(m[1].trim(), T(m[2]), m[3], m[4]))
  // "12FS+3d" / "12SS-2 days" / "12+3d" (MSP style)
  m = t.match(new RegExp(`^(.*?)\\s*(FS|SS|FF|SF)?\\s*([+-]\\s*\\d+(?:[.,]\\d+)?)\\s*${UNIT}\\??$`, 'i'))
  if (m && m[1]) out.push(link(m[1].replace(/[\s:]+$/, '').trim(), m[2] ? T(m[2]) : 'FS', m[3], m[4]))
  // "14SS" / "A1000 SS" / "A1000: FF"
  m = t.match(/^(.*?)[\s:,]*(FS|SS|FF|SF)$/i)
  if (m && m[1]) out.push({ ref: m[1].trim(), type: T(m[2]), lag: 0 })
  out.push({ ref: t, type: 'FS', lag: 0 })
  return out
}

/** A decimal comma inside a typed lag: "1FS+1,5d". Only with its unit: "1FS+2,5" can be lag 2 and then predecessor 5. */
const LAG_COMMA = /((?:FS|SS|FF|SF)[\s:]{0,5}[+-]?\s{0,5}\d{1,6}),(\d{1,2}\s{0,5}(?:e?(?:d|dys?|days?|h|hrs?|hours?|w|wks?|weeks?|mo|mons?|months?|mins?)|e?%)\s{0,5}\??\s{0,5})(?=$|[,;\n\r])/gi

/** Predecessor tokens of a cell. A list written with semicolons is never split on commas (they are decimals there). */
function splitList(v: string): string[] {
  const semicolons = v.includes(';')
  return (semicolons ? v : v.replace(LAG_COMMA, '$1.$2')).split(semicolons ? /[;\n\r]+/ : /[,\n\r]+/).map(s => s.trim()).filter(Boolean)
}

/* ─── calendars from names ──────────────────────────────── */

function inferCalendar(name: string): WorkCalendar {
  const n = name.toLowerCase()
  let workDays: Weekday[] = [1, 2, 3, 4, 5]
  if (/\b7\s*-?\s*d(ay)?\b|seven|24\s*\/\s*7/.test(n)) workDays = [0, 1, 2, 3, 4, 5, 6]
  else if (/\b6\s*-?\s*d(ay)?\b|six/.test(n)) workDays = [1, 2, 3, 4, 5, 6]
  else if (/\b4\s*-?\s*d(ay)?\b|four/.test(n)) workDays = [1, 2, 3, 4]
  const h = n.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour)/)
  const hoursPerDay = h ? parseFloat(h[1]) : /24\s*\/\s*7/.test(n) ? 24 : 8
  return { id: name, name, workDays, hoursPerDay, holidays: [], sourceName: name }
}

/* ─── grid loading ──────────────────────────────────────── */

function normalizeExcelValue(v: ExcelJS.CellValue): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return storableText(v)
  if (typeof v === 'number' || typeof v === 'boolean') return v
  if (v instanceof Date) return v
  if (typeof v === 'object') {
    const o = v as unknown as Record<string, unknown>
    if ('result' in o) return normalizeExcelValue(o.result as ExcelJS.CellValue)
    if (Array.isArray(o.richText)) return (o.richText as { text: string }[]).map(r => r.text).join('')
    if ('text' in o) return normalizeExcelValue(o.text as ExcelJS.CellValue)
    // An error cell, or a formula that was never calculated, holds no value.
    if ('error' in o || 'formula' in o || 'sharedFormula' in o) return null
  }
  return String(v)
}

/** What stands in a cell without a value: its error, or a formula nobody calculated. */
function errorIn(v: object): string {
  const o = v as { error?: unknown; result?: unknown; formula?: unknown; sharedFormula?: unknown }
  if (o.error) return String(o.error)
  if (o.result && typeof o.result === 'object' && 'error' in o.result) return String((o.result as { error: unknown }).error)
  return 'formula'
}

/** Rows and columns read from one worksheet; anything beyond is reported, never dropped silently. */
export const MAX_SHEET_ROWS = 50000
export const MAX_SHEET_COLS = 200
/** Unpacked size of a workbook's sheets and shared text above which it is refused before loading (no real schedule comes close). */
export const MAX_WORKBOOK_XML_BYTES = 200 * 1024 * 1024

/**
 * Unpacked size of the worksheets and shared strings of an .xlsx, read from the ZIP directory without
 * unpacking anything; null when the directory cannot be read (the loader then reports the file).
 */
export function workbookXmlBytes(buffer: Buffer): number | null {
  // 0xFFFFFFFF marks a ZIP64 entry: over 4 GB, far beyond the limit.
  return zipEntries(buffer)?.reduce((total, e) => total + (/^xl\/(worksheets\/[^/]+\.xml|sharedstrings\.xml)$/.test(e.name) ? (e.size === 0xffffffff ? Number.MAX_SAFE_INTEGER / 4 : e.size) : 0), 0) ?? null
}

interface LoadedSheet { name: string; grid: Cell[][]; hidden?: boolean; /** Rows whose first filled cell is bold */ bold?: Set<Cell[]>; cut?: { rows: number; cols: number }; /** A CSV separated by semicolons (written where the comma is the decimal sign) */ semicolons?: boolean; /** Cells with an error (#REF!) or a formula that was never calculated: they hold no value */ noValue?: { col: number; row: number; what: string }[] }

async function loadSheets(buffer: Buffer, isCsv: boolean): Promise<LoadedSheet[]> {
  if (isCsv) {
    const text = decodeText(buffer)
    return [{ name: 'CSV', grid: parseCsv(text), semicolons: detectDelimiter(text) === ';' }]
  }
  const xmlBytes = workbookXmlBytes(buffer)
  if (xmlBytes !== null && xmlBytes > MAX_WORKBOOK_XML_BYTES) {
    throw new Error(`This workbook is too large to import: its sheets unpack to about ${Math.round(xmlBytes / (1024 * 1024)).toLocaleString('en-US')} MB (the limit is ${MAX_WORKBOOK_XML_BYTES / (1024 * 1024)} MB). Delete unused rows, columns and sheets, or export only the schedule table, and upload again.`)
  }
  const wb = new ExcelJS.Workbook()
  try { await wb.xlsx.load(buffer as unknown as ArrayBuffer) } catch {
    // The ZIP reader's own message is about archives and means nothing to a scheduler.
    throw new Error('This Excel workbook could not be opened. It may be damaged or only partly downloaded. Open it in Excel, save it again as .xlsx and upload that copy.')
  }
  const sheets: LoadedSheet[] = []
  wb.eachSheet(ws => {
    const grid: Cell[][] = []
    const noValue: NonNullable<LoadedSheet['noValue']> = []
    const bold = new Set<Cell[]>()
    const rows = Math.min(ws.rowCount, MAX_SHEET_ROWS)
    const cols = Math.min(ws.columnCount, MAX_SHEET_COLS)
    for (let r = 1; r <= rows; r++) {
      const row = ws.getRow(r)
      const out: Cell[] = []
      for (let c = 1; c <= cols; c++) {
        const v = row.getCell(c).value
        const cell = normalizeExcelValue(v)
        out.push(cell)
        if (cell === null && v && typeof v === 'object') noValue.push({ col: c - 1, row: r, what: errorIn(v) })
      }
      grid.push(out)
      const first = out.findIndex(v => cellText(v) !== '')
      if (first >= 0 && row.getCell(first + 1).font?.bold) bold.add(out)
    }
    const cut = ws.rowCount > rows || ws.columnCount > cols ? { rows: ws.rowCount - rows, cols: ws.columnCount - cols } : undefined
    sheets.push({ name: ws.name, grid, noValue, bold, hidden: ws.state === 'hidden' || ws.state === 'veryHidden', ...(cut ? { cut } : {}) })
  })
  return sheets
}

/* ─── relationship sheets (P6 TASKPRED) ─────────────────── */

type RelField = 'pred' | 'succ' | 'relType' | 'lag' | 'deleteFlag'
const REL_SYNONYMS: Record<RelField, string[]> = {
  pred: ['predecessor', 'predtaskid', 'predecessorid', 'predecessoractivityid', 'predactivityid', 'predecessoractivity', 'predid', 'fromactivity', 'fromactivityid'],
  succ: ['successor', 'taskid', 'activityid', 'successorid', 'successoractivityid', 'succactivityid', 'successoractivity', 'succtaskid', 'succid', 'toactivity', 'toactivityid'],
  relType: ['relationshiptype', 'predtype', 'reltype', 'linktype', 'relationship', 'type', 'dependencytype'],
  lag: ['lag', 'laghrcnt', 'lagdays'],
  deleteFlag: ['deletethisrow', 'deleterecordflag'],
}
const REL_LOOKUP = new Map<string, RelField>()
for (const [f, list] of Object.entries(REL_SYNONYMS) as [RelField, string[]][]) for (const x of list) REL_LOOKUP.set(x, f)
function matchRelHeader(raw: string): RelField | null {
  if (!raw.trim()) return null
  return REL_LOOKUP.get(normHeader(raw)) ?? REL_LOOKUP.get(normHeader(raw.replace(/\([^)]*\)|\[[^\]]*\]/g, ' '))) ?? null
}

/** Header of a relationship table (predecessor and successor columns), the title row winning a tie as above. */
export function detectRelationshipHeader(grid: Cell[][]): { row: number; fields: Map<RelField, number>; lagHours: boolean } | null {
  let best: { row: number; fields: Map<RelField, number>; lagHours: boolean } | null = null
  for (let r = 0; r < Math.min(15, grid.length); r++) {
    const fields = new Map<RelField, number>()
    grid[r].forEach((c, i) => { const f = matchRelHeader(cellText(c)); if (f && !fields.has(f)) fields.set(f, i) })
    if (!fields.has('pred') || !fields.has('succ')) continue
    if (!best || fields.size > best.fields.size || (r === best.row + 1 && fields.size === best.fields.size)) {
      const lagHours: boolean = fields.has('lag') && unitNear(grid, r, fields.get('lag')!).unit === 'h'
      best = { row: r, fields, lagHours }
    }
  }
  return best
}

/** "PR_FS", "FS", "Finish to Start", "finish-start" → FS; null when unreadable. */
export function parseRelType(v: string): Relationship['type'] | null {
  const n = v.toUpperCase().replace(/^PR_/, '').replace(/[^A-Z]/g, '')
  if (!n) return 'FS'
  const map: Record<string, Relationship['type']> = {
    FS: 'FS', SS: 'SS', FF: 'FF', SF: 'SF',
    FINISHTOSTART: 'FS', STARTTOSTART: 'SS', FINISHTOFINISH: 'FF', STARTTOFINISH: 'SF',
    FINISHSTART: 'FS', STARTSTART: 'SS', FINISHFINISH: 'FF', STARTFINISH: 'SF',
  }
  return map[n] ?? null
}

interface RelRow { sheet: string; row: number; pred: string; succ: string; type: Relationship['type']; typeRaw: string; typeKnown: boolean; lag: number | null; lagRaw: Cell; lagHours: boolean }

/** Rows of a relationship sheet (blank, title and deleted rows skipped). */
function readRelationshipSheet(s: { name: string; grid: Cell[][] }): RelRow[] | null {
  const h = detectRelationshipHeader(s.grid)
  if (!h) return null
  const at = (row: Cell[], f: RelField) => (h.fields.has(f) ? row[h.fields.get(f)!] ?? null : null)
  const out: RelRow[] = []
  s.grid.slice(h.row + 1).forEach((row, i) => {
    const pred = cellText(at(row, 'pred'))
    const succ = cellText(at(row, 'succ'))
    if (!pred && !succ) return
    if (matchRelHeader(pred) === 'pred' || matchRelHeader(succ) === 'succ') return // the other header row
    if (/^(y|yes|true|1|x|d|del|delete)$/i.test(cellText(at(row, 'deleteFlag')))) return
    const typeRaw = cellText(at(row, 'relType'))
    const t = parseRelType(typeRaw)
    const lagRaw = at(row, 'lag')
    out.push({ sheet: s.name, row: h.row + i + 2, pred, succ, type: t ?? 'FS', typeRaw, typeKnown: t !== null, lag: parseDurationDays(lagRaw), lagRaw, lagHours: h.lagHours })
  })
  return out
}

/* ─── main ──────────────────────────────────────────────── */

type SheetTable = { x: LoadedSheet; h: HeaderInfo }
/** Date columns, with the name each has in the exception report. */
const DATE_FIELDS: [Field, string][] = [
  ['start', 'Start'], ['finish', 'Finish'], ['actualStart', 'Actual Start'], ['actualFinish', 'Actual Finish'], ['baselineStart', 'Baseline Start'], ['baselineFinish', 'Baseline Finish'],
  ['lateStart', 'Late Start'], ['lateFinish', 'Late Finish'], ['constraintDate', 'Constraint Date'],
]
/** A link between two large summaries becomes one link per pair of work rows: beyond this it is not applied. */
const MAX_SUMMARY_LINKS = 2500
const DEFAULT_CALENDAR: WorkCalendar = { id: '', name: '', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [] }
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
const listed = (items: string[], max = 5) => `${items.slice(0, max).join(', ')}${items.length > max ? ', …' : ''}`

/** Activity-like rows of a table (an ID or name with a date or a duration), and how much of a schedule its columns are. */
function weigh(t: SheetTable): { rows: number; keys: Set<string>; names: Set<string>; score: number } {
  const at = (row: Cell[], f: Field) => (t.h.fields.has(f) ? row[t.h.fields.get(f)!] ?? null : null)
  const keys = new Set<string>(), names = new Set<string>()
  let rows = 0
  for (const row of t.x.grid.slice(t.h.row + 1)) {
    const key = cellText(at(row, 'code')) || cellText(at(row, 'name'))
    if (!key || matchHeader(key) === 'code') continue
    if (parseDurationDays(at(row, 'duration')) === null && !(['start', 'finish'] as const).some(f => parseDateCell(at(row, f)) || parseDateCell(at(row, f), { order: 'dmy', dots: 'dmy' }))) continue
    rows++
    keys.add(key.toLowerCase())
    names.add(cellText(at(row, 'name')).toLowerCase())
  }
  const core = (['code', 'name', 'duration', 'start', 'finish'] as Field[]).filter(f => t.h.fields.has(f)).length + (t.h.fields.has('preds') || t.h.fields.has('predDetails') ? 1 : 0)
  // A sheet of assignments repeats the activity IDs and has no activity names.
  return { rows, keys, names, score: keys.size * core * (t.h.fields.has('name') ? 1 : 0.25) }
}

export async function parseSpreadsheet(buffer: Buffer, fileName: string, scheduleId: string): Promise<ParsedSchedule> {
  const isCsv = /\.(csv|tsv|txt)$/i.test(fileName)
  const sheets = await loadSheets(buffer, isCsv)
  // What the user reads first: 0 = the numbers may be wrong, 1 = something was lost, 2 = how the file was read.
  const ranked: { rank: 0 | 1 | 2; text: string }[] = []
  const warn = (rank: 0 | 1 | 2, text: string) => { ranked.push({ rank, text }) }
  const ex = new ExceptionCollector('import', isCsv ? 'csv' : 'excel')

  // Calendars and settings from RunF9's own import workbook, when this is one.
  const ownCalendars = isCsv ? null : readCalendarSheet(sheets)
  const ownSettings = ownCalendars ? readSettingsSheet(sheets) : null
  const ownWbs = ownCalendars ? readWbsSheet(sheets) : null
  const calendarNamed = (name: string) => ownCalendars?.get(name) ?? inferCalendar(name)

  // Logic kept on its own sheet (P6 Excel import/export: TASKPRED with Predecessor, Successor,
  // Relationship Type and Lag columns). Reading only the activity sheet dropped every relationship.
  const relAll = isCsv ? [] : sheets.map(x => ({ x, rows: readRelationshipSheet(x) })).filter((r): r is { x: LoadedSheet; rows: RelRow[] } => !!r.rows && r.rows.length > 0)
  const candidates = sheets.map(x => ({ x, h: detectHeader(x.grid) })).filter((c): c is SheetTable => !!c.h && !relAll.some(r => r.x === c.x))
  // With a relationship sheet, the activity sheet is the one whose activity IDs it refers to (a workbook can also
  // carry an MS Project sheet numbered by row, as RunF9's own export does).
  const weights = new Map(candidates.map(c => [c, candidates.length > 1 ? weigh(c) : null]))
  let pick = candidates.length > 1 ? pickSheet(candidates.map(c => ({ ...weights.get(c)!, c, name: c.x.name, hidden: !!c.x.hidden })))!.c : candidates[0]
  if (relAll.length && candidates.length > 1) {
    const refs = new Set(relAll.flatMap(r => r.rows.flatMap(x => [x.pred.toLowerCase(), x.succ.toLowerCase()])))
    const cover = (c: SheetTable) => {
      const col = c.h.fields.get('code')
      return col === undefined ? 0 : c.x.grid.slice(c.h.row + 1).filter(r => refs.has(cellText(r[col] ?? null).toLowerCase())).length
    }
    const visible = candidates.filter(c => !c.x.hidden && cover(c) > 0), pool = visible.length ? visible : candidates
    const most = Math.max(...pool.map(cover))
    // The sheet chosen above stays when the links fit it about as well as any other.
    if (most > 0 && !(pool.includes(pick) && cover(pick) >= most * 0.8)) pick = pool.find(c => cover(c) === most)!
  }
  // RunF9's own workbook: TASK holds the activities. Where the activity IDs are numbers themselves (MS Project files), its copy
  // for MS Project, numbered by row, could pass for it.
  const ownTask = ownWbs ? candidates.find(c => c.x.name.trim().toUpperCase() === 'TASK') : undefined
  if (ownTask) pick = ownTask
  if (!pick) {
    throw new Error('No schedule table found: expected a header row (within the first 15 rows) with columns such as "Activity ID", "Activity Name", "Duration", "Start", "Finish"')
  }
  const sheet = pick.x
  const header = pick.h
  const relSheets = relAll.filter(r => r.x !== sheet)
  if (!isCsv && sheets.length > 1) {
    const read = [sheet.name, ...relSheets.map(r => r.x.name), ...(ownWbs ? [WBS_SHEET] : [])]
    warn(2, `Read worksheet${read.length > 1 ? 's' : ''} ${read.map(n => `"${n}"`).join(' and ')} (workbook has ${sheets.length} sheets)`)
    const mine = weights.get(pick)
    // The same schedule numbered by row for MS Project (as in RunF9's own import workbook): nothing is lost with it.
    const twin = (c: SheetTable) => {
      const w = weights.get(c)
      const rowNumbered = (k: Set<string>) => k.size > 0 && [...k].every(x => /^\d+$/.test(x))
      return !!mine && !!w && w.rows > 0 && c.h.fields.has('code') && w.rows === mine.rows && rowNumbered(w.keys) && (pick === ownTask || !rowNumbered(mine.keys)) && [...w.names].every(n => mine.names.has(n))
    }
    const twins = candidates.filter(c => c !== pick && twin(c))
    for (const c of twins) ex.add({ severity: 'info', entity: 'other', field: `Worksheet "${c.x.name}"`, disposition: 'dropped', message: `The sheet lists the same activities as "${sheet.name}", numbered by row; it was not needed` })
    // P6's USERDATA sheet holds only the exporter's layout settings.
    const others = sheets.filter(x => x !== sheet && !twins.some(c => c.x === x) && !relSheets.some(r => r.x === x) && !/^userdata$/i.test(x.name.trim()) && !(ownCalendars && isRunF9InfoSheet(x.name)) && x.grid.some(r => r.some(c => cellText(c) !== '')))
    if (others.length) ex.add({ severity: 'warning', entity: 'other', field: 'Worksheets', disposition: 'dropped', count: others.length, examples: others.map(x => x.name), message: `Only worksheet${read.length > 1 ? 's' : ''} ${read.map(n => `"${n}"`).join(' and ')} ${read.length > 1 ? 'were' : 'was'} read; the other sheets were not imported` })
    // Sheets that hold activities too: how many rows were left out, and what they look like.
    const unread = candidates.filter(c => c !== pick && !twins.includes(c) && (weights.get(c)?.rows ?? 0) > 0)
    if (mine && unread.length) {
      const fieldsOf = (h: HeaderInfo) => [...h.fields.keys()].sort().join()
      const share = (c: SheetTable) => { const k = weights.get(c)!.keys; return [...k].filter(x => mine.keys.has(x)).length / k.size }
      const phases = unread.filter(c => fieldsOf(c.h) === fieldsOf(header) && share(c) < 0.2)
      const repeats = unread.filter(c => share(c) > 0.6)
      warn(0, `Only worksheet "${sheet.name}" (${plural(mine.rows, 'row')}) was read. Not imported: ${unread.map(c => `"${c.x.name}" (${plural(weights.get(c)!.rows, 'row')})`).join(', ')}.${phases.length ? ` ${phases.map(c => `"${c.x.name}"`).join(', ')} ${phases.length === 1 ? 'has' : 'have'} the same columns with different activities: if ${phases.length === 1 ? 'it is' : 'they are'} part of the same schedule, put all rows on one sheet and upload again.` : ''}${repeats.length ? ` ${repeats.map(c => `"${c.x.name}"`).join(', ')} ${repeats.length === 1 ? 'lists' : 'list'} the same activities: if ${repeats.length === 1 ? 'it is another update' : 'they are other updates'}, upload each as its own file.` : ''}`)
      for (const c of unread) ex.add({ severity: 'loss', entity: 'activity', lead: true, field: `Worksheet "${c.x.name}"`, disposition: 'dropped', count: weights.get(c)!.rows, examples: [...weights.get(c)!.keys].slice(0, 3), message: 'Another sheet with activity rows was not imported; one sheet is read per upload' })
    }
  }
  // A sheet longer or wider than the reader's limits is cut: say so, loudly, for every sheet that was read.
  for (const x of [sheet, ...relSheets.map(r => r.x)]) {
    if (!x.cut) continue
    const n = (v: number) => v.toLocaleString('en-US')
    if (x.cut.rows > 0) {
      warn(0, `Worksheet "${x.name}" has more than ${n(MAX_SHEET_ROWS)} rows: the last ${n(x.cut.rows)} ${x.cut.rows === 1 ? 'row was' : 'rows were'} NOT imported. Split the schedule into smaller files, or upload the P6 (.xer) or MS Project (.xml) file instead.`)
      ex.add({ severity: 'loss', entity: 'activity', field: `${x.name} (rows beyond ${n(MAX_SHEET_ROWS)})`, disposition: 'dropped', count: x.cut.rows, message: `Rows after row ${n(MAX_SHEET_ROWS)} of the worksheet were not imported` })
    }
    if (x.cut.cols > 0) {
      warn(0, `Worksheet "${x.name}" has more than ${MAX_SHEET_COLS} columns: the last ${n(x.cut.cols)} ${x.cut.cols === 1 ? 'column was' : 'columns were'} NOT imported. Move the schedule columns into the first ${MAX_SHEET_COLS} and upload again.`)
      ex.add({ severity: 'loss', entity: 'other', field: `${x.name} (columns beyond ${MAX_SHEET_COLS})`, disposition: 'dropped', count: x.cut.cols, message: `Columns after column ${MAX_SHEET_COLS} of the worksheet were not imported` })
    }
  }

  const F = header.fields
  const get = (row: Cell[], f: Field): Cell => (F.has(f) ? row[F.get(f)!] ?? null : null)
  const txt = (row: Cell[], f: Field) => cellText(get(row, f))
  const dataRows = sheet.grid.slice(header.row + 1)

  // Some sheets title their tasks "Summary"; MS Project's Summary column says yes or no.
  if (F.has('summary') && !dataRows.every(r => isYesNo(get(r, 'summary')))) {
    if (!F.has('name')) {
      F.set('name', F.get('summary')!)
      ex.add({ severity: 'warning', entity: 'activity', field: 'Column "Summary"', disposition: 'converted', message: 'The Summary column holds text and there is no name column, so it was read as the activity name' })
    } else header.ignoredCols.push({ label: 'Summary', col: F.get('summary')!, duplicate: false })
    F.delete('summary')
  }

  // MS Project's Active column leaves tasks out of the schedule. In a sheet that shows no other sign of MS Project,
  // "Active" says that work is under way: every row is work, and the column is reported as not used.
  const titles = sheet.grid[header.row].map(c => cellText(c)), filled = (...fields: Field[]) => dataRows.flatMap(r => fields.map(f => txt(r, f))).filter(Boolean)
  const codes = filled('code')
  if (F.has('active') && !fromMsProject(titles, F, codes) && (codes.length > 0 || !inMsProjectFormat(titles, filled('duration'), filled('start', 'finish')))) {
    const no = dataRows.filter(r => /^(n|no|false|0|inactive)$/i.test(txt(r, 'active'))).length, col = F.get('active')!
    header.ignoredCols.push({ label: cellText(sheet.grid[header.row][col] ?? null) || 'Active', col, duplicate: false })
    F.delete('active')
    if (no) warn(2, `The Active column was not used, and the ${plural(no, 'row')} marked No ${no === 1 ? 'was' : 'were'} imported as work: only MS Project leaves inactive tasks out of the schedule, and nothing else in this sheet shows that it comes from there. If it does, add the ID column to the table and upload it again.`)
  }

  // Cost columns (Budget, Actual cost, BCWS, ...) are not schedule fields but earned value reads them
  // from the stored file (./costs.ts), so they are not reported as ignored.
  const unrecognized = header.unrecognized.filter(l => !isCostColumn(l))
  if (unrecognized.length) warn(2, `Unrecognized columns ignored: ${unrecognized.join(', ')}`)
  if (header.duplicates.length) warn(2, `Duplicate columns ignored (an earlier column already supplies the field): ${header.duplicates.join(', ')}`)
  for (const t of header.ties ?? []) {
    const others = t.ignored.map(g => `"${g}"`).join(', ')
    warn(0, `The titles "${t.used}" and ${others} do not say which dates are the current ones. The dates under "${t.used}" were used; those under ${others} were not imported. If that is wrong, keep only the current dates and upload again.`)
    ex.add({ severity: 'loss', entity: 'activity', lead: true, field: 'Which dates are current', disposition: 'dropped', count: t.ignored.length, examples: t.ignored, message: `Several groups of dates could be the current ones; those under "${t.used}" were used` })
  }
  if (header.combined.length) ex.add({ severity: 'warning', entity: 'other', field: 'Two-row header', disposition: 'converted', count: header.combined.length, examples: header.combined, message: 'Group titles were joined to the titles below them to tell the date columns apart' })
  if (header.baselineAsDuration) {
    warn(0, 'The only duration column is Baseline Duration, so it was used as the duration of every activity.')
    ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Baseline Duration', disposition: 'converted', count: Math.max(1, dataRows.length), message: 'No other duration column: the baseline duration was used' })
  }

  const rowKey = (row: Cell[], i: number) => txt(row, 'code') || txt(row, 'name') || `row ${header.row + i + 2}`
  for (const [f, message] of [
    ['baselineDuration', 'Baseline durations are not kept; the baseline dates are'],
    ...(F.has('predDetails') ? [['preds', 'Predecessor Details was read instead: it also gives the type and lag']] : []),
    ...(F.has('succDetails') ? [['succs', 'Successor Details was read instead: it also gives the type and lag']] : []),
  ] as [Field, string][]) {
    if (F.has(f)) ex.add({ severity: 'info', entity: f === 'baselineDuration' ? 'baseline' : 'relationship', field: `Column "${cellText(sheet.grid[header.row][F.get(f)!] ?? null) || f}"`, disposition: 'dropped', message })
  }
  // Columns that were not mapped: one record per column, counting the cells that carried data.
  for (const c of header.ignoredCols) {
    if (!c.duplicate && isCostColumn(c.label)) continue
    const filled = dataRows.map((r, i) => ({ r, i })).filter(({ r }) => cellText(r[c.col] ?? null) !== '')
    ex.add({
      severity: filled.length ? 'warning' : 'info', entity: 'other', field: `Column "${c.label}"`, disposition: 'dropped', count: Math.max(1, filled.length),
      examples: filled.map(({ r, i }) => rowKey(r, i)),
      message: c.duplicate ? 'Duplicate column: an earlier column already supplies this field' : `Unrecognized column: ${filled.length} cell${filled.length === 1 ? '' : 's'} with data not imported`,
    })
  }

  // Cells of the schedule's own columns that Excel left without a value.
  const mapped = new Set(F.values())
  const noValue = (sheet.noValue ?? []).filter(c => mapped.has(c.col) && c.row > header.row + 1)
  if (noValue.length) {
    const shown = noValue.map(c => `row ${c.row}, ${cellText(sheet.grid[header.row][c.col] ?? null) || `column ${c.col + 1}`} (${c.what === 'formula' ? 'formula not calculated' : c.what})`)
    warn(0, `${plural(noValue.length, 'cell')} of the schedule ${noValue.length === 1 ? 'holds' : 'hold'} an error or a formula that was never calculated, and ${noValue.length === 1 ? 'was' : 'were'} read as blank: ${listed(shown, 3)}. Open the file in Excel, let it calculate, save and upload it again.`)
    ex.add({ severity: 'loss', lead: true, entity: 'activity', field: 'Cells without a value', disposition: 'dropped', count: noValue.length, examples: shown, message: 'The cell holds an error or an uncalculated formula; it was read as blank' })
  }

  /* how the file writes numbers and dates, decided once for all rows */
  const timeFields = (['duration', 'remaining', 'totalFloat', 'freeFloat'] as Field[]).filter(f => F.has(f))
  const numberTexts = dataRows.flatMap(r => [...timeFields, 'pct' as Field].map(f => ({ r, v: get(r, f) }))).filter((c): c is { r: Cell[]; v: string } => typeof c.v === 'string')
  const commas = numberTexts.filter(c => usesDecimalComma(c.v))
  // A semicolon file has a decimal comma, but only a cell that uses one shows that points separate thousands.
  const decimalComma = commas.length > 0 || !!sheet.semicolons
  const numbers: NumberStyle = { decimalComma, pointGroups: commas.length > 0 }
  if (commas.length) ex.add({ severity: 'warning', entity: 'activity', field: 'Decimal comma', disposition: 'converted', count: commas.length, examples: commas.map(c => `${txt(c.r, 'code') || txt(c.r, 'name')} (${c.v.trim()})`), message: 'A comma before one or two digits was read as a decimal sign (2,5 = 2.5)' })
  const grouped = decimalComma ? numberTexts.filter(c => looksGrouped(c.v)) : []
  if (grouped.length) {
    warn(0, `Numbers such as ${grouped[0].v.trim()} were read with a decimal comma (${parseNumber(grouped[0].v.replace(/[^\d.,+-]/g, ''), numbers)}), like the rest of this file. Check them if the comma is a thousands separator.`)
    ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Decimal comma or thousands', disposition: 'converted', count: grouped.length, examples: grouped.map(c => `${txt(c.r, 'code') || txt(c.r, 'name')} (${c.v.trim()})`), message: 'A comma before three digits was read as a decimal sign, because the rest of the file uses one' })
  }
  const LAG_POINT = /(?:FS|SS|FF|SF)[\s:]*[+-]?\s*[1-9]\d{0,2}\.\d{3}(?!\d)|[+-]\s*[1-9]\d{0,2}\.\d{3}(?!\d)/i
  const lagTexts = numbers.pointGroups ? dataRows.flatMap(r => (['preds', 'succs', 'predDetails', 'succDetails'] as Field[]).map(f => ({ r, v: txt(r, f) }))).filter(c => LAG_POINT.test(c.v)) : []
  const pointed = numbers.pointGroups ? [...numberTexts.filter(c => looksPointGrouped(c.v)), ...lagTexts] : []
  if (pointed.length) {
    warn(0, `Numbers such as ${pointed[0].v.trim()} were read with the point as a thousands separator (1.250 = 1250), because this file writes decimals with a comma. Check them.`)
    ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Point as thousands', disposition: 'converted', count: pointed.length, examples: pointed.map(c => `${txt(c.r, 'code') || txt(c.r, 'name')} (${c.v.trim()})`), message: 'A point before three digits was read as a thousands separator, because the rest of the file uses a decimal comma' })
  }

  /* units: a bare number under an hours, weeks or months title is in that unit; a value with its own unit keeps it */
  const units = new Map<Field, ColumnUnit>()
  for (const f of timeFields) {
    const u = unitNear(sheet.grid, header.row, F.get(f)!)
    const title = cellText(sheet.grid[header.row][F.get(f)!] ?? null)
    if (u.unit) units.set(f, u.unit)
    else if (u.unknown) {
      warn(0, `The unit in the title "${title}" is not one RunF9 knows, so its numbers were read as work days.`)
      ex.add({ severity: 'warning', entity: 'activity', lead: true, field: `Column "${title}"`, disposition: 'defaulted', count: Math.max(1, dataRows.filter(r => txt(r, f)).length), message: `Unknown unit "${u.unknown}": the numbers were read as work days` })
    }
    if (u.unit && u.unit !== 'd') {
      const bare = dataRows.filter(r => readDuration(get(r, f), numbers)?.unit === '')
      if (!bare.length) continue
      const how = u.unit === 'h' ? 'hours were divided by the calendar\'s hours per day' : u.unit === 'cd' ? 'calendar days became the work days they cover from the start date, or the calendar\'s share of a week without one' : `${UNIT_NAME[u.unit]} became work days (${u.unit === 'w' ? '5 a week' : u.unit === 'mo' ? '20 a month' : '480 minutes a day'})`
      if (u.unit !== 'h') warn(0, `"${title || f}" is in ${UNIT_NAME[u.unit]}: ${how}.`)
      ex.add({ severity: u.unit === 'h' ? 'info' : 'warning', entity: 'activity', lead: true, field: `Column "${title || f}"`, disposition: 'converted', count: bare.length, examples: bare.map(r => `${txt(r, 'code') || txt(r, 'name')} (${txt(r, f)})`), message: `The column is in ${UNIT_NAME[u.unit]}: ${how}` })
    }
  }
  /** A cell of a duration or float column in work days; calendar days are counted from `start` when it is given. */
  const days = (v: Cell, f: Field, cal: WorkCalendar, start: string | null = null): number | null => {
    const d = readDuration(v, { ...numbers, workDaysPerWeek: cal.workDays.length })
    if (!d) return null
    if (d.elapsedDays !== undefined) return start ? calendarSpanWorkDays(d.elapsedDays, start, cal) : d.days
    const u = d.unit === '' ? units.get(f) : undefined
    if (!u || u === 'd') return d.days
    return u === 'h' ? round2(d.days / cal.hoursPerDay) : u === 'cd' ? calendarSpanWorkDays(d.days, start, cal) : round2(d.days * UNIT_DAYS[u])
  }

  const titleDates = findDataDates(sheet.grid.slice(0, header.top))
  const calNamed = (name: string) => (name ? inferCalendar(name) : DEFAULT_CALENDAR)
  const samples: DateSample[] = dataRows.map(r => ({ texts: DATE_FIELDS.map(([f]) => get(r, f)), start: get(r, 'start'), finish: get(r, 'finish'), days: days(get(r, 'duration'), 'duration', calNamed(txt(r, 'calendar'))) }))
  samples.push({ texts: dataRows.map(r => get(r, 'dataDate')) }, { texts: titleDates.map(d => d.value), title: true })
  const { style: dateStyle, note: dateNote } = readDateStyle(samples)
  if (dateNote) {
    warn(0, dateNote)
    ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Date order', disposition: 'converted', count: Math.max(1, dataRows.length), message: dateNote })
  }
  for (const [f, label] of DATE_FIELDS) {
    // Excel opened with US settings turns 05/01 into a date and leaves 13/01 as text: both in one column means some may be swapped.
    const cells = dataRows.map(r => get(r, f))
    const asText = cells.filter((v): v is string => typeof v === 'string' && /^\s*\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/.test(v))
    const asDate = cells.filter(v => v instanceof Date).length
    if (asText.length && asDate) {
      warn(0, `The ${label} column mixes ${plural(asDate, 'real Excel date')} with ${plural(asText.length, 'date')} typed as text (${asText[0].trim()}). Excel may have swapped day and month in the real ones; check them against the source.`)
      ex.add({ severity: 'warning', entity: 'activity', lead: true, field: `${label} (mixed)`, disposition: 'converted', count: asText.length, examples: asText.map(s => s.trim()), message: 'The column holds both real dates and dates typed as text' })
    }
  }
  const date = (row: Cell[], f: Field) => parseDateCell(get(row, f), dateStyle)

  // Percent columns may hold fractions (0.5) when formatted as % in Excel
  let pctIsFraction = false
  if (F.has('pct')) {
    const nums = dataRows.map(r => get(r, 'pct')).filter((v): v is number => typeof v === 'number')
    pctIsFraction = nums.length > 0 && nums.every(n => n <= 1) && nums.some(n => n > 0)
  }
  const parsePct = (v: Cell): number => {
    if (typeof v === 'number') return pctIsFraction ? round2(v * 100) : v
    const s = cellText(v).replace('%', '')
    const n = parseNumber(s, numbers) ?? parseFloat(s)
    return isNaN(n) ? 0 : n
  }

  /* rows: drop repeated titles and deleted rows, then tell work from the headings above it */
  const headerTexts = new Set([header.top, header.row].flatMap(r => sheet.grid[r]).map(c => normHeader(cellText(c))))
  let deleted = 0
  const rows: SheetRow[] = []
  dataRows.forEach((row, idx) => {
    const code = txt(row, 'code')
    const name = txt(row, 'name')
    const rowNum = header.row + idx + 2 // 1-based sheet row
    if (!code && !name) {
      const dated = DATE_FIELDS.filter(([f]) => f === 'start' || f === 'finish').map(([f]) => txt(row, f)).filter(t => t && !matchHeader(t))
      if (dated.length) ex.add({ severity: 'loss', entity: 'activity', field: 'Rows without an ID or name', disposition: 'dropped', example: `row ${rowNum} (${dated.join(' – ')})`, message: 'A row with dates but no activity ID or name was not imported' })
      return
    }
    // A repeated header row repeats several column titles; one cell that happens to read "Finish" or "Start" is an activity.
    if (headerTexts.has(normHeader(code || name)) && matchHeader(code || name) && row.filter(c => { const t = cellText(c); return !!t && headerTexts.has(normHeader(t)) }).length >= 2) return
    // The other row of a two-row P6 header (field names above titles, or titles below field names)
    if (matchHeader(code) === 'code' && (!name || matchHeader(name) === 'name')) return
    // P6 import: rows marked "Delete This Row" are deleted, not imported
    if (F.has('deleteFlag') && /^(y|yes|true|1|x|d|del|delete)$/i.test(txt(row, 'deleteFlag'))) { deleted++; return }
    rows.push({ row, rowNum, n: rows.length + 1, code, name, kind: 'work', group: '', parents: [] })
  })
  // A duration that is there but has no value does not make its row a heading.
  const broken = new Set(noValue.filter(c => c.col === F.get('duration')).map(c => sheet.grid[c.row - 1]))
  const arranged = arrangeRows(rows, { has: f => F.has(f), text: (row, f) => (f === 'duration' && broken.has(row) ? '?' : txt(row, f)), date, filled: (r, f) => !isBlankDate(get(r, f)), raw: get, bold: row => !!sheet.bold?.has(row) })
  const byKind = (k: SheetRow['kind']) => rows.filter(r => r.kind === k)
  const label = (r: SheetRow) => r.name || r.code
  const summaries = byKind('summary'), inactive = byKind('inactive'), bands = byKind('band')
  if (summaries.length) warn(2, `${plural(summaries.length, 'summary row')} (${listed(summaries.map(label), 3)}) ${summaries.length === 1 ? 'was' : 'were'} read as the WBS above the work, not as work`)
  if (inactive.length) {
    warn(1, `${inactive.length} inactive task${inactive.length === 1 ? ' was' : 's were'} left out (MS Project does not schedule inactive tasks): ${listed(inactive.map(label))}`)
    ex.add({ severity: 'loss', entity: 'activity', field: 'Active', disposition: 'dropped', count: inactive.length, examples: inactive.map(label), message: 'Inactive tasks left out (MS Project does not schedule them)' })
  }
  // Nothing marks these rows as titles, only their dates: work may have been taken out, so it ranks with the losses.
  if (arranged.guessedBands.length) warn(1, `${plural(arranged.guessedBands.length, 'row')} without ${arranged.guessedBands.every(b => !b.name) ? 'a name' : arranged.guessedBands.every(b => !b.code) ? 'an ID' : 'an ID, a name or a duration'} (${listed(arranged.guessedBands.map(label), 3)}) ${arranged.guessedBands.length === 1 ? 'was' : 'were'} read as group titles, not as work, because ${arranged.guessedBands.length === 1 ? 'its dates sum' : 'their dates sum'} up the rows below. Check that no activity is missing.`)
  if (arranged.guessedBands.length) ex.add({ severity: 'loss', entity: 'activity', field: 'Rows taken as group titles', disposition: 'converted', count: arranged.guessedBands.length, examples: arranged.guessedBands.map(label), message: 'Rows without an ID, a name or a duration whose dates sum up the rows below were read as titles, not imported as activities' })
  const sure = bands.filter(b => !arranged.guessedBands.includes(b))
  if (summaries.length + sure.length) ex.add({ severity: summaries.length ? 'warning' : 'info', entity: 'activity', field: 'Grouping rows', disposition: 'converted', count: summaries.length + sure.length, examples: [...summaries, ...sure].map(label), message: 'Band / summary rows were read as the WBS of the activities below them' })
  if (arranged.outlineBroken) {
    warn(0, `The outline levels do not fit the rows below them, so this sheet looks sorted or filtered, or the levels are not an outline. Summary rows could not be told from work${summaries.length ? ' except where the Summary column marks them' : ' and were imported as activities'}. Export it again unsorted, with all rows shown.`)
    ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Outline Level', disposition: 'dropped', count: rows.length, message: 'Outline levels out of order (sorted or filtered sheet): summary rows could not be recognized from them' })
  }

  if (arranged.unprovenSummaries.length) {
    warn(1, `${plural(arranged.unprovenSummaries.length, 'row')} (${listed(arranged.unprovenSummaries.map(label), 3)}) ${arranged.unprovenSummaries.length === 1 ? 'has' : 'have'} deeper rows below but also a duration and logic, and the sheet has no dates to tell a summary from work: imported as activities. If they are summaries, export the Summary column or the dates too.`)
    ex.add({ severity: 'warning', entity: 'activity', field: 'Outline Level (possible summaries)', disposition: 'converted', count: arranged.unprovenSummaries.length, examples: arranged.unprovenSummaries.map(label), message: 'Rows with deeper rows below them were imported as activities: they have a duration and logic, and no dates show that they are summaries' })
  }

  const activities: Activity[] = []
  const calendars = new Map<string, WorkCalendar>()
  // The workbook's default calendar counts even when no activity uses it: lag can be counted on it.
  const ownDefault = ownCalendars?.get(ownSettings?.defaultCalendar ?? '')
  if (ownDefault) calendars.set(ownDefault.name, ownDefault)
  const calOf = (a: Activity) => (a.calendarId ? calendars.get(a.calendarId) : undefined) ?? ownDefault ?? DEFAULT_CALENDAR
  /** What a logic reference can point at: an activity, a summary (standing for the work under it) or an inactive task. */
  interface Node { row: SheetRow; leaves: Activity[] }
  const nodes: Node[] = []
  const nodeOf = new Map<SheetRow, Node>()
  const resourceRows: { act: Activity; resources: string; units: Cell; hoursPerDay: number }[] = []
  const unread = new Map<string, string[]>()
  let computedDurations = 0, filledDurations = 0
  const spans: Span[] = []
  const openHeadings: string[] = []

  for (const x of rows) {
    if (x.kind === 'band') continue
    const { row, rowNum, code, name } = x
    const node: Node = { row: x, leaves: [] }
    nodes.push(node)
    nodeOf.set(x, node)
    if (x.kind !== 'work') continue
    const exId = code || name
    // A cell with something in it that is not a date is a loss the user must hear about, never a silent blank.
    for (const [f, title] of DATE_FIELDS) {
      const v = get(row, f)
      if (isBlankDate(v) || date(row, f)) continue
      if (!unread.has(title)) unread.set(title, [])
      unread.get(title)!.push(`${exId} (${cellText(v)})`)
    }
    const durCell = get(row, 'duration')
    const start = date(row, 'start')
    const finish = date(row, 'finish')
    const calName = txt(row, 'calendar')
    if (calName && !calendars.has(calName)) calendars.set(calName, calendarNamed(calName))
    const cal = (calName && calendars.get(calName)) || ownDefault || DEFAULT_CALENDAR
    const typeLabel = parseTypeLabel(txt(row, 'type'))
    let duration = days(durCell, 'duration', cal, start)
    // A row whose WBS code leads the codes below it, without a duration of its own: its dates are not work.
    if (duration === null && x.leads) openHeadings.push(name || code)
    else if (duration === null && start && finish) {
      if (!F.has('duration')) { duration = weekdaysInclusive(start, finish); computedDurations++ }
      // A blank or unreadable duration between two different dates is their span, not zero.
      else if (finish > start && typeLabel !== 'milestone') {
        duration = weekdaysInclusive(start, finish)
        filledDurations++
        ex.add({ severity: 'warning', entity: 'activity', field: 'Duration', disposition: 'defaulted', example: cellText(durCell) ? `${exId} (${cellText(durCell)})` : exId, message: 'Blank or unreadable duration: the Monday–Friday days between Start and Finish were used, or 0 days without both dates' })
      }
    }
    const pct = parsePct(get(row, 'pct'))
    // P6 exports mark actual dates in the Start/Finish columns with a trailing " A"
    const actualMark = (c: Cell) => typeof c === 'string' && /\s+A\s*$/.test(c)
    const actualStart = date(row, 'actualStart') ?? (actualMark(get(row, 'start')) ? start : null)
    const actualFinish = date(row, 'actualFinish') ?? (actualMark(get(row, 'finish')) ? finish : null)
    let status: Activity['status'] = parseStatusLabel(txt(row, 'status')) ?? 'not_started'
    if (actualFinish || pct >= 100) status = 'complete'
    else if (status === 'not_started' && (actualStart || pct > 0)) status = 'in_progress'

    let activityType: Activity['activityType'] = typeLabel ?? 'task'
    if (F.has('milestone') && truthy(get(row, 'milestone'))) activityType = 'milestone'
    if (activityType === 'task' && duration === 0) activityType = 'milestone'

    const tf = days(get(row, 'totalFloat'), 'totalFloat', cal)
    const ff = days(get(row, 'freeFloat'), 'freeFloat', cal)
    // Work that has not started has its remaining days ahead of its start; the rest of started work has no known start.
    const rd = days(get(row, 'remaining'), 'remaining', cal, status === 'not_started' ? start : null)
    const isCritical = F.has('critical')
      ? truthy(get(row, 'critical'))
      : tf !== null && tf <= 0 && status !== 'complete'

    const cLabel = txt(row, 'constraint')
    const cType = constraintFromLabel(cLabel)
    const cDate = date(row, 'constraintDate')
    let constraintType: string | null = null
    let constraintDate: string | null = null
    if (cType === 'ALAP') {
      warn(1, `Row ${rowNum}: As Late As Possible constraint ignored`)
      ex.add({ severity: 'loss', entity: 'constraint', field: 'Constraint=ALAP', disposition: 'dropped', example: exId, message: 'As Late As Possible is not modeled; the activity is scheduled as soon as possible' })
    } else if (cType && cDate) { constraintType = cType; constraintDate = cDate }
    else if (cType) {
      warn(1, `Row ${rowNum}: constraint "${cLabel}" has no date; ignored`)
      ex.add({ severity: 'loss', entity: 'constraint', field: 'Constraint Date', disposition: 'dropped', example: exId, message: 'Constraint without a date was ignored' })
    } else if (cLabel && !/^(none|asap|as soon as possible)$/i.test(cLabel)) {
      warn(1, `Row ${rowNum}: unrecognized constraint "${cLabel}"`)
      ex.add({ severity: 'loss', entity: 'constraint', field: 'Constraint', disposition: 'dropped', example: `${exId} (${cLabel})`, message: 'Unrecognized constraint type was ignored' })
    }
    const written = typeof durCell === 'string' ? readDuration(durCell, numbers) : null
    if (duration === null && cellText(durCell) !== '') ex.add({ severity: 'warning', entity: 'activity', field: 'Duration', disposition: 'defaulted', example: `${exId} (${cellText(durCell)})`, message: 'Unreadable duration; 0 days used' })
    else if (written?.elapsedDays !== undefined) ex.add({ severity: 'warning', entity: 'activity', field: 'Duration (elapsed)', disposition: 'converted', example: `${exId} (${cellText(durCell)} = ${duration} work days)`, message: 'Elapsed (calendar) duration converted to the work days it covers from its start, or at the calendar\'s days per week without one' })
    else if (written && written.unit && !/^(d|dy|dys|days?|wds?)$/.test(written.unit)) ex.add({ severity: 'info', entity: 'activity', field: 'Duration', disposition: 'converted', example: `${exId} (${cellText(durCell)})`, message: 'Duration in hours, weeks or months converted to work days (8 h, 5 d, 20 d)' })
    if (duration && start && finish && finish >= start && status !== 'in_progress' && activityType === 'task' && F.has('duration') && cellText(durCell)) {
      spans.push({ id: exId, days: duration, work: countWorkDaysInclusive(start, finish, cal), all: Math.round((Date.parse(finish) - Date.parse(start)) / 86_400_000) + 1 })
    }

    const own = ownWbs?.byCode.get(txt(row, 'wbs'))
    const act = makeActivity(scheduleId, {
      // Without an ID column, logic refers to a task by its row number in the table.
      activityId: code || String(F.has('code') ? activities.length + 1 : x.n),
      name: name || code,
      wbs: own ? own.wbs : (x.parents.length ? x.group : txt(row, 'wbs')) || x.group,
      ...(own?.id ? { wbsId: own.id } : {}),
      duration: duration ?? 0,
      // No Remaining column: work in progress has the share of its duration that its percent complete leaves.
      remainingDuration: rd ?? (status === 'complete' ? 0 : status === 'in_progress' && pct > 0 && pct < 100 ? Math.max(1, round2(((duration ?? 0) * (100 - pct)) / 100)) : duration ?? 0),
      percentComplete: pct,
      earlyStart: start,
      earlyFinish: finish,
      lateStart: date(row, 'lateStart'),
      lateFinish: date(row, 'lateFinish'),
      actualStart,
      actualFinish,
      baselineStart: date(row, 'baselineStart'),
      baselineFinish: date(row, 'baselineFinish'),
      totalFloat: tf ?? 0,
      freeFloat: ff ?? 0,
      isCritical,
      status,
      activityType,
      milestoneKind: activityType === 'milestone' ? milestoneKindOf(txt(row, 'type')) : null,
      calendarId: calName || null,
      constraintType,
      constraintDate,
      category: txt(row, 'category') || null,
      sourceId: code || String(F.has('code') ? activities.length + 1 : x.n),
    })
    activities.push(act)
    node.leaves.push(act)
    for (const p of x.parents) nodeOf.get(p)?.leaves.push(act)
    if (F.has('resource')) {
      const u = get(row, 'resourceUnits')
      resourceRows.push({ act, resources: txt(row, 'resource'), units: typeof u === 'string' && decimalComma ? parseNumber(u, numbers) ?? u : u, hoursPerDay: cal.hoursPerDay })
    }
  }

  if (unread.size) {
    const total = [...unread.values()].reduce((n, v) => n + v.length, 0)
    warn(0, `${plural(total, 'date')} could not be read and ${total === 1 ? 'was' : 'were'} left blank: ${[...unread].slice(0, 4).map(([f, v]) => `${f} of ${listed(v, 3)}`).join('; ')}`)
    for (const [f, v] of unread) ex.add({ severity: 'loss', entity: 'activity', field: f, disposition: 'dropped', count: v.length, examples: v, message: 'The cell holds something that is not a date RunF9 can read; it was left blank' })
  }
  // Durations far from the file's own dates point at a wrong unit (weeks or hours read as days).
  const off = spanCheck(spans, 'sheet')
  if (off) { warn(0, off.text); ex.add(off.record) }
  if (computedDurations) {
    warn(1, `No duration column: ${computedDurations} durations computed as Mon–Fri days between Start and Finish`)
    ex.add({ severity: 'warning', entity: 'activity', field: 'Duration', disposition: 'defaulted', count: computedDurations, message: 'No duration column: durations computed as Monday–Friday days between Start and Finish' })
  }
  if (openHeadings.length) {
    const one = openHeadings.length === 1
    warn(1, `${plural(openHeadings.length, 'row')} without a duration (${listed(openHeadings, 3)}) ${one ? 'has a WBS code' : 'have WBS codes'} above other rows, but ${one ? 'its dates do' : 'their dates do'} not match the rows below: imported with 0 days. Check whether ${one ? 'it is a heading' : 'they are headings'}.`)
    ex.add({ severity: 'warning', entity: 'activity', field: 'WBS headings without a duration', disposition: 'defaulted', count: openHeadings.length, examples: openHeadings, message: 'The WBS code leads the codes of other rows and the duration is blank, but the dates do not sum up those rows; 0 days used' })
  }
  if (filledDurations) warn(1, `${plural(filledDurations, 'blank or unreadable duration')} computed as Mon–Fri days between Start and Finish`)
  const inferred = Array.from(calendars.keys()).filter(n => !ownCalendars?.has(n))
  if (inferred.length) {
    warn(2, `Calendar definitions inferred from names only (${inferred.join(', ')}); verify work days, hours and holidays`)
    ex.add({ severity: 'warning', entity: 'calendar', field: 'Calendar', disposition: 'defaulted', count: inferred.length, examples: inferred, message: 'Calendars inferred from their names only (work days and hours); no holidays' })
  } else if (!calendars.size) ex.add({ severity: 'info', entity: 'calendar', field: 'Calendar', disposition: 'defaulted', message: 'No calendar column: activities use the standard Monday–Friday, 8-hour calendar' })

  /* resolve logic */
  const byCode = new Map<string, Node>()
  const byCodeLower = new Map<string, Node>()
  const byRow = new Map<number, Node>()
  const duplicateIds = new Set<string>()
  for (const n of nodes) {
    const id = n.row.kind === 'work' ? n.leaves[0].activityId : n.row.code
    byRow.set(n.row.n, n)
    if (!id) continue
    if (byCode.has(id)) duplicateIds.add(id)
    else byCode.set(id, n)
    if (!byCodeLower.has(id.toLowerCase())) byCodeLower.set(id.toLowerCase(), n)
  }
  if (duplicateIds.size) {
    warn(1, `${duplicateIds.size} activity ID${duplicateIds.size === 1 ? ' is' : 's are'} used on more than one row (${[...duplicateIds].slice(0, 5).join(', ')}); logic points at the first row with that ID, and comparisons between updates may match the wrong one`)
    ex.add({ severity: 'warning', entity: 'activity', field: 'Activity ID', disposition: 'defaulted', count: duplicateIds.size, example: [...duplicateIds][0], message: 'The same activity ID is used on more than one row' })
  }
  const resolve = (ref: string): Node | undefined => {
    const r = ref.trim()
    const hit = byCode.get(r) ?? byCodeLower.get(r.toLowerCase())
    if (hit) return hit
    if (!F.has('code') && /^\d+$/.test(r)) return byRow.get(parseInt(r, 10))
    return undefined
  }
  const relationships: Relationship[] = []
  const seen = new Set<string>()
  const unresolved: string[] = []
  let summaryLinks = 0
  const idOf = (n: Node) => (n.row.kind === 'work' ? n.leaves[0].activityId : n.row.code || label(n.row))
  /** Links two rows. A summary stands for the work under it; a link to an inactive task goes with the task. */
  const link = (p: Node, s: Node, type: Relationship['type'], lagOf: (pred: Activity) => number, field: string) => {
    const pair = `${idOf(p)} -> ${idOf(s)}`
    if (p.row.kind === 'inactive' || s.row.kind === 'inactive') {
      ex.add({ severity: 'info', entity: 'relationship', field: `${field} (inactive tasks)`, disposition: 'dropped', example: pair, message: 'Links to and from inactive tasks were left out with them' })
      return
    }
    if (p.row.kind === 'summary' || s.row.kind === 'summary') {
      const own = s.row.parents.includes(p.row) || p.row.parents.includes(s.row)
      if (own || !p.leaves.length || !s.leaves.length || p.leaves.length * s.leaves.length > MAX_SUMMARY_LINKS) {
        unresolved.push(`${pair} (summary row)`)
        ex.add({ severity: 'loss', entity: 'relationship', field: `${field} (summary row)`, disposition: 'dropped', example: pair, message: 'Link on a summary row could not be applied to its work' })
        return
      }
      summaryLinks++
      ex.add({ severity: 'warning', entity: 'relationship', field: `${field} (summary row)`, disposition: 'converted', example: pair, message: 'Link on a summary row applied to each activity under it' })
    }
    for (const a of p.leaves) for (const b of s.leaves) {
      const key = `${a.id}|${b.id}|${type}`
      if (a === b || seen.has(key)) continue
      seen.add(key)
      relationships.push({ id: uuid(), scheduleId, predecessorId: a.id, successorId: b.id, type, lag: lagOf(a) })
    }
  }
  /** The lag of a written reference in work days, saying so when it had to be worked out. */
  const writtenLag = (cand: PredRef, field: string, shown: string) => (pred: Activity): number => {
    if (cand.unreadable) ex.add({ severity: 'warning', entity: 'relationship', field: `${field} (lag)`, disposition: 'defaulted', example: shown, message: 'Unreadable lag; 0 days used' })
    let elapsed = cand.elapsedDays
    if (cand.percent !== undefined) {
      const share = (cand.percent / 100) * pred.duration
      if (!cand.elapsedPercent) {
        ex.add({ severity: 'warning', entity: 'relationship', field: `${field} (percent lag)`, disposition: 'converted', example: `${shown} = ${round2(share)} work days`, message: 'Percentage lag converted to work days of the predecessor\'s duration' })
        return round2(share)
      }
      elapsed = (share * calOf(pred).hoursPerDay) / 24
    }
    if (elapsed === undefined) return cand.lag
    const lag = elapsedLagDays(elapsed, cand.type, { start: pred.actualStart ?? pred.earlyStart, finish: pred.actualFinish ?? pred.earlyFinish, startMilestone: pred.milestoneKind === 'start' }, calOf(pred))
    ex.add({ severity: 'warning', entity: 'relationship', field: `${field} (elapsed lag)`, disposition: 'converted', example: `${shown} = ${lag} work days`, message: 'Elapsed (calendar) lag converted to the work days it covers on the predecessor\'s calendar' })
    return lag
  }
  const match = (token: string): { node: Node; cand: PredRef } | null => {
    // An activity ID that matches as written wins: "A1000-1" is that activity, not A1000 with a one-day lead.
    const exact = resolve(token)
    if (exact) return { node: exact, cand: { ref: token.trim(), type: 'FS', lag: 0 } }
    for (const cand of predCandidates(token, numbers)) { const node = resolve(cand.ref); if (node) return { node, cand } }
    return null
  }
  const addLinks = (self: Node, list: string, dir: 'pred' | 'succ') => {
    const field = dir === 'pred' ? 'Predecessors' : 'Successors'
    const tokens = splitList(list).flatMap(t => {
      if (!t.includes(',') || match(t)) return [t]
      // "A1010, A1020; A1030": commas used as separators too, when every part is an activity.
      const parts = t.split(',').map(s => s.trim()).filter(Boolean)
      return parts.every(p => match(p)) ? parts : [t]
    })
    for (const token of tokens) {
      const hit = match(token)
      if (!hit) {
        unresolved.push(`row ${self.row.rowNum} ${idOf(self)}: ${dir === 'pred' ? 'predecessor' : 'successor'} "${token}"`)
        ex.add({ severity: 'loss', entity: 'relationship', field, disposition: 'dropped', example: `${idOf(self)}: ${token}`, message: 'Logic reference to an activity not in the sheet (or unreadable) was skipped' })
      } else if (hit.node === self) {
        warn(1, `Row ${self.row.rowNum}: ${idOf(self)} references itself ("${token}"); skipped`)
        ex.add({ severity: 'loss', entity: 'relationship', field, disposition: 'dropped', example: `${idOf(self)}: ${token}`, message: 'Self-reference skipped' })
      } else {
        const [p, s] = dir === 'pred' ? [hit.node, self] : [self, hit.node]
        link(p, s, hit.cand.type, writtenLag(hit.cand, field, `${idOf(self)}: ${token}`), field)
      }
    }
  }
  for (const n of nodes) {
    // P6 "Predecessor Details" gives the type and lag that the plain column leaves out.
    const preds = txt(n.row.row, 'predDetails') || txt(n.row.row, 'preds'), succs = txt(n.row.row, 'succDetails') || txt(n.row.row, 'succs')
    if (preds) addLinks(n, preds, 'pred')
    if (succs) addLinks(n, succs, 'succ')
  }
  for (const { rows: relRows } of relSheets) {
    for (const r of relRows) {
      const p = resolve(r.pred)
      const s = resolve(r.succ)
      const pair = `${r.pred} -> ${r.succ}`
      if (!p || !s) {
        unresolved.push(`${r.sheet} row ${r.row}: ${!p ? `predecessor "${r.pred}"` : `successor "${r.succ}"`}`)
        ex.add({ severity: 'loss', entity: 'relationship', field: `${r.sheet} (relationships)`, disposition: 'dropped', example: pair, message: 'Relationship to an activity not in the activity sheet (or unreadable) was skipped' })
        continue
      }
      if (p === s) {
        ex.add({ severity: 'loss', entity: 'relationship', field: `${r.sheet} (relationships)`, disposition: 'dropped', example: pair, message: 'Self-reference skipped' })
        continue
      }
      if (!r.typeKnown) ex.add({ severity: 'warning', entity: 'relationship', field: `${r.sheet}.Relationship Type`, disposition: 'converted', example: `${pair} (${r.typeRaw})`, message: 'Unknown relationship type read as finish-to-start' })
      if (r.lag === null && cellText(r.lagRaw) !== '') ex.add({ severity: 'warning', entity: 'relationship', field: `${r.sheet}.Lag`, disposition: 'defaulted', example: pair, message: 'Unreadable lag; 0 days used' })
      // A bare number under P6's lag_hr_cnt (no title row) is hours on the predecessor's calendar.
      const bare = typeof r.lagRaw === 'number' || /^\s*[+-]?\d+(\.\d+)?\s*$/.test(cellText(r.lagRaw))
      // "3 edays": counted from the predecessor's dates, as an elapsed lag in a predecessor list is.
      const elapsedDays = bare ? undefined : readDuration(r.lagRaw)?.elapsedDays
// RunF9's own workbook: the lag goes on running around the clock, as it was exported.
      const own = !!ownSettings && elapsedDays !== undefined, from = relationships.length
      link(p, s, r.type, own ? () => elapsedDays : elapsedDays !== undefined ? writtenLag({ ref: r.pred, type: r.type, lag: r.lag ?? 0, elapsedDays }, r.sheet, pair) : a => (r.lag === null ? 0 : r.lagHours && bare ? round2(r.lag / calOf(a).hoursPerDay) : r.lag), r.sheet)
      if (own) for (const l of relationships.slice(from)) l.lagCalendar = '24h'
    }
  }
  if (summaryLinks) warn(1, `${plural(summaryLinks, 'link')} on summary rows ${summaryLinks === 1 ? 'was' : 'were'} applied to the activities under them`)
  if (deleted) {
    warn(2, `${deleted} row${deleted === 1 ? '' : 's'} marked "Delete This Row" ${deleted === 1 ? 'was' : 'were'} not imported (P6 deletes them on import)`)
    ex.add({ severity: 'info', entity: 'activity', field: 'Delete This Row', disposition: 'dropped', count: deleted, message: 'Rows marked for deletion in a P6 import sheet were not imported' })
  }
  if (unresolved.length) warn(1, `Unresolved logic references (${unresolved.length}): ${unresolved.slice(0, 50).join('; ')}${unresolved.length > 50 ? '; …' : ''}`)
  if (!(['preds', 'succs', 'predDetails', 'succDetails'] as Field[]).some(f => F.has(f)) && !relSheets.length) {
    warn(1, 'No Predecessors/Successors column: the spreadsheet carries no logic')
    ex.add({ severity: 'warning', entity: 'relationship', field: 'Predecessors', disposition: 'defaulted', count: Math.max(1, activities.length), message: 'No Predecessors/Successors column: the spreadsheet carries no logic' })
  }
  if (!F.has('constraint') && F.has('constraintDate')) ex.add({ severity: 'warning', entity: 'constraint', field: 'Constraint Date', disposition: 'dropped', message: 'Constraint dates without a constraint type column were not imported' })

  /* data date: stated above the table, or in a column that says the same on every row */
  let dataDate: string | null = ownSettings?.dataDate ?? null
  if (!dataDate && titleDates.length) {
    const stated = agreedDataDate(titleDates, v => parseDateCell(v, dateStyle)), titleDate = stated.from ?? titleDates[0]
    dataDate = stated.date
    if (stated.differ.length) {
      warn(0, `The text above the table gives different data dates (${stated.differ.map(d => fmtDate(d)).join(', ')}), so none was used. Set the data date.`)
      ex.add({ severity: 'loss', entity: 'project', lead: true, field: 'Data date', disposition: 'dropped', count: stated.differ.length, examples: stated.differ, message: 'The text above the table gives different data dates; none was used' })
    } else if (dataDate) ex.add({ severity: 'info', entity: 'project', lead: true, field: 'Data date', disposition: 'converted', example: `${titleDate.label}: ${cellText(titleDate.value)}`, message: 'The data date was read from the text above the table' })
    else {
      warn(0, `The data date "${cellText(titleDate.value)}" could not be read.`)
      ex.add({ severity: 'loss', entity: 'project', lead: true, field: 'Data date', disposition: 'dropped', example: cellText(titleDate.value), message: 'The data date above the table could not be read' })
    }
  }
  if (!dataDate && F.has('dataDate')) {
    const stated = new Set(rows.map(r => date(r.row, 'dataDate')).filter((d): d is string => !!d))
    if (stated.size === 1) {
      dataDate = [...stated][0]
      ex.add({ severity: 'info', entity: 'project', lead: true, field: 'Data date', disposition: 'converted', example: dataDate, message: 'The data date was read from its column' })
    } else if (stated.size > 1) {
      warn(0, `The data date column holds ${stated.size} different dates, so none was used.`)
      ex.add({ severity: 'loss', entity: 'project', lead: true, field: 'Data date', disposition: 'dropped', count: stated.size, examples: [...stated], message: 'The data date column holds different dates; none was used' })
    }
  }
  const lastActual = activities.flatMap(a => [a.actualStart, a.actualFinish]).filter((d): d is string => !!d).sort().pop()
  if (dataDate && lastActual && lastActual > dataDate) {
    warn(0, `The data date is ${fmtDate(dataDate)}, but the sheet has actual dates up to ${fmtDate(lastActual)}. Check the data date.`)
    ex.add({ severity: 'warning', entity: 'project', lead: true, field: 'Data date against actual dates', disposition: 'converted', example: lastActual, message: 'Actual dates later than the data date' })
  }
  const needsDataDate = !dataDate && lacksDataDate(activities)
  if (needsDataDate) noteMissingDataDate(ex, activities, t => warn(0, t))

  const starts = activities.map(a => a.actualStart || a.earlyStart).filter((d): d is string => !!d).sort()
  const finishes = activities.map(a => a.actualFinish || a.earlyFinish).filter((d): d is string => !!d).sort()
  const calList = Array.from(calendars.values())
  const baseName = fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')

  const projectStart = ownSettings?.projectStart ?? starts[0] ?? null
  const options = ownSettings ? applyExactSheet(sheets, { activities, relationships, calendars: calList, dataDate, projectStart, mustFinishBy: ownSettings.mustFinishBy ?? null }) : null

  return {
    ...(options ? { options } : {}),
    projectName: baseName || sheet.name || 'Imported Schedule',
    dataDate,
    needsDataDate,
    projectStart,
    ...(ownSettings ? { progressMode: ownSettings.progressMode, mustFinishBy: ownSettings.mustFinishBy ?? null } : {}),
    projectFinish: finishes[finishes.length - 1] ?? null,
    activities,
    relationships,
    calendars: calList,
    defaultCalendarId: ownDefault ? ownDefault.id : calList.length ? mostCommonCalendar(activities) : null,
    warnings: ranked.sort((a, b) => a.rank - b.rank).map(w => w.text),
    exceptions: ex.report(),
    sourceType: isCsv ? 'csv' : 'excel',
    ...(ownWbs ? { wbsNodes: ownWbs.nodes, wbsProject: ownWbs.project } : {}),
    resources: spreadsheetResourceData(resourceRows, isCsv ? 'csv' : 'excel'),
  }
}

const hasProgress = (a: Activity) => !!a.actualStart || !!a.actualFinish || a.percentComplete > 0 || a.status !== 'not_started'
/** Some work has started and some is still open: the open work can only be placed with a data date. */
export const lacksDataDate = (activities: Activity[]) => activities.some(hasProgress) && activities.some(a => a.status !== 'complete')

/** Says that a file with progress gives no data date, and what that does to the forecast. */
/** How the alert begins; the upload route replaces it with its own, which goes away once a data date is set. */
export const NO_DATA_DATE_ALERT = 'This file shows progress but no data date.'
export function noteMissingDataDate(ex: ExceptionCollector, activities: Activity[], warn: (text: string) => void): void {
  const done = activities.filter(hasProgress)
  warn(`${NO_DATA_DATE_ALERT} Set the data date: until then, remaining work is scheduled from the actual starts and the logic alone, so the forecast can be weeks too early.`)
  ex.add({ severity: 'warning', lead: true, entity: 'project', field: 'Data date', disposition: 'defaulted', count: done.length, examples: done.map(a => a.activityId), message: 'The file shows progress but states no data date' })
}

function mostCommonCalendar(acts: Activity[]): string | null {
  const counts = new Map<string, number>()
  for (const a of acts) if (a.calendarId) counts.set(a.calendarId, (counts.get(a.calendarId) ?? 0) + 1)
  let best: string | null = null
  let n = 0
  for (const [k, v] of Array.from(counts.entries())) if (v > n) { best = k; n = v }
  return best
}

