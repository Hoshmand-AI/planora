// Analysis workbooks: update comparison (one sheet per change category), windows analysis, and the
// 3-week look-ahead. Each carries provenance in the workbook metadata and on a Provenance sheet
// (src/lib/export/provenance.ts): first in the analysis workbooks, last in the look-ahead, which is
// printed and handed to the field. Every sheet prints landscape, one page wide, with its header row
// repeated and page numbers. Text from uploaded files goes through neutralizeFormula,
// the same CSV-injection guard as the CSV exports, so it stays text if the sheet is saved as CSV.

import ExcelJS from 'exceljs'
import { workbookBytes } from './workbook'
import type { Activity, Relationship } from '@/lib/db'
import type { ActivityChange, ScheduleComparison } from '@/lib/analysis/compare'
import { describeCalendarChange } from '@/lib/analysis/compare'
import type { WindowsAnalysis } from '@/lib/analysis/windows'
import { windowDriverRows, windowsTableRows, WINDOWS_COLUMNS } from '@/lib/analysis/windows'
import { fmtDate, fmtDates } from '@/lib/format'
import { finishLabel } from '@/lib/analysis/finish-position'
import { EVM_PRINCIPLE_NOTE, percentTypeLabel, type EvmAnalysis, type EvmTrendPoint } from '@/lib/analysis/evm'
import type { ScheduleOptions } from '@/lib/planning/types'
import { constraintText } from '@/lib/planning/uploaded-edits'
import { neutralizeFormula } from './csv'
import { ELAPSED_NOTE, isCriticalBy, lagIsElapsed, lagText, num2 } from '@/lib/figures'
import { addProvenance, type Provenance } from './provenance'
import { markFilledSheet, type ExportMarking } from './markings'

const DATE_FMT = 'mm/dd/yyyy'
const ISO = /^\d{4}-\d{2}-\d{2}/
const toDate = (iso?: string | null) => (iso && ISO.test(iso) ? new Date(iso.slice(0, 10) + 'T00:00:00Z') : null)

export interface AnalysisColumn { header: string; key: string; width?: number; date?: boolean; /** Kept as calculated (money, indices), not rounded to hundredths */ exact?: boolean }

/** Strings are neutralized (formula injection) and ISO dates in text shown as MM/DD/YYYY. */
function safe(v: unknown): unknown {
  if (v == null) return ''
  if (typeof v === 'string') return neutralizeFormula(ISO.test(v) && v.length <= 10 ? fmtDate(v) : fmtDates(v))
  return typeof v === 'number' ? num2(v) : v
}

export function addAnalysisSheet(wb: ExcelJS.Workbook, name: string, cols: AnalysisColumn[], rows: Record<string, unknown>[]): ExcelJS.Worksheet {
  const ws = wb.addWorksheet(name.slice(0, 31))
  ws.columns = cols.map(c => ({ header: c.header, key: c.key, width: c.width ?? (c.date ? 12 : 18) }))
  for (const r of rows) {
    const out: Record<string, unknown> = {}
    for (const c of cols) out[c.key] = c.date ? toDate(r[c.key] as string | null) ?? '' : c.exact && typeof r[c.key] === 'number' ? r[c.key] : safe(r[c.key])
    ws.addRow(out)
  }
  // Long text stays inside its column: unwrapped it runs on, and fitting the sheet to one page then shrinks everything.
  cols.forEach((c, i) => { ws.getColumn(i + 1).alignment = (c.width ?? 0) >= 26 ? { wrapText: true, vertical: 'top' } : { vertical: 'top' } })
  const h = ws.getRow(1)
  h.font = { bold: true, color: { argb: 'FFFFFFFF' } }
  h.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2140' } }; c.alignment = { vertical: 'middle', wrapText: true } })
  h.height = 32
  cols.forEach((c, i) => { if (c.date) ws.getColumn(i + 1).numFmt = DATE_FMT })
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } }
  printSetup(ws, 1)
  return ws
}

