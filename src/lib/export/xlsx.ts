// Excel exports.
//  1. exportImportXlsx  — flat, machine-readable sheets for bringing the schedule back into
//     MS Project (Import Wizard) or Primavera P6 (spreadsheet import), plus instructions.
//  2. exportP6LayoutXlsx — a presentation workbook that looks like a P6 Gantt layout: WBS bands in
//     level colors, indented names, collapsible outline, critical/non-critical bars, month/week scale.

import ExcelJS from 'exceljs'
import type { ConstraintType, GeneratedSchedule, ProgressMode, WorkCalendar } from '@/lib/planning/types'
import { buildWbs, type WbsNode, type WbsRow } from './wbs'
import { outline } from './msp-xml'
import { fmtDate } from '@/lib/format'
import { exactDurations } from './exact'
import { isMinutePrecise } from '@/lib/planning/cpm-input'
import { compileMinuteCalendar, MINUTES_PER_DAY } from '@/lib/planning/minute-calendar'
import { criticalText, lagIsElapsed, num2 } from '@/lib/figures'
import { CALENDAR_COLUMNS, CALENDAR_SHEET, SETTINGS_SHEET, WBS_COLUMNS, WBS_SHEET, calendarSheetRows, settingsSheetRows } from '@/lib/parsers/calendar-sheet'
import { EXACT_COLUMNS, EXACT_SHEET, exactSheetRows } from '@/lib/parsers/exact-sheet'
import { markFilledSheet, markingRows, type ExportMarking } from './markings'

/**
 * CUI marking: the banner and designation as the first rows of a sheet (call before adding content)
 * and in its print header/footer. Returns the number of rows used.
 */
function markSheet(ws: ExcelJS.Worksheet, m: ExportMarking | null | undefined): number {
  if (!m) return 0
  const rows = markingRows(m)
  rows.forEach((r, i) => {
    const row = ws.getRow(i + 1)
    row.getCell(1).value = r[0]
    row.font = i === 0 ? { bold: true, size: 12, color: { argb: 'FF7A1F12' } } : { size: 9, color: { argb: 'FF4A4540' } }
  })
  ws.headerFooter = { oddHeader: `&C&B${m.banner}`, oddFooter: `&C&B${m.banner}&R&P / &N` }
  return rows.length
}
import { addProvenance, sourceBasis, sourceSha, type Provenance } from './provenance'

const DATE_FMT = 'mm/dd/yyyy'
const toDate = (iso?: string | null) => (iso ? new Date(iso.slice(0, 10) + 'T00:00:00Z') : null)

/** Working every minute of every day, with no day off. */
const aroundTheClock = (c: WorkCalendar) => !c.holidays.length && !c.exceptions?.length && new Set(c.workDays).size === 7 && compileMinuteCalendar(c).perWorkDay === MINUTES_PER_DAY

/** MS Project predecessor strings ("3FS+2 days,7SS") of every activity; a lag that runs around the clock is "+2 edays". */
function mspPredecessors(s: GeneratedSchedule, rowOf: Map<string, number>): Map<string, string> {
  const into = new Map<string, string[]>()
  for (const l of s.links) {
    const ref = rowOf.get(l.from)
    if (ref === undefined) continue
    const n = num2(l.lag), lag = n ? `${n > 0 ? '+' : ''}${n} ${lagIsElapsed(l, s.options) ? 'edays' : 'days'}` : ''
    const text = `${ref}${l.type === 'FS' && !lag ? '' : l.type}${lag}`, list = into.get(l.to)
    if (list) list.push(text); else into.set(l.to, [text])
  }
  return new Map([...into].map(([id, list]) => [id, list.join(',')]))
}

function header(ws: ExcelJS.Worksheet, row: number, fill = 'FF0F2140') {
  const r = ws.getRow(row)
  r.font = { bold: true, color: { argb: 'FFFFFFFF' } }
  r.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } }; c.alignment = { vertical: 'middle', wrapText: true } })
  r.height = 30
}

