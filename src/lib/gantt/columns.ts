// The Gantt chart's table columns: what each shows, how wide it is and how it sorts. The activity's ID and name are
// always there; the rest are chosen, and the ones that do not fit the screen are left out from the end. Pure.

import { fmtDate } from '@/lib/format'
import { finishOf, progressOf, startOf, type GanttActivity } from './model'

export type ColumnId = 'start' | 'finish' | 'float' | 'pct' | 'dur' | 'rem' | 'free' | 'lateStart' | 'lateFinish' | 'cal' | 'blFinish' | 'var' | 'cstr'
export type SortKey = 'id' | 'name' | ColumnId
export interface Sort { key: SortKey; desc: boolean }
export interface Column {
  id: ColumnId; label: string
  /** The whole name, for the chooser and the heading's title */
  full: string
  width: number; right?: boolean
  /** Text at the left after a number at the right needs a little room between them */
  pad?: boolean
  text: (a: GanttActivity, calendar: (id: string | null | undefined) => string) => string
  sort: (a: GanttActivity) => string | number | null
}

/** Days to at most two decimals, as in the details, reports and P6: 1.38, never 1.3800000000000001. */
export const days2 = (n: number): number => Math.round(n * 100) / 100 || 0
const open = (a: GanttActivity) => progressOf(a) !== 'complete'
const days = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? '' : `${days2(n)}d`)
const date = (d: string | null | undefined) => (d ? fmtDate(d) : '')
/** Calendar days the finish moved from the baseline (+ = later). */
export const finishVariance = (a: GanttActivity) => { const f = finishOf(a); return f && a.baselineFinish ? Math.round((Date.parse(f.slice(0, 10)) - Date.parse(a.baselineFinish.slice(0, 10))) / 86_400_000) : null }
export const pctOf = (a: GanttActivity) => (progressOf(a) === 'complete' ? 100 : Math.floor(a.percentComplete))

// Day columns are wide enough for -1049.75d: a cut number reads as another one.
export const COLUMNS: readonly Column[] = [
  { id: 'start', label: 'Start', full: 'Start', width: 86, text: a => date(startOf(a)), sort: startOf },
  { id: 'finish', label: 'Finish', full: 'Finish', width: 86, text: a => date(finishOf(a)), sort: finishOf },
  { id: 'float', label: 'Float', full: 'Total float', width: 66, right: true, text: a => (open(a) ? days(a.totalFloat) : ''), sort: a => (open(a) ? a.totalFloat : null) },
  { id: 'pct', label: '% done', full: 'Percent complete', width: 58, right: true, text: a => (a.activityType === 'milestone' ? '' : `${pctOf(a)}%`), sort: a => pctOf(a) },
  { id: 'dur', label: 'Dur.', full: 'Original duration', width: 62, right: true, text: a => days(a.duration), sort: a => a.duration },
  { id: 'rem', label: 'Rem.', full: 'Remaining duration', width: 62, right: true, text: a => (open(a) ? days(a.remainingDuration) : '0d'), sort: a => (open(a) ? a.remainingDuration : 0) },
  { id: 'free', label: 'Free', full: 'Free float', width: 62, right: true, text: a => (open(a) ? days(a.freeFloat) : ''), sort: a => (open(a) ? a.freeFloat ?? null : null) },
  { id: 'lateStart', label: 'Late start', full: 'Late start', width: 94, pad: true, text: a => (open(a) ? date(a.lateStart) : ''), sort: a => (open(a) ? a.lateStart ?? null : null) },
  { id: 'lateFinish', label: 'Late finish', full: 'Late finish', width: 86, text: a => (open(a) ? date(a.lateFinish) : ''), sort: a => (open(a) ? a.lateFinish ?? null : null) },
  { id: 'blFinish', label: 'Baseline', full: 'Baseline finish', width: 94, pad: true, text: a => date(a.baselineFinish), sort: a => a.baselineFinish ?? null },
  { id: 'var', label: 'Var.', full: 'Finish variance against the baseline (calendar days)', width: 58, right: true, text: a => { const v = finishVariance(a); return v == null ? '' : `${v > 0 ? '+' : ''}${v}d` }, sort: finishVariance },
  { id: 'cal', label: 'Calendar', full: 'Calendar', width: 128, pad: true, text: (a, c) => c(a.calendarId), sort: a => a.calendarId ?? null },
  { id: 'cstr', label: 'Constraint', full: 'Constraint', width: 132, pad: true, text: a => (a.constraintType ? `${a.constraintType} ${date(a.constraintDate)}`.trim() : ''), sort: a => a.constraintType ?? null },
]
export const COLUMN = new Map(COLUMNS.map(c => [c.id, c]))
export const DEFAULT_COLUMNS: ColumnId[] = ['start', 'finish', 'float', 'pct']
/** Known columns once each, in the table's own order. */
export const cleanColumns = (ids: readonly unknown[]): ColumnId[] => COLUMNS.map(c => c.id).filter(c => ids.includes(c))

/** Table and chart widths for a measured container. The chart keeps at least `minChart`; columns that do not fit are dropped from the end. */
export const ID_WIDTH = 82, NAME_MIN = 190, NAME_MAX = 340, MIN_CHART = 400
export function layoutColumns(width: number, chosen: readonly ColumnId[]): { shown: ColumnId[]; dropped: ColumnId[]; name: number; id: boolean; table: number; chart: number } {
  const id = width >= 860
  const base = id ? ID_WIDTH : 0
  const shown: ColumnId[] = []
  let used = base + NAME_MIN
  // Below this width the ID and dates sit under the name, as a list; columns would leave no chart.
  if (id) for (const c of chosen) { const w = COLUMN.get(c)!.width; if (width - used - w < MIN_CHART) break; used += w; shown.push(c) }
  // Room beyond a comfortable chart goes to the name, up to a limit.
  const spare = width - used - Math.max(MIN_CHART, Math.round(width * 0.45))
  const name = Math.min(NAME_MAX, NAME_MIN + Math.max(0, spare))
  const table = used - NAME_MIN + name
  return { shown, dropped: chosen.filter(c => !shown.includes(c)), name, id, table, chart: Math.max(120, width - table) }
}

const valueOf = (a: GanttActivity, k: SortKey) => (k === 'id' ? a.activityId : k === 'name' ? a.name : COLUMN.get(k)!.sort(a))
/** Sorts by one column; activities without a value go last either way, and ties fall back to start, then ID. */
export function comparator(sort: Sort | null): (a: GanttActivity, b: GanttActivity) => number {
  const byStart = (a: GanttActivity, b: GanttActivity) => (startOf(a) || '9').localeCompare(startOf(b) || '9') || a.activityId.localeCompare(b.activityId, 'en', { numeric: true })
  if (!sort) return byStart
  return (a, b) => {
    const x = valueOf(a, sort.key), y = valueOf(b, sort.key)
    if (x == null || y == null) return x == null && y == null ? byStart(a, b) : x == null ? 1 : -1
    const d = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'en', { numeric: true })
    return d ? (sort.desc ? -d : d) : byStart(a, b)
  }
}