/** Landscape, one page wide and as long as needed, rows 1 to `titleRows` on every page, "Page 1 of 3" in the footer. */
function printSetup(ws: ExcelJS.Worksheet, titleRows: number): void {
  ws.pageSetup = {
    ...ws.pageSetup, orientation: 'landscape', paperSize: undefined, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: `1:${titleRows}`,
    margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
  }
  ws.headerFooter = { oddFooter: '&L&8RunF9&R&8Page &P of &N' }
}

/**
 * CUI marking for a restricted schedule's workbook: the banner and designation as the first rows of
 * every sheet (headers, frozen panes and filters move down), and the banner in every sheet's print
 * header/footer. Call last.
 */
function markWorkbook(wb: ExcelJS.Workbook, m: ExportMarking | null | undefined): void {
  if (!m) return
  wb.worksheets.forEach(ws => { markFilledSheet(ws, m) })
}

/* ─── Update comparison ──────────────────────────────── */

/** Each finish with its activity: the date the movement below is measured on, then the last activity's. */
const finishText = (s: ScheduleComparison['before']) => (s.finishes?.length ? s.finishes.map(f => `${finishLabel(f).replace(/^\w/, x => x.toLowerCase())} ${fmtDate(f.date)}`).join(', ') : `forecast finish ${fmtDate(s.forecastFinish)}`)

export const COMPARISON_SHEETS = ['Summary', 'Added', 'Deleted', 'Durations', 'Dates', 'Constraints', 'Calendars', 'Logic', 'Actuals rewritten', 'Float erosion', 'Driving path', 'Other changes'] as const

/**
 * GET /api/schedules/compare?format=xlsx: one sheet per change category; every sheet's Before/After
 * headers name the update and its data date.
 */