/* ─── 1. Import-ready workbook ───────────────────────── */

export async function exportImportXlsx(s: GeneratedSchedule, projectName: string, opts: { marking?: ExportMarking | null; prov?: Provenance | null; progressMode?: ProgressMode | null } = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const mk = opts.marking ?? null
  const prov = opts.prov ?? null
  wb.creator = 'RunF9'
  const { root, nodes, rows } = buildWbs(s, projectName)
  const t = s.cpm?.times || {}

  // MS Project: one row per task, outline levels create the WBS summary tasks; predecessors by row ID.
  const msp = wb.addWorksheet('MS Project Import')
  const mspCols = [
    { header: 'ID', key: 'id', width: 6 }, { header: 'Name', key: 'name', width: 60 }, { header: 'Outline Level', key: 'lvl', width: 8 },
    { header: 'Duration', key: 'dur', width: 12 }, { header: 'Predecessors', key: 'pred', width: 28 }, { header: 'WBS', key: 'wbs', width: 16 },
    { header: 'Text1', key: 'code', width: 10 }, { header: 'Notes', key: 'notes', width: 60 }, { header: 'Task Calendar', key: 'cal', width: 30 },
  ]
  // With a CUI marking the banner rows come first and the header row follows them.
  const mspOff = markSheet(msp, mk)
  msp.columns = mspOff ? mspCols.map(({ key, width }) => ({ key, width })) : mspCols
  if (mspOff) msp.getRow(mspOff + 1).values = mspCols.map(c => c.header)
  const calById = new Map(s.calendars.map(c => [c.id, c]))
  const calOf = (a: GeneratedSchedule['activities'][number]) => calById.get(a.calendarId || s.defaultCalendarId)
  // Work that never stops is written in MS Project's elapsed days (24 hours each), whatever the calendar counts as a
  // day. So are the calendar days of a RunF9 plan (an agency review: every day, no hours given, planned in whole days).
  // On any other calendar "days" are the work days of the Task Calendar column.
  const calendarDays = (c: WorkCalendar) => !isMinutePrecise(s.options) && new Set(c.workDays).size === 7 && !c.holidays.length && !c.workTimes?.length && !c.dayTimes?.length && !c.exceptions?.length
  const duration = (a: GeneratedSchedule['activities'][number]) => {
    const c = calOf(a)
    return c && aroundTheClock(c) ? `${num2(exactDurations(a, c).original / MINUTES_PER_DAY)} edays` : `${num2(a.duration)} ${c && calendarDays(c) ? 'edays' : 'days'}`
  }
  const rowOf = new Map<string, number>()
  rows.forEach((r, i) => { if (r.activity) rowOf.set(r.activity.id, i + 1) })
  const preds = mspPredecessors(s, rowOf)
  // The codes of the MS Project XML: without the project, and each one once.
  const mspWbs = outline(s, projectName).map(l => l.wbs)
  rows.forEach((r, i) => {
    const a = r.activity
    msp.addRow({
      id: i + 1, name: r.name, lvl: r.level, wbs: mspWbs[i],
      dur: a ? (a.type === 'milestone' ? '0 days' : duration(a)) : '',
      pred: a ? preds.get(a.id) ?? '' : '', code: a ? a.code : '', notes: a ? a.rationale.summary : '', cal: a ? calOf(a)?.name ?? '' : '',
    })
  })
  header(msp, mspOff + 1)
  msp.views = [{ state: 'frozen', ySplit: mspOff + 1 }]

  // P6 spreadsheet import layout: row 1 = field names, row 2 = column titles, data from row 3.
  const p6 = wb.addWorksheet('TASK')
  const p6Off = markSheet(p6, mk)
  const taskFields = ['task_code', 'status_code', 'wbs_id', 'task_name', 'task_type', 'clndr_id', 'target_drtn_hr_cnt', 'start_date', 'end_date', 'total_float_hr_cnt', 'cstr_type', 'cstr_date', 'act_start_date', 'act_end_date', 'remain_drtn_hr_cnt', 'complete_pct']
  const taskTitles = ['Activity ID', 'Activity Status', 'WBS Code', 'Activity Name', 'Activity Type', 'Calendar', 'Original Duration (d)', 'Start', 'Finish', 'Total Float (d)', 'Primary Constraint', 'Primary Constraint Date', 'Actual Start', 'Actual Finish', 'Remaining Duration (d)', 'Activity % Complete']
  p6.getRow(p6Off + 1).values = taskFields; p6.getRow(p6Off + 2).values = taskTitles
  const cstr: Record<ConstraintType, string> = { SNET: 'Start On or After', SNLT: 'Start On or Before', FNET: 'Finish On or After', FNLT: 'Finish On or Before', SO: 'Start On', FO: 'Finish On', MSO: 'Mandatory Start', MFO: 'Mandatory Finish' }
  const hasPred = new Set(s.links.map(l => l.to))
  // Percent complete as a number; written as text ("1%") when every value is 1 or less, which a reader would take as a fraction.
  const smallPct = s.activities.every(a => (a.percentComplete ?? 0) <= 1)
  for (const r of rows) {
    const a = r.activity
    if (!a) continue
    const tm = t[a.id]
    const done = !!a.actualFinish || a.status === 'complete'
    const pct = done ? 100 : Math.round((a.percentComplete ?? 0) * 100) / 100
    // The same rule as the .xer export: a milestone with no predecessor is a start milestone unless the file said otherwise.
    const milestone = (a.milestoneKind ?? (hasPred.has(a.id) ? 'finish' : 'start')) === 'start' ? 'Start Milestone' : 'Finish Milestone'
    const status = a.actualFinish || a.status === 'complete' ? 'Completed' : a.actualStart ? 'In Progress' : 'Not Started'
    p6.addRow([a.code, status, `${r.wbsCode}`, a.name, a.type === 'milestone' ? milestone : 'Task Dependent',
      calOf(a)?.name || '', num2(a.duration),
      toDate(tm?.earlyStart), toDate(tm?.earlyFinish), tm ? num2(tm.totalFloat) : '', a.constraint ? cstr[a.constraint.type] : '', toDate(a.constraint?.date),
      toDate(a.actualStart), toDate(a.actualFinish), done ? 0 : a.remaining != null ? num2(a.remaining) : (a.actualStart && pct > 0 && pct < 100 ? Math.max(1, Math.round((a.duration * (100 - pct)) / 100)) : num2(a.duration)), smallPct ? `${pct}%` : pct])
  }
  p6.getRow(p6Off + 1).font = { color: { argb: 'FF8A8178' }, size: 9 }
  header(p6, p6Off + 2)
  p6.columns.forEach((c, i) => { c.width = [12, 12, 16, 60, 16, 30, 10, 12, 12, 10, 18, 14, 12, 12, 10, 10][i] })
  ;[8, 9, 12, 13, 14].forEach(i => { p6.getColumn(i).numFmt = DATE_FMT })
  p6.views = [{ state: 'frozen', ySplit: p6Off + 2 }]

  const pred = wb.addWorksheet('TASKPRED')
  const predOff = markSheet(pred, mk)
  pred.getRow(predOff + 1).values = ['task_id', 'pred_task_id', 'pred_type', 'lag_hr_cnt']
  pred.getRow(predOff + 2).values = ['Activity ID', 'Predecessor', 'Relationship Type', 'Lag (d)']
  const codeOf = new Map(s.activities.map(a => [a.id, a.code]))
  for (const l of s.links) pred.addRow([codeOf.get(l.to), codeOf.get(l.from), l.type, l.lag && lagIsElapsed(l, s.options) ? `${num2(l.lag)} edays` : num2(l.lag)])
  pred.getRow(predOff + 1).font = { color: { argb: 'FF8A8178' }, size: 9 }
  header(pred, predOff + 2)
  pred.columns.forEach(c => { c.width = 18 })

  const wbs = wb.addWorksheet(WBS_SHEET)
  const wbsOff = markSheet(wbs, mk)
  wbs.getRow(wbsOff + 1).values = ['wbs_short_name', 'wbs_name', 'parent_wbs']
  wbs.getRow(wbsOff + 2).values = [...WBS_COLUMNS]
  wbs.addRow([root, s.sourceWbs?.name || projectName, ''])
  const wbsRow = (parent: string) => (n: WbsNode): void => { wbs.addRow([n.code, n.name, parent]); n.children.forEach(wbsRow(n.code)) }
  nodes.forEach(wbsRow(root))
  wbs.getRow(wbsOff + 1).font = { color: { argb: 'FF8A8178' }, size: 9 }
  header(wbs, wbsOff + 2)
  wbs.columns.forEach((c, i) => { c.width = [18, 40, 18][i] })

  // What a P6 or MS Project import sheet has no column for. RunF9 reads these two sheets back; the other programs do not.
  const cals = wb.addWorksheet(CALENDAR_SHEET)
  const calsOff = markSheet(cals, mk)
  cals.getRow(calsOff + 1).values = [...CALENDAR_COLUMNS]
  for (const r of calendarSheetRows(s.calendars)) cals.addRow(r)
  header(cals, calsOff + 1)
  cals.columns.forEach((c, i) => { c.width = [34, 30, 12, 60, 40][i] })
  const sets = wb.addWorksheet(SETTINGS_SHEET)
  const setsOff = markSheet(sets, mk)
  sets.getRow(setsOff + 1).values = ['Setting', 'Value']
  for (const r of settingsSheetRows({ projectStart: s.projectStart, dataDate: s.dataDate ?? null, progressMode: opts.progressMode ?? s.cpm?.progressMode ?? null, mustFinishBy: s.mustFinishBy ?? null, defaultCalendar: calById.get(s.defaultCalendarId)?.name ?? null })) sets.addRow(r)
  header(sets, setsOff + 1)
  sets.columns.forEach((c, i) => { c.width = [28, 40][i] })

  const started = s.activities.some(a => a.actualStart || a.actualFinish || (a.status && a.status !== 'not_started'))
  const exact = isMinutePrecise(s.options)
  const readme = wb.addWorksheet('How to import')
  const readmeOff = markSheet(readme, mk)
  const lines = [
    [`${projectName} — import workbook generated by RunF9 ${fmtDate(new Date().toISOString())}`],
    [''],
    ['Read this first'],
    [started ? 'This schedule has progress. Use the .xer export for P6 or the .xml export for MS Project: a spreadsheet import does not carry calendars or the data date into either program.' : 'A spreadsheet import does not carry calendars into P6 or MS Project. The .xer export (P6) and the .xml export (MS Project) do.'],
    [`Set up the calendars on the ${CALENDAR_SHEET} sheet by hand before importing (work days, hours per day, holidays), or the dates will differ.${s.dataDate ? ` Then set the data date to ${fmtDate(s.dataDate)}.` : ''}`],
    [`The ${CALENDAR_SHEET}${exact ? `, ${SETTINGS_SHEET} and ${EXACT_SHEET}` : ` and ${SETTINGS_SHEET}`} sheets are read when this workbook is uploaded to RunF9 again. For P6 and MS Project they are for reference only.`],
    [''],
    ['Microsoft Project'],
    ['1. File › Open › choose this workbook › "New map" › Import as a new project.'],
    ['2. Pick the "MS Project Import" sheet and map: Name→Name, Duration→Duration, Predecessors→Predecessors, Outline Level→Outline Level, WBS→WBS, Text1→Text1, Notes→Notes, and Task Calendar→Task Calendar once those calendars exist in the project.'],
    ['3. Start/finish dates are left out on purpose so MS Project schedules from the logic instead of adding constraints. Set the project start to ' + fmtDate(s.projectStart) + '.'],
    [''],
    ['Primavera P6'],
    ['Best fidelity: use the .xer export (File › Import › Primavera PM XER) — it carries calendars, WBS, constraints and logic.'],
    ['Spreadsheet route: File › Import › Spreadsheet (XLSX). Sheets TASK, TASKPRED and PROJWBS follow P6\'s layout (field names in row 1, titles in row 2). Map the fields on first import and save the template.'],
    [''],
    ['Durations are in work days on each activity\'s calendar, named in the Task Calendar column; "edays" are elapsed days of 24 hours, for work that never stops and for calendar days (agency reviews, fabrication).'],
    ...(mk ? [[''], [`${mk.banner} markings: every sheet starts with ${readmeOff} marking rows. Delete them from a copy only if your import tool requires the field names in row 1, and keep the marked original.`]] : []),
  ]
  lines.forEach(l => readme.addRow(l))
  readme.getColumn(1).width = 140
  readme.getRow(readmeOff + 1).font = { bold: true, size: 13 }
  ;lines.forEach((l, i) => { if (['Read this first', 'Microsoft Project', 'Primavera P6'].includes(l[0])) readme.getRow(readmeOff + i + 1).font = { bold: true } })
  if (exact) {
    const hours = wb.addWorksheet(EXACT_SHEET)
    const hoursOff = markSheet(hours, mk)
    hours.getRow(hoursOff + 1).values = [...EXACT_COLUMNS]
    for (const r of exactSheetRows(s)) hours.addRow(r)
    header(hours, hoursOff + 1)
    hours.columns.forEach((c, i) => { c.width = [12, 24, 24, 90][i] })
  }
  wb.views = [{ x: 0, y: 0, width: 20000, height: 12000, firstSheet: 0, activeTab: 6, visibility: 'visible' }]
  // Provenance last, so the import sheets keep their positions.
  if (prov) markFilledSheet(addProvenance(wb, prov, `${projectName} — import workbook`), mk)

  return Buffer.from(await wb.xlsx.writeBuffer())
}

