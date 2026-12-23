// "File vs RunF9": every activity whose dates or float in the uploaded file differ from RunF9's own
// calculation, largest difference first, with its calendar and constraint so a scheduler can see why.
// Pure apart from rendering.

import type ExcelJSType from 'exceljs'
import ExcelJS from 'exceljs'
import { workbookBytes } from './workbook'
import type { Activity, Schedule } from '@/lib/db'
import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import { describeDifference } from '@/lib/analysis/recalc-warning'
import { fmtDate, fmtDates } from '@/lib/format'
import { constraintText } from '@/lib/planning/uploaded-edits'
import { addAnalysisSheet, type AnalysisColumn } from './analysis-xlsx'
import { markFilledSheet, type ExportMarking } from './markings'
import { addProvenance, type Provenance } from './provenance'

type Recalc = NonNullable<ScheduleAnalysis['recalc']>
const DAY = 86_400_000
const diff = (a: string | null | undefined, b: string | null | undefined) => (a && b ? Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / DAY) : null)

export interface RecalcRow {
  code: string; name: string; status: string
  fileStart: string | null; runf9Start: string | null; startDiff: number | null
  fileFinish: string | null; runf9Finish: string | null; finishDiff: number | null
  fileFloat: number | null; runf9Float: number | null; floatDiff: number | null
  calendar: string; constraint: string; largest: number
  /** Every difference in words, with the times when both fall on the same day, and the late dates */
  detail: string
}

const STATUS = { not_started: 'Not started', in_progress: 'In progress', complete: 'Complete' } as const

/** Rows by the largest absolute difference (finish, start or float), then activity ID. RunF9 minus the file; + = later, or more float. */
export function recalcRows(rc: Recalc, activities: Activity[], schedule: Pick<Schedule, 'calendars' | 'defaultCalendarId'>): RecalcRow[] {
  const byCode = new Map(activities.map(a => [a.activityId, a]))
  const calName = (a: Activity | undefined) => (schedule.calendars ?? []).find(c => c.id === (a?.calendarId || schedule.defaultCalendarId))?.name ?? ''
  return rc.samples.map(x => {
    const a = byCode.get(x.code)
    const startDiff = diff(x.fileStart, x.runf9Start), finishDiff = diff(x.fileFinish, x.runf9Finish)
    const floatDiff = x.fileFloat != null && x.runf9Float != null ? Math.round((x.runf9Float - x.fileFloat) * 100) / 100 : null
    return {
      code: x.code, name: x.name, status: a ? STATUS[a.status] ?? '' : '', fileStart: x.fileStart ?? null, runf9Start: x.runf9Start ?? null, startDiff,
      fileFinish: x.fileFinish ?? null, runf9Finish: x.runf9Finish ?? null, finishDiff, fileFloat: x.fileFloat ?? null, runf9Float: x.runf9Float ?? null, floatDiff,
      calendar: calName(a), constraint: a ? fmtDates(constraintText(a)) : '',
      detail: describeDifference(x).replace(`${x.code}: `, ''),
      largest: Math.max(...[startDiff, finishDiff, floatDiff].map(v => Math.abs(v ?? 0))),
    }
  }).sort((p, q) => q.largest - p.largest || p.code.localeCompare(q.code))
}

const COLUMNS: AnalysisColumn[] = [
  { header: 'Activity ID', key: 'code', width: 14 }, { header: 'Activity Name', key: 'name', width: 44 }, { header: 'Status', key: 'status', width: 12 },
  { header: 'Start, file', key: 'fileStart', date: true }, { header: 'Start, RunF9', key: 'runf9Start', date: true }, { header: 'Start difference (cd)', key: 'startDiff', width: 11 },
  { header: 'Finish, file', key: 'fileFinish', date: true }, { header: 'Finish, RunF9', key: 'runf9Finish', date: true }, { header: 'Finish difference (cd)', key: 'finishDiff', width: 11 },
  { header: 'Total float, file (wd)', key: 'fileFloat', width: 11 }, { header: 'Total float, RunF9 (wd)', key: 'runf9Float', width: 11 }, { header: 'Float difference (wd)', key: 'floatDiff', width: 11 },
  { header: 'Calendar', key: 'calendar', width: 28 }, { header: 'Constraint', key: 'constraint', width: 18 },
  { header: 'Differences', key: 'detail', width: 70 },
]

export async function exportRecalcXlsx(rc: Recalc | null, activities: Activity[], schedule: Pick<Schedule, 'name' | 'version' | 'calendars' | 'defaultCalendarId'>, prov: Provenance, marking?: ExportMarking | null): Promise<Buffer> {
  const wb: ExcelJSType.Workbook = new ExcelJS.Workbook()
  const rows = rc ? recalcRows(rc, activities, schedule) : []
  addAnalysisSheet(wb, 'File vs RunF9', COLUMNS, rows as unknown as Record<string, unknown>[])
  const short = !!rc && rows.length < rc.differing
  addAnalysisSheet(wb, 'Notes', [{ header: 'Note', key: 'n', width: 140 }], [
    !rc ? 'The file carried no calculated dates of its own, so RunF9 scheduled it from logic and there is nothing to compare.' : `${rc.differing} of ${rc.compared} open activities differ from the file ${rc.precision ? 'by real working time' : 'by more than 1 day'} in early or late dates or total float${short ? `; this upload kept ${rows.length} of them. Upload the file again to list all` : '; all are listed'}, largest difference first.`,
    'Differences are RunF9 minus the file: + means later, or more float. cd = calendar days, wd = work days of the activity\'s calendar.',
    'Usual reasons: the file was not rescheduled (F9) before export, another out-of-sequence progress option, a constraint or calendar that differs, or a required finish the file\'s float is measured against.',
  ].map(n => ({ n })))
  addProvenance(wb, prov, `File vs RunF9 recalculation — ${schedule.name} (${schedule.version})`)
  if (marking) wb.worksheets.forEach(ws => { markFilledSheet(ws, marking) })
  return workbookBytes(wb)
}