export async function exportComparisonXlsx(c: ScheduleComparison, prov: Provenance, marking?: ExportMarking | null): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  addProvenance(wb, prov, `Update comparison ${c.before.version} vs ${c.after.version}`)
  const bLabel = `Before: ${c.before.version} (data date ${fmtDate(c.before.dataDate)})`
  const aLabel = `After: ${c.after.version} (data date ${fmtDate(c.after.dataDate)})`
  const dd = { beforeDataDate: c.before.dataDate, afterDataDate: c.after.dataDate }
  const ddCols: AnalysisColumn[] = [{ header: `Data date ${c.before.version}`, key: 'beforeDataDate', date: true }, { header: `Data date ${c.after.version}`, key: 'afterDataDate', date: true }]

  addAnalysisSheet(wb, 'Summary', [{ header: 'Item', key: 'k', width: 40 }, { header: 'Value', key: 'v', width: 110 }], [
    { k: 'Earlier update', v: `${c.before.version} — data date ${fmtDate(c.before.dataDate)}, ${finishText(c.before)}` },
    { k: 'Later update', v: `${c.after.version} — data date ${fmtDate(c.after.dataDate)}, ${finishText(c.after)}` },
    { k: `Finish movement (calendar days)${c.finishActivity ? `, on ${c.finishActivity}` : ''}`, v: c.finishMovement ?? '—' },
    ...(c.finishBasis.after ? [{ k: 'Constrained vs logic-driven finish (later)', v: `${c.finishBasis.after.type} ${fmtDate(c.finishBasis.after.constrainedFinish)} vs logic ${fmtDate(c.finishBasis.after.logicFinish)} (${c.finishBasis.after.days} wd)` }] : []),
    ...(c.windowAttribution ? [{ k: 'Logic-driven finish movement, windows attribution (cd)', v: c.windowAttribution.movement ?? '—' }, { k: 'Finish movement as scheduled, windows attribution (cd)', v: c.windowAttribution.asScheduledMovement ?? '—' }] : []),
    ...c.finishCauses.map((x, i) => ({ k: i === 0 ? 'Finish movement causes' : '', v: `${x.code ? `${x.code}: ` : ''}${x.days != null ? `${x.days > 0 ? '+' : ''}${x.days} cd${x.workDays != null ? ` (${x.workDays > 0 ? '+' : ''}${x.workDays} wd)` : ''} — ` : ''}${x.detail}` })),
    ...c.summary.map((x, i) => ({ k: i === 0 ? 'Summary' : '', v: x })),
  ])
  const actCols: AnalysisColumn[] = [{ header: 'Activity ID', key: 'code', width: 14 }, { header: 'Activity Name', key: 'name', width: 44 }, ...ddCols]
  addAnalysisSheet(wb, 'Added', actCols, c.added.map(x => ({ ...x, ...dd })))
  addAnalysisSheet(wb, 'Deleted', actCols, c.deleted.map(x => ({ ...x, ...dd })))
  const chCols: AnalysisColumn[] = [{ header: 'Activity ID', key: 'code', width: 14 }, { header: 'Activity Name', key: 'name', width: 44 }, { header: 'Calendar', key: 'calendar', width: 18 }, { header: 'Field', key: 'field', width: 16 },
    { header: bLabel, key: 'before', width: 26 }, { header: aLabel, key: 'after', width: 26 }, { header: 'Change', key: 'delta', width: 10 }, { header: 'Unit (wd = work days, cd = calendar days)', key: 'unit', width: 12 }, ...ddCols]
  const ch = (xs: ActivityChange[]) => xs.map(x => ({ code: x.code, name: x.name, calendar: x.calendar ?? '', field: x.field.replace(/_/g, ' '), before: x.before, after: x.after, delta: x.delta, unit: x.unit ?? '', ...dd }))
  const by = (...f: ActivityChange['field'][]) => c.changes.filter(x => f.includes(x.field))
  addAnalysisSheet(wb, 'Durations', chCols, ch(by('duration', 'remaining')))
  addAnalysisSheet(wb, 'Dates', chCols, ch(by('start', 'finish')))
  addAnalysisSheet(wb, 'Constraints', chCols, ch(by('constraint')))
  addAnalysisSheet(wb, 'Calendars', chCols, [
    ...ch(by('calendar')),
    ...c.calendarChanges.map(k => ({ code: '', name: describeCalendarChange(k), calendar: k.calendar, field: `calendar ${k.field.replace(/_/g, ' ')}`, before: k.before, after: k.after, delta: null, ...dd })),
  ])
  // A number of work days, or "3ed" for a lag that runs around the clock.
  const lag = (l: { lag: number; elapsed?: boolean }) => (l.elapsed && l.lag ? `${num2(l.lag)}ed` : num2(l.lag))
  addAnalysisSheet(wb, 'Logic', [{ header: 'Change', key: 'kind', width: 14 }, { header: 'Predecessor', key: 'pred', width: 14 }, { header: 'Successor', key: 'succ', width: 14 }, { header: 'Type', key: 'type', width: 8 },
    { header: `Lag (days; ed = elapsed) ${bLabel}`, key: 'before', width: 22 }, { header: `Lag (days; ed = elapsed) ${aLabel}`, key: 'after', width: 22 }, ...ddCols], [
    ...c.logicAdded.map(l => ({ kind: 'added', pred: l.pred, succ: l.succ, type: l.type, before: '', after: lag(l), ...dd })),
    ...c.logicDeleted.map(l => ({ kind: 'deleted', pred: l.pred, succ: l.succ, type: l.type, before: lag(l), after: '', ...dd })),
    ...c.lagChanged.map(l => ({ kind: 'lag changed', pred: l.pred, succ: l.succ, type: l.type, before: lag({ lag: l.before, elapsed: l.beforeElapsed }), after: lag({ lag: l.after, elapsed: l.elapsed }), ...dd })),
  ])
  addAnalysisSheet(wb, 'Actuals rewritten', chCols, ch(c.actualsRewritten))
  addAnalysisSheet(wb, 'Float erosion', [{ header: 'Activity ID', key: 'code', width: 14 }, { header: 'Activity Name', key: 'name', width: 44 },
    { header: `Float (wd) ${bLabel}`, key: 'before', width: 22 }, { header: `Float (wd) ${aLabel}`, key: 'after', width: 22 }, { header: 'Change (wd)', key: 'delta', width: 12 }, ...ddCols],
  c.floatErosion.map(f => ({ ...f, ...dd })))
  addAnalysisSheet(wb, 'Driving path', [{ header: 'Activity ID', key: 'code', width: 14 }, { header: 'Change', key: 'kind', width: 22 }, ...ddCols], [
    ...c.criticalPath.entered.map(code => ({ code, kind: 'joined', ...dd })),
    ...c.criticalPath.left.map(code => ({ code, kind: c.criticalPath.leftDeleted.includes(code) ? 'left (deleted)' : 'left', ...dd })),
  ])
  addAnalysisSheet(wb, 'Other changes', chCols, ch(by('name', 'baseline_finish')))
  markWorkbook(wb, marking)
  return workbookBytes(wb)
}