/* ─── 2. P6-look layout ──────────────────────────────── */

// P6-like WBS band colors by level, and bar colors.
const WBS_FILL = ['FFFFE699', 'FFC6E0B4', 'FFBDD7EE', 'FFF8CBAD']
const BAR_CRIT = 'FFE0301E'
const BAR_NONCRIT = 'FF3CB44B'
// Work already done, as in P6: blue whatever it was before.
const BAR_DONE = 'FF2B63C1'
const BAR_WBS = 'FF1F1F1F'

/** Rows x week columns up to which the P6 layout styles every time-scale cell (grid lines, WBS band fill). */
export const P6_LAYOUT_STYLED_CELLS = 1_000_000

const EXCEL_LEVELS = 7

function mondayOf(iso: string): number {
  const d = new Date(iso.slice(0, 10) + 'T00:00:00Z')
  const wd = (d.getUTCDay() + 6) % 7
  return d.getTime() - wd * 86_400_000
}

export async function exportP6LayoutXlsx(s: GeneratedSchedule, projectName: string, opts: { marking?: ExportMarking | null; prov?: Provenance | null } = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'RunF9'
  const ws = wb.addWorksheet('Schedule', {
    // The band is above its rows, and Excel has 7 outline levels at most.
    properties: { outlineLevelRow: EXCEL_LEVELS, outlineProperties: { summaryBelow: false, summaryRight: false } },
    pageSetup: { orientation: 'landscape', paperSize: 5 as unknown as ExcelJS.PaperSize, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  })
  // A CUI marking takes the first rows; everything else moves down by `off`.
  const off = markSheet(ws, opts.marking)
  const prov = opts.prov ?? null
  ws.pageSetup.printTitlesRow = `${4 + off}:${5 + off}`
  const { rows } = buildWbs(s, projectName)
  const t = s.cpm?.times || {}
  const finish = s.cpm?.projectFinish || s.projectStart

  // Time scale: one column per week from the NTP week to the finish week.
  const WEEK = 7 * 86_400_000
  const w0 = mondayOf(s.projectStart)
  const weeks = Math.min(520, Math.floor((mondayOf(finish) - w0) / WEEK) + 1)
  const FIXED = ['Activity ID', 'Activity Name', 'Original Duration', 'Start', 'Finish', 'Total Float', 'Critical']
  const G0 = FIXED.length + 1 // first Gantt column (1-based)
  // Very large schedules: styling every cell of every row across the time scale takes minutes and
  // gigabytes. Past this size only the bars are drawn in the time scale (no grid lines or band fill
  // there); the data columns and the bars are unchanged.
  const lean = rows.length * weeks > P6_LAYOUT_STYLED_CELLS
  const styledTo = lean ? G0 : G0 + weeks

  ws.getCell(off + 1, 1).value = projectName
  ws.getCell(off + 1, 1).font = { bold: true, size: 16, color: { argb: 'FF0F2140' } }
  ws.getCell(off + 2, 1).value = `Data date ${fmtDate(s.dataDate || s.projectStart)} · Finish ${fmtDate(finish)} · ${s.activities.length} activities · Printed ${fmtDate(new Date().toISOString())} · RunF9`
  ws.getCell(off + 2, 1).font = { size: 10, color: { argb: 'FF6B6359' } }

  // Row 4: months, Row 5: column titles + week starts.
  const HR1 = off + 4, HR2 = off + 5
  FIXED.forEach((h, i) => { ws.getCell(HR2, i + 1).value = h })
  let monthStartCol = G0, curMonth = ''
  for (let w = 0; w <= weeks; w++) {
    const d = new Date(w0 + w * WEEK)
    const label = w < weeks ? d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : ''
    if (label !== curMonth) {
      if (curMonth && G0 + w - 1 >= monthStartCol) {
        if (G0 + w - 1 > monthStartCol) ws.mergeCells(HR1, monthStartCol, HR1, G0 + w - 1)
        ws.getCell(HR1, monthStartCol).value = curMonth
      }
      curMonth = label; monthStartCol = G0 + w
    }
    if (w < weeks) ws.getCell(HR2, G0 + w).value = d.getUTCDate()
  }
  for (const r of [HR1, HR2]) {
    ws.getRow(r).eachCell({ includeEmpty: true }, c => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2140' } }
      c.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: r === HR1 ? 10 : 9 }
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
      c.border = { right: { style: 'hair', color: { argb: 'FF4A5A78' } } }
    })
  }
  for (let c = 1; c < G0 + weeks; c++) {
    ;[HR1, HR2].forEach(r => {
      const cell = ws.getCell(r, c)
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2140' } }
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: r === HR1 ? 10 : 9 }
    })
  }
  ws.getRow(HR2).height = 32

  const weekIdx = (iso: string) => Math.floor((mondayOf(iso) - w0) / WEEK)
  const paintBar = (row: number, start?: string | null, end?: string | null, color?: string, milestone = false) => {
    if (!start || !end) return
    const a = Math.max(0, weekIdx(start)), b = Math.min(weeks - 1, weekIdx(end))
    if (milestone) {
      const cell = ws.getCell(row, G0 + a)
      cell.value = '◆'
      cell.font = { color: { argb: color }, bold: true }
      cell.alignment = { horizontal: 'center' }
      return
    }
    for (let w = a; w <= b; w++) ws.getCell(row, G0 + w).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color! } }
  }

  let r = HR2 + 1
  const put = (row: WbsRow) => {
    const xr = ws.getRow(r)
    if (row.kind === 'wbs') {
      const n = row.node!
      const fill = WBS_FILL[(n.level - 1) % WBS_FILL.length]
      xr.values = [n.code, n.name, '', toDate(n.start), toDate(n.finish), '', n.critical ? 'Yes' : '']
      for (let c = 1; c < styledTo; c++) ws.getCell(r, c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } }
      xr.font = { bold: true }
      ws.getCell(r, 2).alignment = { indent: (n.level - 1) * 2 }
      xr.outlineLevel = Math.min(EXCEL_LEVELS, n.level - 1)
      paintBar(r, n.start, n.finish, BAR_WBS)
    } else {
      const a = row.activity!
      const tm = row.times
      xr.values = [a.code, a.name, a.type === 'milestone' ? 0 : num2(a.duration), toDate(tm?.earlyStart), toDate(tm?.earlyFinish), tm ? num2(tm.totalFloat) : '', tm?.critical ? 'Yes' : 'No']
      ws.getCell(r, 2).alignment = { indent: (row.level - 1) * 2 }
      xr.outlineLevel = Math.min(EXCEL_LEVELS, row.level - 1)
      if (tm?.critical) { ws.getCell(r, 6).font = { color: { argb: BAR_CRIT }, bold: true }; ws.getCell(r, 7).font = { color: { argb: BAR_CRIT } } }
      if (a.placeholder) xr.font = { italic: true, color: { argb: 'FF6B6359' } }
      paintBar(r, tm?.earlyStart, tm?.earlyFinish, a.actualFinish || a.status === 'complete' ? BAR_DONE : tm?.critical ? BAR_CRIT : BAR_NONCRIT, a.type === 'milestone')
      ws.getCell(r, 2).note = a.rationale.summary.slice(0, 800)
    }
    for (let c = 1; c < styledTo; c++) {
      const cell = ws.getCell(r, c)
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFD9D9D9' } }, right: c < G0 ? { style: 'hair', color: { argb: 'FFD9D9D9' } } : undefined }
    }
    r++
  }
  rows.forEach(put)

  // Wide enough for the longest WBS code of the bands.
  ws.getColumn(1).width = Math.min(44, Math.max(14, ...rows.map(x => x.code.length + 4)))
  ws.getColumn(2).width = 58
  ws.getColumn(3).width = 10
  ws.getColumn(4).width = 12
  ws.getColumn(5).width = 12
  ws.getColumn(6).width = 8
  ws.getColumn(7).width = 8
  ;[4, 5].forEach(c => { ws.getColumn(c).numFmt = DATE_FMT })
  ;[3, 6].forEach(c => { ws.getColumn(c).alignment = { horizontal: 'right' } })
  for (let w = 0; w < weeks; w++) ws.getColumn(G0 + w).width = 3
  ws.views = [{ state: 'frozen', xSplit: 2, ySplit: HR2 }]
  ws.autoFilter = { from: { row: HR2, column: 1 }, to: { row: HR2, column: FIXED.length } }

  // Legend.
  r += 1
  ws.getCell(r, 2).value = 'Legend'
  ws.getCell(r, 2).font = { bold: true }
  const legend: [string, string][] = [[s.options?.criticalRule ? `Critical activity (${criticalText(s.options)})` : 'Critical activity (total float ≤ 0)', BAR_CRIT], ['Remaining activity, not critical', BAR_NONCRIT], ['Completed activity', BAR_DONE], ['WBS summary', BAR_WBS]]
  legend.forEach(([label, color], i) => {
    ws.getCell(r + 1 + i, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } }
    ws.getCell(r + 1 + i, 2).value = label
  })
  ws.getCell(r + 5, 2).value = 'Durations in work days on each activity\'s calendar. Hover an activity name for why it is scheduled that way.'
  ws.getCell(r + 5, 2).font = { italic: true, size: 9, color: { argb: 'FF6B6359' } }
  if (prov) {
    const src = prov.sources[0]
    ws.getCell(off + 3, 1).value = `Source ${src?.fileName ?? '—'} · SHA-256 ${src ? sourceSha(src) : 'not recorded'} · RunF9 ${prov.release} · ${src?.progressMode === 'override' ? 'Progress override' : 'Retained logic'} · Basis: ${src ? sourceBasis(src) : 'as submitted'} — see the Provenance sheet`
    ws.getCell(off + 3, 1).font = { size: 9, color: { argb: 'FF6B6359' } }
    markFilledSheet(addProvenance(wb, prov, `${projectName} — P6 layout`), opts.marking)
  }

  return Buffer.from(await wb.xlsx.writeBuffer())
}