/* ─── Windows analysis ───────────────────────────────── */

export async function exportWindowsXlsx(w: WindowsAnalysis, prov: Provenance, title: string, marking?: ExportMarking | null): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  addProvenance(wb, prov, `Windows analysis — ${title}`)
  addAnalysisSheet(wb, 'Windows', WINDOWS_COLUMNS.map(c => ({ header: c.label, key: c.key, date: c.date, width: c.key === 'notes' || c.key === 'drivers' ? 60 : c.key.startsWith('driving') || c.key.startsWith('logicPath') || c.key === 'hidden' ? 30 : undefined })), windowsTableRows(w))
  addAnalysisSheet(wb, 'Drivers', [
    { header: 'Window', key: 'window', width: 8 }, { header: 'Later update', key: 'after', width: 18 }, { header: 'Activity ID', key: 'code', width: 14 }, { header: 'Activity Name', key: 'name', width: 40 },
    { header: 'Finish movement (cd)', key: 'days', width: 12 }, { header: 'Finish movement (wd, activity calendar)', key: 'workDays', width: 14 },
    { header: 'Finish, earlier (logic)', key: 'before', date: true }, { header: 'Finish, later (logic)', key: 'afterFinish', date: true },
    { header: 'Changes', key: 'changes', width: 60 }, { header: 'Hidden as scheduled by', key: 'hiddenBy', width: 14 },
  ], windowDriverRows(w))
  addAnalysisSheet(wb, 'Trend', [
    { header: 'Update', key: 'version', width: 18 }, { header: 'Data date', key: 'dataDate', date: true }, { header: 'Finish milestone', key: 'finishCode', width: 14 },
    { header: 'Finish forecast', key: 'forecastFinish', date: true }, { header: 'Finish float (wd)', key: 'finishFloat', width: 12 }, { header: 'Lowest float (wd)', key: 'minFloat', width: 12 },
    { header: 'Negative-float activities', key: 'negativeFloatCount', width: 12 }, { header: 'BEI', key: 'bei', width: 8 }, { header: 'Missed tasks', key: 'missed', width: 10 }, { header: 'Baselined due', key: 'due', width: 10 },
  ], w.trend as unknown as Record<string, unknown>[])
  addAnalysisSheet(wb, 'Notes', [{ header: 'Note', key: 'n', width: 140 }], w.notes.map(n => ({ n })))
  markWorkbook(wb, marking)
  return workbookBytes(wb)
}

/* ─── 3-week look-ahead ──────────────────────────────── */

export interface LookaheadRow {
  code: string; name: string; wbs: string; status: string
  start: string | null; finish: string | null; duration: number; remaining: number
  totalFloat: number; critical: boolean; predecessors: string; constraint: string
}

const STATUS = { not_started: 'Not Started', in_progress: 'In Progress', complete: 'Completed' } as const

/**
 * Activities in progress, or starting within `days` calendar days of the data date (inclusive), by
 * start date. Predecessors are "CODE TYPE±lag (status)"; a lag in "ed" runs around the clock.
 */
export function lookaheadRows(activities: Activity[], relationships: Relationship[], dataDate: string, days = 21, options?: ScheduleOptions | null, wbsOf: (a: Activity) => string = a => a.wbs || ''): LookaheadRow[] {
  const end = new Date(Date.parse(dataDate.slice(0, 10)) + days * 86_400_000).toISOString().slice(0, 10)
  const byId = new Map(activities.map(a => [a.id, a]))
  const preds = new Map<string, Relationship[]>()
  for (const r of relationships) { const l = preds.get(r.successorId); if (l) l.push(r); else preds.set(r.successorId, [r]) }
  return activities
    .filter(a => a.activityType !== 'summary' && a.activityType !== 'loe' && !a.actualFinish && a.status !== 'complete')
    .filter(a => !!a.actualStart || a.status === 'in_progress' || (!!a.earlyStart && a.earlyStart.slice(0, 10) <= end))
    .sort((x, y) => (x.actualStart || x.earlyStart || '').localeCompare(y.actualStart || y.earlyStart || '') || x.activityId.localeCompare(y.activityId))
    .map(a => ({
      code: a.activityId, name: a.name, wbs: wbsOf(a), status: a.actualStart ? STATUS.in_progress : STATUS[a.status] ?? STATUS.not_started,
      start: a.actualStart || a.earlyStart, finish: a.earlyFinish, duration: a.duration,
      remaining: a.actualStart || a.status === 'in_progress' ? a.remainingDuration : a.duration,
      totalFloat: a.totalFloat, critical: isCriticalBy(a, options),
      predecessors: (preds.get(a.id) || []).map(r => {
        const p = byId.get(r.predecessorId)
        if (!p) return ''
        const st = p.actualFinish || p.status === 'complete' ? 'done' : p.actualStart ? 'in progress' : 'open'
        return `${p.activityId} ${r.type}${lagText(r.lag, lagIsElapsed(r, options))} (${st})`
      }).filter(Boolean).join(', '),
      constraint: fmtDates(constraintText(a)),
    }))
}

export async function exportLookaheadXlsx(rows: LookaheadRow[], prov: Provenance, meta: { project: string; dataDate: string; days?: number }, marking?: ExportMarking | null): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const days = meta.days ?? 21
  const end = new Date(Date.parse(meta.dataDate) + days * 86_400_000).toISOString().slice(0, 10)
  const ws = addAnalysisSheet(wb, `${days / 7}-Week Look-Ahead`, [
    { header: 'Activity ID', key: 'code', width: 14 }, { header: 'Activity Name', key: 'name', width: 48 }, { header: 'WBS', key: 'wbs', width: 40 },
    { header: 'Status', key: 'status', width: 12 }, { header: 'Start', key: 'start', date: true }, { header: 'Finish', key: 'finish', date: true },
    { header: 'Original Duration (wd)', key: 'duration', width: 11 }, { header: 'Remaining Duration (wd)', key: 'remaining', width: 11 },
    { header: 'Total Float (wd)', key: 'totalFloat', width: 10 }, { header: 'Critical', key: 'critical', width: 8 },
    { header: 'Predecessors', key: 'predecessors', width: 48 }, { header: 'Constraint', key: 'constraint', width: 18 },
  ], rows.map(r => ({ ...r, critical: r.critical ? 'Yes' : 'No' })))
  ws.insertRow(1, [neutralizeFormula(`${meta.project}: activities in progress or starting ${fmtDate(meta.dataDate)} – ${fmtDate(end)} (data date + ${days} days)${rows.some(r => /\ded\b/.test(r.predecessors)) ? `. ${ELAPSED_NOTE}` : ''}`)])
  ws.getRow(1).font = { bold: true }
  ws.views = [{ state: 'frozen', ySplit: 2 }]
  ws.autoFilter = rows.length ? { from: { row: 2, column: 1 }, to: { row: 2, column: 12 } } : undefined
  ws.getRow(1).alignment = { wrapText: false }
  ws.getRow(2).alignment = { vertical: 'middle', wrapText: true }
  ws.getRow(2).height = 46
  printSetup(ws, 2)
  // The schedule first: this sheet is printed for the field. Where it came from is on the last one.
  addProvenance(wb, prov, `${days / 7}-week look-ahead — ${meta.project}`)
  markWorkbook(wb, marking)
  return workbookBytes(wb)
}

/* ─── Earned value ───────────────────────────────────── */

/**
 * GET /api/schedules/[id]/evm?format=xlsx: earned value of one update (src/lib/analysis/evm.ts) with
 * its methods, WBS roll-up, activities, integrity checks and, in a series, the trend by update. Money
 * cells are numbers in the file's currency. Only called when earned value is available or partial.
 */
export async function exportEvmXlsx(e: EvmAnalysis, prov: Provenance, title: string, trend?: EvmTrendPoint[] | null, marking?: ExportMarking | null): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  addProvenance(wb, prov, `Earned value — ${title}`)
  const m = e.metrics
  const es = e.earnedSchedule
  const cur = e.currency.code || e.currency.symbol || 'currency'
  addAnalysisSheet(wb, 'Earned value', [{ header: 'Measure', key: 'k', width: 42 }, { header: `Value (${cur}, index or days)`, key: 'v', exact: true, width: 20 }, { header: 'Meaning', key: 'm', width: 70 }], [
    { k: 'Status', v: e.status === 'available' ? 'Available' : e.status === 'partial' ? 'Partial' : 'Not available', m: [...e.labels, ...e.missing.map(x => x.message)].join(' ') },
    { k: 'Baseline', v: e.baseline.header.replace(/^Baseline:\s*/, ''), m: 'The one baseline every RunF9 surface measures against' },
    { k: 'Data date', v: e.dataDate, m: 'Planned value counts the work planned before this date' },
    { k: 'BAC (budget at completion)', v: m?.bac ?? null, m: 'Total baseline budget' },
    { k: 'PV (planned value, BCWS)', v: m?.pv ?? null, m: 'Budget of the work planned by the data date' },
    { k: 'EV (earned value, BCWP)', v: m?.ev ?? null, m: 'Budget of the work actually done' },
    { k: 'AC (actual cost, ACWP)', v: m?.ac ?? null, m: m?.ac == null ? 'Not available: the file carries no recorded actual costs' : 'What the work done actually cost' },
    { k: 'SV = EV − PV', v: m?.sv ?? null, m: 'Negative: less work done than planned' },
    { k: 'CV = EV − AC', v: m?.cv ?? null, m: 'Negative: work done cost more than its budget' },
    { k: 'SPI = EV ÷ PV', v: m?.spi ?? null, m: 'Below 1: behind the planned rate of work' },
    { k: 'CPI = EV ÷ AC', v: m?.cpi ?? null, m: 'Below 1: over budget for the work done' },
    { k: 'EAC (BAC ÷ CPI)', v: m?.eacCpi ?? null, m: 'Forecast cost at completion if cost efficiency continues' },
    { k: 'EAC (AC + (BAC − EV) ÷ (CPI × SPI))', v: m?.eacCpiSpi ?? null, m: 'Forecast if cost and schedule efficiency both continue' },
    { k: 'ETC (EAC − AC, CPI method)', v: m?.etcCpi ?? null, m: 'Cost still to spend' },
    { k: 'ETC (CPI × SPI method)', v: m?.etcCpiSpi ?? null, m: 'Cost still to spend' },
    { k: 'VAC (BAC − EAC)', v: m?.vac ?? null, m: 'Negative: forecast overrun' },
    { k: 'TCPI to BAC', v: m?.tcpiBac ?? null, m: 'Cost efficiency needed on remaining work to finish on budget' },
    { k: 'TCPI to EAC', v: m?.tcpiEac ?? null, m: 'Cost efficiency needed to finish at the CPI-method EAC' },
    { k: "File's forecast at completion (actual + remaining cost)", v: m?.fileAtCompletion ?? null, m: 'As written in the file, for reference' },
    { k: 'Earned schedule ES (calendar days from baseline start)', v: es?.es ?? null, m: es ? `The work done was planned by ${fmtDate(es.esDate)}` : '' },
    { k: 'Actual time AT (calendar days)', v: es?.at ?? null, m: es ? `Baseline start ${fmtDate(es.baselineStart)} to the data date` : '' },
    { k: 'SPI(t) = ES ÷ AT', v: es?.spiT ?? null, m: 'Time-based schedule efficiency' },
    { k: 'SV(t) = ES − AT (calendar days)', v: es?.svT ?? null, m: 'Negative: behind the baseline plan' },
    { k: 'IEAC(t) forecast finish', v: es?.forecastFinish ?? null, m: es ? `Planned duration ${es.pd} cd ÷ unrounded SPI(t); baseline finish ${fmtDate(es.baselineFinish)}` : '' },
  ])
  addAnalysisSheet(wb, 'Methods', [{ header: 'Figure', key: 'k', width: 12 }, { header: 'How it is calculated', key: 'v', width: 140 }], [
    { k: 'BAC', v: e.methods.bac }, { k: 'PV', v: e.methods.pv }, { k: 'EV', v: e.methods.ev }, { k: 'AC', v: e.methods.ac }, { k: 'ES', v: e.methods.es },
  ])
  addAnalysisSheet(wb, 'By WBS', [
    { header: 'WBS', key: 'label', width: 36 }, { header: 'Level', key: 'level', width: 7 }, { header: 'Activities', key: 'activities', width: 10 },
    { header: 'BAC', key: 'bac', width: 14 }, { header: 'PV', key: 'pv', width: 14 }, { header: 'EV', key: 'ev', width: 14 }, { header: 'AC', key: 'ac', width: 14 },
    { header: 'SV', key: 'sv', width: 14 }, { header: 'CV', key: 'cv', width: 14 }, { header: 'SPI', key: 'spi', exact: true, width: 8 }, { header: 'CPI', key: 'cpi', exact: true, width: 8 },
  ], e.wbs.map(w => ({ ...w, level: w.level + 1 })) as unknown as Record<string, unknown>[])
  addAnalysisSheet(wb, 'Activities', [
    { header: 'Activity ID', key: 'code', width: 14 }, { header: 'Activity Name', key: 'name', width: 40 }, { header: 'WBS', key: 'wbs', width: 24 },
    { header: 'Baseline start', key: 'baselineStart', date: true }, { header: 'Baseline finish', key: 'baselineFinish', date: true },
    { header: 'Baseline budget', key: 'baselineBudget', width: 14 }, { header: 'Current budget', key: 'budget', width: 14 },
    { header: 'PV', key: 'pv', width: 14 }, { header: '% earned on', key: 'percent', width: 10 }, { header: 'Percent type', key: 'percentType', width: 22 },
    { header: 'EV', key: 'ev', width: 14 }, { header: 'AC', key: 'ac', width: 14 },
  ], e.activities.map(a => ({ ...a, percentType: percentTypeLabel(a.percentType) })) as unknown as Record<string, unknown>[])
  if (trend && trend.length) {
    addAnalysisSheet(wb, 'Trend', [
      { header: 'Update', key: 'version', width: 20 }, { header: 'Data date', key: 'dataDate', date: true }, { header: 'Status', key: 'status', width: 14 },
      { header: 'BAC', key: 'bac', width: 14 }, { header: 'PV', key: 'pv', width: 14 }, { header: 'EV', key: 'ev', width: 14 }, { header: 'AC', key: 'ac', width: 14 },
      { header: 'SPI', key: 'spi', exact: true, width: 8 }, { header: 'CPI', key: 'cpi', exact: true, width: 8 }, { header: 'SPI(t)', key: 'spiT', exact: true, width: 8 }, { header: 'EAC (CPI)', key: 'eacCpi', width: 14 },
    ], trend as unknown as Record<string, unknown>[])
  }
  addAnalysisSheet(wb, 'Integrity checks', [
    { header: 'Check', key: 'title', width: 44 }, { header: 'Result', key: 'result', width: 8 }, { header: 'Finding', key: 'detail', width: 80 },
    { header: 'Activities (evidence)', key: 'codes', width: 50 }, { header: 'Principle (ANSI/EIA-748 oriented; not a compliance determination)', key: 'principle', width: 70 },
  ], e.checks.map(c => ({ title: c.title, result: c.result.toUpperCase(), detail: c.detail, codes: c.activityCodes.join(', '), principle: c.principle })))
  addAnalysisSheet(wb, 'Notes', [{ header: 'Note', key: 'n', width: 140 }], [EVM_PRINCIPLE_NOTE, ...e.notes].map(n => ({ n })))
  markWorkbook(wb, marking)
  return workbookBytes(wb)
}
