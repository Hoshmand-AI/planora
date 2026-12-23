// Primavera P6 native export (.xer). Tab-delimited tables: CALENDAR, PROJECT, PROJWBS, TASK, TASKPRED
// (+ MEMOTYPE/TASKMEMO when activities carry override reasons).
// Dates use P6's "yyyy-mm-dd hh:mm" form; durations and lags are hours on each activity's calendar.
// Text is kept to Windows-1252 characters because P6 reads XER in the client code page; encode the
// result with encodeXer() from '@/lib/parsers/xer-codec' (the importer decodes with the same table).
//
// Two paths:
//  - exportXer: builds a new XER from a schedule (RunF9 plans, MS Project / Excel uploads).
//  - exportXerFromOriginal: for an uploaded P6 file, re-emits the original file row for row and only
//    replaces the dates and float RunF9 recalculated, so calendars (ids, names, work hours), percent
//    complete types, LOE activities, milestone types, WBS, baselines, activity codes, UDFs, resources,
//    cost accounts and notebooks survive the round trip untouched.

import type { CpmResult, GeneratedSchedule, LagCalendar, LinkType, ConstraintType, ProgressMode, WorkCalendar, WorkPeriod } from '@/lib/planning/types'
import { buildWbs } from './wbs'
import { isCp1252 } from '@/lib/parsers/xer-codec'
import { xerCalendarTimes, xerWorkCalendar } from '@/lib/parsers/xer-parser'
import { readXer } from '@/lib/parsers/xer-reader'
import { isoAt } from '@/lib/parsers/p6-common'
import { isMinutePrecise, normalizeConstraintType } from '@/lib/planning/cpm-input'
import { linkIndex } from '@/lib/planning/uploaded-edits'
import { datedPeriods, edgeStamp, exactDurations, exactTimes, hoursText, lagCalendarFor, lagMinutesOn, lagOptionOf, stamp, weekPeriods, dayOfFinish, type ExactTimes } from './exact'
import { xerResourceTables } from './resources'

const PRED: Record<LinkType, string> = { FS: 'PR_FS', SS: 'PR_SS', FF: 'PR_FF', SF: 'PR_SF' }
const CSTR: Record<ConstraintType, string> = { SNET: 'CS_MSOA', SNLT: 'CS_MSOB', FNET: 'CS_MEOA', FNLT: 'CS_MEOB', SO: 'CS_MSO', FO: 'CS_MEO', MSO: 'CS_MANDSTART', MFO: 'CS_MANDFIN' }

const FINISH_CSTR = new Set<ConstraintType>(['FNET', 'FNLT', 'FO', 'MFO'])

/** Characters P6 handles in XER (Windows-1252); others are replaced with ASCII equivalents or '?'. */
export function xerText(v: unknown): string {
  return Array.from(String(v ?? '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/[≥]/g, '>=').replace(/[≤]/g, '<=').replace(/[→]/g, '->').replace(/[←]/g, '<-')
    .replace(/[–—]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...'))
    .map(ch => (ch >= ' ' && ch !== '\x7f' && !(ch >= '\x80' && ch < '\xa0') && isCp1252(ch) ? ch : '?'))
    .join('')
}

/** P6 limits activity names to 120 characters. */
export const P6_NAME_MAX = 120

/** P6's "Calendar for scheduling relationship lag" */
const LAG_CALENDAR: Record<LagCalendar, string> = { predecessor: 'rcal_Predecessor', successor: 'rcal_Successor', project: 'rcal_ProjDefault', '24h': 'rcal_24Hour' }
const xerDate = (at: string | null) => (at ? at.replace('T', ' ') : '')

const dt = (d: string | null | undefined, time: string) => (d ? `${d.slice(0, 10)} ${time}` : '')
/** Finish time of day for a calendar: 08:00 start, its work hours, plus a lunch hour on 8h+ days. */
const finishTime = (hours: number) => {
  const end = 8 + hours + (hours >= 8 ? 1 : 0)
  // More than 15 hours cannot start at 08:00: clndrData writes one period from 00:00, ending at `hours`.
  if (hours > 15 && hours < 24) return `${String(Math.floor(hours)).padStart(2, '0')}:${String(Math.round((hours % 1) * 60)).padStart(2, '0')}`
  return end >= 24 ? '23:59' : `${String(Math.floor(end)).padStart(2, '0')}:${String(Math.round((end % 1) * 60)).padStart(2, '0')}`
}
/**
 * P6 project ID (proj_short_name, 40 characters max): the project's own name, cut at a word boundary
 * when it is longer. Characters P6 rejects in IDs (quotes, '|', backslash) are dropped.
 */
export function projShortName(name: string): string {
  const clean = xerText(name).replace(/["'|\\]/g, '').replace(/\s+/g, ' ').trim()
  if (clean.length <= 40) return clean || 'RUNF9'
  const cut = clean.slice(0, 41)
  const atWord = cut.lastIndexOf(' ')
  return (atWord >= 20 ? cut.slice(0, atWord) : clean.slice(0, 40)).trim()
}

/** An activity name as P6 can store it: XER characters, and at most P6_NAME_MAX of them, cut after a whole word with "...". */
export function p6ActivityName(name: string): string {
  const clean = xerText(name)
  if (clean.length <= P6_NAME_MAX) return clean
  const room = P6_NAME_MAX - 3
  const cut = clean.slice(0, room + 1)
  const atWord = cut.lastIndexOf(' ')
  return `${(atWord >= room * 0.6 ? cut.slice(0, atWord) : clean.slice(0, room)).replace(/[\s,;:&(\u2013-]+$/, '')}...`
}

/** Excel serial day number used by P6 calendar exceptions (days since 1899-12-30). */
function serial(iso: string): number {
  return Math.round((Date.parse(iso + 'T00:00:00Z') - Date.UTC(1899, 11, 30)) / 86_400_000)
}

function hhmm(h: number): string {
  const hh = Math.floor(h), mm = Math.round((h - hh) * 60)
  // The end of the day is 00:00 in P6 (a 24-hour day is s|00:00|f|00:00), never 24:00.
  if (hh >= 24) return '00:00'
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

/**
 * Work periods of a day as [start, end] hours: 08:00 start with a 12:00-13:00 lunch on days over
 * 6 hours; days over 15 hours do not fit after 08:00 and are one period from 00:00 (as msp-xml does).
 */
export function xerWorkPeriods(hoursPerDay: number): [number, number][] {
  const h = Math.max(0, Math.min(24, hoursPerDay))
  if (h > 15) return [[0, h]]
  return h > 6 ? [[8, 12], [13, 9 + h]] : [[8, 8 + h]]
}

/** P6 clndr_data: working days 1=Sunday..7=Saturday with time intervals; exceptions are holidays. */
export function clndrData(c: WorkCalendar): string {
  const periods = xerWorkPeriods(c.hoursPerDay)
  const day = (d: number) => {
    if (!c.workDays.includes(d as WorkCalendar['workDays'][number])) return `(0||${d + 1}()())`
    const parts = periods.map(([from, to], i) => `(0||${i}(s|${hhmm(from)}|f|${hhmm(to)})())`)
    return `(0||${d + 1}()(${parts.join('')}))`
  }
  const days = [0, 1, 2, 3, 4, 5, 6].map(day).join('')
  const exc = (c.holidays || []).map((h, i) => `(0||${i}(d|${serial(h)})())`).join('')
  return `(0||CalendarData()((0||DaysOfWeek()(${days}))(0||VIEW(ShowTotal|Y)())(0||Exceptions()(${exc}))))`
}

/** P6 clndr_data with the calendar's own working periods: each weekday's, and every exception (days off, extra days, changed hours). */
export function exactClndrData(c: WorkCalendar): string {
  const spans = (times: WorkPeriod[]) => times.map((t, i) => `(0||${i}(s|${t.from}|f|${t.to === '24:00' ? '00:00' : t.to})())`).join('')
  const days = weekPeriods(c).map((t, d) => `(0||${d + 1}()(${spans(t)}))`).join('')
  const exc = datedPeriods(c).map(([d, t], i) => `(0||${i}(d|${serial(d)})(${spans(t)}))`).join('')
  return `(0||CalendarData()((0||DaysOfWeek()(${days}))(0||VIEW(ShowTotal|Y)())(0||Exceptions()(${exc}))))`
}

/**
 * Calendar ids for the XER: the schedule's own ids when they are already P6 ids (positive integers,
 * e.g. an uploaded P6 file), so a round trip does not renumber calendars; otherwise 100, 101, ...
 */
function calendarIds(cals: WorkCalendar[]): Map<string, number> {
  const numeric = cals.map(c => (/^[1-9]\d{0,9}$/.test(c.id) ? Number(c.id) : NaN))
  if (numeric.every(n => !isNaN(n)) && new Set(numeric).size === numeric.length) return new Map(cals.map((c, i) => [c.id, numeric[i]]))
  return new Map(cals.map((c, i) => [c.id, 100 + i]))
}

export function exportXer(s: GeneratedSchedule, projectName: string, opts: { exportedBy?: string; now?: Date; projectShortName?: string; progressMode?: ProgressMode } = {}): string {
  const now = opts.now || new Date()
  const today = now.toISOString().slice(0, 10)
  const t = s.cpm?.times || {}
  const { root, nodes, rows } = buildWbs(s, projectName)
  // P6 names the top WBS node after the project ID. A rebuilt upload keeps the ID and name its file gave the project.
  const projectId = projShortName(s.sourceWbs?.code || opts.projectShortName || projectName)
  const lines: string[] = []
  const table = (name: string, fields: string[], data: (string | number)[][]) => {
    lines.push(`%T\t${name}`, `%F\t${fields.join('\t')}`)
    for (const r of data) lines.push(`%R\t${r.map(xerText).join('\t')}`)
  }
  lines.push(['ERMHDR', '19.12', today, 'Project', xerText(opts.exportedBy || 'RunF9'), 'RunF9', 'dbxDatabaseNoName', 'Project Management', 'USD'].join('\t'))

  const PROJ = 1
  const calId = calendarIds(s.calendars)
  const driving = new Set(s.cpm?.longestPathSet ?? s.cpm?.longestPath ?? [])
  const minute = isMinutePrecise(s.options)
  const calById = new Map(s.calendars.map(c => [c.id, c]))
  const defaultCal = calById.get(s.defaultCalendarId) ?? s.calendars[0]
  const calOf = (id?: string) => (id && calById.get(id)) || defaultCal
  const hoursOf = (calendarId?: string) => s.calendars.find(c => c.id === (calendarId || s.defaultCalendarId))?.hoursPerDay || 8

  table('CALENDAR', ['clndr_id', 'default_flag', 'clndr_name', 'proj_id', 'base_clndr_id', 'last_chng_date', 'clndr_type', 'day_hr_cnt', 'week_hr_cnt', 'month_hr_cnt', 'year_hr_cnt', 'rsrc_private', 'clndr_data'],
    s.calendars.map(c => [calId.get(c.id)!, c.id === s.defaultCalendarId ? 'Y' : 'N', c.name, PROJ, '', dt(today, '00:00'), 'CA_Project', c.hoursPerDay, c.hoursPerDay * c.workDays.length, Math.round(c.hoursPerDay * c.workDays.length * 4.33), c.hoursPerDay * c.workDays.length * 52, 'N', minute ? exactClndrData(c) : clndrData(c)]))

  // The project's dates with their time of day when the schedule is calculated to the minute.
  const o = s.options
  const projectStart = minute ? xerDate(stamp(s.projectStart, o?.projectStartAt, defaultCal, 'start')) : dt(s.projectStart, '08:00')
  const dataDate = !s.dataDate ? projectStart : minute ? xerDate(stamp(s.dataDate, o?.dataDateAt, defaultCal, 'start')) : dt(s.dataDate, '08:00')
  const mustFinish = !s.mustFinishBy ? '' : minute ? xerDate(stamp(s.mustFinishBy, o?.mustFinishByAt, defaultCal, 'finish')) : dt(s.mustFinishBy, finishTime(hoursOf()))
  const lastFinish = minute ? Object.values(t).map(x => x.earlyFinishAt ?? '').sort().pop() : null
  const critical = o?.criticalRule

  table('PROJECT', ['proj_id', 'fy_start_month_num', 'rsrc_self_add_flag', 'allow_complete_flag', 'rsrc_multi_assign_flag', 'checkout_flag', 'project_flag', 'step_complete_flag', 'cost_qty_recalc_flag', 'batch_sum_flag', 'name_sep_char', 'def_complete_pct_type', 'proj_short_name', 'acct_id', 'orig_proj_id', 'source_proj_id', 'base_type_id', 'clndr_id', 'sum_base_proj_id', 'task_code_base', 'task_code_step', 'priority_num', 'wbs_max_sum_level', 'strgy_priority_num', 'last_checksum', 'critical_drtn_hr_cnt', 'def_cost_per_qty', 'last_recalc_date', 'plan_start_date', 'plan_end_date', 'scd_end_date', 'add_date', 'last_tasksum_date', 'fcst_start_date', 'def_duration_type', 'task_code_prefix', 'guid', 'def_qty_type', 'add_by_name', 'web_local_root_path', 'proj_url', 'def_rate_type', 'add_act_remain_flag', 'act_this_per_link_flag', 'def_task_type', 'act_pct_link_flag', 'critical_path_type', 'task_code_prefix_flag', 'def_rollup_dates_flag', 'use_project_baseline_flag', 'rem_target_link_flag', 'reset_planned_flag', 'allow_neg_act_flag', 'sum_assign_level', 'last_fin_dates_id', 'last_baseline_update_date', 'cr_external_key', 'apply_actuals_date', 'location_id', 'loaded_scope_level', 'export_flag', 'new_fin_dates_id', 'baselines_to_export', 'baseline_names_to_export', 'next_data_date', 'close_period_flag', 'sum_refresh_date', 'trsrcsum_loaded'],
    [[PROJ, 1, 'Y', 'Y', 'Y', 'N', 'Y', 'N', 'N', 'Y', '.', 'CP_Drtn', projectId, '', '', '', '', calId.get(s.defaultCalendarId)!, '', 1000, 10, 10, 2, 500, '', critical?.kind === 'float' ? critical.maxHours : 0, 0,
      // last_recalc_date = data date; plan_end_date = P6 "Must Finish By" (the required finish, so float after F9 matches); scd_end_date = forecast
      dataDate, projectStart, mustFinish, lastFinish ? xerDate(lastFinish) : dt(s.cpm?.projectFinish, finishTime(hoursOf())), dt(today, '00:00'), '', '', 'DT_FixedDUR2', 'A', '', 'QT_Hour', xerText(opts.exportedBy || 'RunF9'), '', '', 'COST_PER_QTY', 'Y', 'Y', 'TT_Task', 'N', critical?.kind === 'longest_path' ? 'CT_DrivPath' : 'CT_TotFloat', 'Y', 'Y', 'Y', 'Y', 'N', 'N', 'SL_Taskrsrc', '', '', '', '', '', 7, 'Y', '', '', '', dataDate, 'N', '', 'N']])

  // Scheduling options: how out-of-sequence progress is scheduled (P6 Retained Logic / Progress Override),
  // so P6 recalculates the file the way RunF9 did.
  const mode = opts.progressMode ?? 'retained'
  table('SCHEDOPTIONS', ['schedoptions_id', 'proj_id', 'sched_retained_logic', 'sched_progress_override', ...(o ? ['sched_calendar_on_relationship_lag'] : [])],
    [[1, PROJ, mode === 'retained' ? 'Y' : 'N', mode === 'override' ? 'Y' : 'N', ...(o ? [LAG_CALENDAR[o.lagCalendar ?? 'predecessor']] : [])]])

  // WBS: project node + phases + work packages.
  const wbsId = new Map<string, number>()
  const wbsRows: (string | number)[][] = []
  let nextWbs = 1000
  const projNode = nextWbs++
  wbsRows.push([projNode, PROJ, '', 1, 1, 'Y', 'N', 'WS_Open', s.sourceWbs ? projectId : root, xerText(s.sourceWbs?.name || projectName), '', ''])
  const addNode = (n: (typeof nodes)[number], parent: number, seq: number) => {
    const id = nextWbs++
    wbsId.set(n.code, id)
    wbsRows.push([id, PROJ, '', seq, 1, 'N', 'N', 'WS_Open', n.short, n.name, '', parent])
    n.children.forEach((c, i) => addNode(c, id, (i + 1) * 10))
  }
  nodes.forEach((n, i) => addNode(n, projNode, (i + 1) * 10))
  table('PROJWBS', ['wbs_id', 'proj_id', 'obs_id', 'seq_num', 'est_wt', 'proj_node_flag', 'sum_data_flag', 'status_code', 'wbs_short_name', 'wbs_name', 'phase_id', 'parent_wbs_id'], wbsRows)

  // Activities.
  const taskId = new Map<string, number>()
  let nextTask = 10000
  const hasPred = new Set(s.links.map(l => l.to))
  const taskRows: (string | number)[][] = []
  // Columns only some schedules need: the second constraint, suspended work and dates from other projects.
  const extra = s.activities.some(a => a.constraint2 || a.resumeDate || a.suspendDate || a.externalEarlyStart || a.externalLateFinish)
  for (const r of rows) {
    if (r.kind !== 'activity' || !r.activity) continue
    const a = r.activity
    const tm = t[a.id]
    const id = nextTask++
    taskId.set(a.id, id)
    const h = hoursOf(a.calendarId)
    const fin = finishTime(h)
    const msKind = a.milestoneKind ?? (hasPred.has(a.id) ? 'finish' : 'start')
    const type = a.type === 'milestone' ? (msKind === 'finish' ? 'TT_FinMile' : 'TT_Mile') : 'TT_Task'
    // Uploaded activities carry their own baseline fields (possibly empty); never invent planned/target
    // dates for them. RunF9-built plans have no baseline yet, so their planned dates are the CPM dates.
    const fromUpload = a.baselineStart !== undefined || a.baselineFinish !== undefined
    const targetStart = fromUpload ? a.baselineStart : tm?.earlyStart
    const targetFinish = fromUpload ? a.baselineFinish : tm?.earlyFinish
    const dur = a.duration * h
    const done = !!a.actualFinish || a.status === 'complete'
    const active = !done && !!a.actualStart
    // Not-started work keeps its own remaining duration too (P6 schedules it on remaining).
    const remaining = done ? 0 : (a.remaining ?? a.duration) * h
    const pct = done ? 100 : active ? Math.max(0, Math.min(99, Math.round(a.percentComplete ?? (dur ? 100 * (1 - remaining / dur) : 0)))) : 0
    const cal = calOf(a.calendarId)
    const x = minute ? exactTimes(tm) : null, d = minute ? exactDurations(a, cal) : null
    const at = (day: string | null | undefined, exact: string | null | undefined, edge: 'start' | 'finish') =>
      (minute ? xerDate(stamp(day, exact, cal, a.type === 'milestone' ? msKind : edge)) : dt(day, edge === 'start' ? '08:00' : fin))
    // Without a time of its own a constraint is written at the instant the calculation takes it for; a milestone is one moment, whatever the type.
    const instant = a.type === 'milestone' || (d && !d.original && !d.remaining && !a.actualStart) ? msKind : null
    const constraintAt = (k: typeof a.constraint) => {
      if (!k) return ''
      const edge = instant ?? (FINISH_CSTR.has(k.type) ? 'finish' : 'start')
      return xerDate(minute && k.at?.slice(0, 10) !== k.date.slice(0, 10) ? edgeStamp(k.date, cal, edge) : stamp(k.date, k.at, cal, edge))
    }
    // P6 writes where the remaining work begins as the early start of started work, never its actual start.
    const early = active ? tm?.remainingStart ?? tm?.earlyStart : tm?.earlyStart
    const es = x ? xerDate(active ? x.resume ?? x.es : x.es) : dt(early, '08:00'), ef = x ? xerDate(x.ef) : dt(tm?.earlyFinish, fin)
    const ls = x ? xerDate(x.ls) : dt(tm?.lateStart, '08:00'), lf = x ? xerDate(x.lf) : dt(tm?.lateFinish, fin)
    const constraintTime = a.constraint && (a.constraint.type === 'FNET' || a.constraint.type === 'FNLT' || a.constraint.type === 'FO' || a.constraint.type === 'MFO') ? fin : '08:00'
    taskRows.push([
      id, PROJ, wbsId.get(r.wbsCode) ?? projNode, calId.get(a.calendarId || s.defaultCalendarId) ?? calId.get(s.defaultCalendarId)!,
      pct, 'N', 1, 'N', 'N', 'CP_Drtn', type, 'DT_FixedDUR2', done ? 'TK_Complete' : active ? 'TK_Active' : 'TK_NotStart', a.code, p6ActivityName(a.name), '',
      x ? hoursText(x.totalFloat) : (tm?.totalFloat ?? 0) * h, x ? hoursText(x.freeFloat) : (tm?.freeFloat ?? 0) * h, d ? hoursText(d.remaining) : remaining, 0, 0, 0, d ? hoursText(d.original) : dur, 0, 0, 0,
      minute ? constraintAt(a.constraint) : a.constraint ? dt(a.constraint.date, constraintTime) : '', at(a.actualStart, a.actualStartAt, 'start'), at(a.actualFinish, a.actualFinishAt, 'finish'),
      ls, lf, '',
      es, ef, es, ef,
      at(targetStart, null, 'start'), at(targetFinish, null, 'finish'), ls, lf,
      a.constraint ? CSTR[a.constraint.type] : '', 'PT_Normal', driving.has(a.id) ? 'Y' : 'N',
      ...(extra ? [a.constraint2 ? CSTR[a.constraint2.type] : '', constraintAt(a.constraint2), xerDate(stamp(a.suspendDate, a.suspendDate, cal, 'start')), xerDate(stamp(a.resumeDate, a.resumeDate, cal, 'start')), xerDate(stamp(a.externalEarlyStart, a.externalEarlyStart, cal, 'start')), xerDate(stamp(a.externalLateFinish, a.externalLateFinish, cal, 'finish'))] : []),
    ])
  }
  table('TASK', ['task_id', 'proj_id', 'wbs_id', 'clndr_id', 'phys_complete_pct', 'rev_fdbk_flag', 'est_wt', 'lock_plan_flag', 'auto_compute_act_flag', 'complete_pct_type', 'task_type', 'duration_type', 'status_code', 'task_code', 'task_name', 'rsrc_id', 'total_float_hr_cnt', 'free_float_hr_cnt', 'remain_drtn_hr_cnt', 'act_work_qty', 'remain_work_qty', 'target_work_qty', 'target_drtn_hr_cnt', 'target_equip_qty', 'act_equip_qty', 'remain_equip_qty', 'cstr_date', 'act_start_date', 'act_end_date', 'late_start_date', 'late_end_date', 'expect_end_date', 'early_start_date', 'early_end_date', 'restart_date', 'reend_date', 'target_start_date', 'target_end_date', 'rem_late_start_date', 'rem_late_end_date', 'cstr_type', 'priority_type', 'driving_path_flag',
    ...(extra ? ['cstr_type2', 'cstr_date2', 'suspend_date', 'resume_date', 'external_early_start_date', 'external_late_end_date'] : [])], taskRows)

  let nextPred = 50000
  const predRows: (string | number)[][] = []
  const actById = new Map(s.activities.map(a => [a.id, a]))
  for (const l of s.links) {
    const from = taskId.get(l.from), to = taskId.get(l.to)
    if (from === undefined || to === undefined) continue
    const pred = actById.get(l.from)
    const link = [nextPred++, to, from, PROJ, PROJ, PRED[l.type]]
    if (minute) {
      // P6 counts every lag of a project on one calendar: a relationship with its own is written as the hours that reach the same date.
      const p = calOf(pred?.calendarId), q = calOf(actById.get(l.to)?.calendarId)
      predRows.push([...link, hoursText(lagMinutesOn(l, lagCalendarFor(lagOptionOf(s, l), p, q, defaultCal), lagCalendarFor(o?.lagCalendar ?? 'predecessor', p, q, defaultCal), t[l.from]))])
      continue
    }
    // Lag is in work days on the predecessor's calendar (P6's default lag calendar)
    predRows.push([...link, l.lag * hoursOf(pred?.calendarId)])
  }
  table('TASKPRED', ['task_pred_id', 'task_id', 'pred_task_id', 'proj_id', 'pred_proj_id', 'pred_type', 'lag_hr_cnt'], predRows)

  // Resources and assignments (RSRC, RSRCRATE, TASKRSRC), so a round trip keeps them.
  for (const t of xerResourceTables(s, taskId, calId, PROJ, s.dataDate || s.projectStart)) table(t.name, t.fields, t.rows)

  // Notebook: the reasons recorded for the scheduler's overrides, so they travel with the activity.
  const memoRows: (string | number)[][] = []
  let nextMemo = 70000
  for (const a of s.activities) {
    const id = taskId.get(a.id)
    const reasons = (a.overrides || []).filter(o => o.reason)
    if (id === undefined || !reasons.length) continue
    const esc = (v: string) => v.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!))
    const text = reasons.map(o => `${o.field}${o.from !== undefined || o.to !== undefined ? ` ${String(o.from ?? '')} -> ${String(o.to ?? '')}` : ''}: ${o.reason} (${o.by}, ${String(o.at).slice(0, 10)})`)
    memoRows.push([nextMemo++, id, 1, PROJ, `<HTML><BODY><P>RunF9 overrides</P>${text.map(x => `<P>${esc(x)}</P>`).join('')}</BODY></HTML>`])
  }
  if (memoRows.length) {
    table('MEMOTYPE', ['memo_type_id', 'seq_num', 'eps_flag', 'proj_flag', 'wbs_flag', 'task_flag', 'memo_type'], [[1, 1, 'N', 'N', 'N', 'Y', 'RunF9 overrides']])
    table('TASKMEMO', ['memo_id', 'task_id', 'memo_type_id', 'proj_id', 'task_memo'], memoRows)
  }

  lines.push('%E')
  return lines.join('\r\n') + '\r\n'
}

/* ─── Uploaded P6 files: pass the original through ─────── */

/** RunF9's recalculated values for one P6 activity (dates ISO yyyy-mm-dd, float in work days). */
export interface XerTaskUpdate {
  earlyStart: string
  earlyFinish: string
  lateStart: string
  lateFinish: string
  totalFloat: number
  freeFloat: number
  driving: boolean
  /** In-progress work: where its remaining duration begins */
  remainingStart?: string | null
  /** The same values to the minute, when the schedule was calculated so */
  exact?: ExactTimes | null
}

/** Recalculated values keyed by P6 task_id, from an uploaded schedule's activities and RunF9's CPM. */
export function xerUpdatesFrom(activities: { id: string; sourceId?: string | null }[], cpm: CpmResult): Map<string, XerTaskUpdate> {
  const driving = new Set(cpm.longestPathSet ?? cpm.longestPath)
  const out = new Map<string, XerTaskUpdate>()
  for (const a of activities) {
    const t = cpm.times[a.id]
    if (!a.sourceId || !t) continue
    out.set(a.sourceId, { earlyStart: t.earlyStart, earlyFinish: t.earlyFinish, lateStart: t.lateStart, lateFinish: t.lateFinish, totalFloat: t.totalFloat, freeFloat: t.freeFloat, driving: driving.has(a.id), remainingStart: t.remainingStart ?? null, exact: exactTimes(t) })
  }
  return out
}

/** Edits made in RunF9, keyed by P6 task_id, to write into the original XER (durations in work days). */
export interface XerEdits {
  tasks: Map<string, { remainingDays?: number; originalDays?: number; constraint?: { type: ConstraintType; date: string } | null
    /** The second constraint goes too when both were cleared, or a new first one of its type replaced it (every type set, in order) */
    clearSecond?: boolean; setTypes?: ConstraintType[]
    progress?: { actualStart: string; actualFinish: string | null } }>
  setLinks: { pred: string; succ: string; type: LinkType; lagDays: number }[]
  removeLinks: { pred: string; succ: string }[]
  /**
   * The link edits one by one, in the order they were made. A pair of activities can have more than
   * one relationship (SS and FF); each edit changes or removes one of them, chosen as RunF9's own
   * model does (linkIndex): `fromType` / the type of a removal names which. When absent, removeLinks
   * then setLinks are applied the same way.
   */
  linkOps?: ({ kind: 'set'; pred: string; succ: string; type: LinkType; lagDays: number; fromType?: LinkType } | { kind: 'remove'; pred: string; succ: string; type?: LinkType })[]
}

type EditLike = { status: 'applied' | 'skipped'; change: { kind: string; activityId?: string; remaining?: number; actualStart?: string; actualFinish?: string | null; predecessorId?: string; successorId?: string; type?: LinkType; fromType?: LinkType; lag?: number; constraint?: { type: ConstraintType; date: string } | null } }

/** Replay the applied edits of an uploaded schedule onto P6 task ids (the last edit of a field wins). */
export function xerEditsFrom(activities: { id: string; sourceId?: string | null; status?: string }[], edits: EditLike[]): XerEdits {
  const byId = new Map(activities.map(a => [a.id, a]))
  const src = (id?: string) => (id ? byId.get(id)?.sourceId || null : null)
  const tasks: XerEdits['tasks'] = new Map()
  const set = new Map<string, XerEdits['setLinks'][number]>()
  const removed = new Map<string, XerEdits['removeLinks'][number]>()
  const linkOps: NonNullable<XerEdits['linkOps']> = []
  for (const e of edits) {
    if (e.status !== 'applied') continue
    const c = e.change
    if (c.kind === 'duration' || c.kind === 'constraint' || c.kind === 'progress') {
      const t = src(c.activityId)
      if (!t) continue
      const cur = tasks.get(t) || {}
      // Progress reported in RunF9: the actual dates go into the file, so P6 opens with them.
      if (c.kind === 'progress') { if (c.actualStart) cur.progress = { actualStart: c.actualStart, actualFinish: c.actualFinish ?? null } }
      else if (c.kind === 'duration') {
        cur.remainingDays = c.remaining
        if (byId.get(c.activityId!)?.status !== 'in_progress') cur.originalDays = c.remaining
      } else {
        cur.constraint = c.constraint ?? null
        if (c.constraint) cur.setTypes = [...(cur.setTypes ?? []), c.constraint.type]
        else cur.clearSecond = true
      }
      tasks.set(t, cur)
    } else if (c.kind === 'link_set' || c.kind === 'link_remove') {
      const pred = src(c.predecessorId), succ = src(c.successorId)
      if (!pred || !succ) continue
      const key = `${pred}>${succ}`
      if (c.kind === 'link_set') { removed.delete(key); set.set(key, { pred, succ, type: c.type || 'FS', lagDays: c.lag ?? 0 }); linkOps.push({ kind: 'set', pred, succ, type: c.type || 'FS', lagDays: c.lag ?? 0, ...(c.fromType ? { fromType: c.fromType } : {}) }) }
      else { set.delete(key); removed.set(key, { pred, succ }); linkOps.push({ kind: 'remove', pred, succ, ...(c.type ? { type: c.type } : {}) }) }
    }
  }
  return { tasks, setLinks: [...set.values()], removeLinks: [...removed.values()], linkOps }
}

/**
 * Re-emit an uploaded XER with RunF9's recalculated early/late dates, float and driving-path flag on
 * open activities, and RunF9's forecast as the project's scheduled finish. Every other table, row
 * and field (including the file's own time of day on unchanged dates) is written back exactly as read.
 * With `opts.edits`, the edits made in RunF9 are written in too: progress (actual dates and status), durations (target/remaining hours),
 * constraints, and TASKPRED rows changed, removed or added.
 */
export function exportXerFromOriginal(original: string, updates: Map<string, XerTaskUpdate>, opts: { forecastFinish?: string | null; edits?: XerEdits | null; progressMode?: ProgressMode | null; lagCalendar?: LagCalendar | null } = {}): string {
  const { tables, decimal } = readXer(original)
  const cal = new Map((tables['CALENDAR'] || []).map(c => [c['clndr_id'], xerCalendarTimes(c)]))
  // A schedule calculated to the minute: dates typed in RunF9 go in at the instant the calculation took them for.
  const minute = [...updates.values()].some(u => u.exact)
  const workCal = new Map((tables['CALENDAR'] || []).map(c => [c['clndr_id'], xerWorkCalendar(c)]))
  const edits = opts.edits && (opts.edits.tasks.size || opts.edits.setLinks.length || opts.edits.removeLinks.length || opts.edits.linkOps?.length) ? opts.edits : null
  const projOfTasks = new Set<string>()
  for (const t of tables['TASK'] || []) if (updates.has(t['task_id']) && t['proj_id']) projOfTasks.add(t['proj_id'])
  const lastFinish = [...updates.values()].map(u => u.exact?.ef ?? '').sort().pop() ?? ''
  const projCal = new Map((tables['PROJECT'] || []).map(p => [p['proj_id'], p['clndr_id']]))
  const defaultCal = (tables['CALENDAR'] || []).find(c => c['default_flag'] === 'Y')?.['clndr_id']

  /** Replace the date part; keep the file's own value when the date did not change, else its time of day. */
  const withDate = (orig: string, iso: string, time: string) => {
    const o = orig.trim()
    if (o.slice(0, 10) === iso) return orig
    const m = o.match(/^\d{4}-\d{1,2}-\d{1,2}[ T](\d{1,2}:\d{2})/)
    return `${iso} ${m ? m[1] : time}`
  }
  /** Numbers go in with the file's own decimal symbol. */
  const num = (v: number) => (decimal === ',' ? String(v).replace('.', ',') : String(v))
  const hrs = (days: number, hpd: number) => num(Math.round(days * hpd * 100) / 100)
  /** Hours per day of the calendar a lag edited in RunF9 is counted on. */
  const lagDayHours = (pred: string, succ: string): number =>
    (opts.lagCalendar === '24h' ? 24 : (opts.lagCalendar === 'successor' ? calOfTask(succ) : opts.lagCalendar === 'project' ? cal.get(projCal.get(taskRow.get(succ)?.['proj_id'] ?? '') || '') ?? cal.get(defaultCal || '') : calOfTask(pred))?.hoursPerDay) || 8
  const taskRow = new Map((tables['TASK'] || []).map(t => [t['task_id'], t]))
  const calOfTask = (taskId: string) => {
    const t = taskRow.get(taskId)
    return (t && (cal.get(t['clndr_id']) || cal.get(projCal.get(t['proj_id']) || ''))) || cal.get(defaultCal || '')
  }
  const linkKey = (pred: string, succ: string) => `${pred.trim()}>${succ.trim()}`
  // Replay the link edits on the file's own TASKPRED rows. A pair can have several rows (SS and FF):
  // an edit changes or removes the one RunF9's model picked (linkIndex, on the types the rows have by
  // then), and adds a row only when the pair has none left. `fileLinks` holds each pair's rows in file order.
  interface LinkRow { predecessorId: string; successorId: string; type: LinkType; lagDays: number; fate: 'keep' | 'set' | 'remove'
    /** The lag was not edited: the row keeps its own hours (days are rounded) */
    ownLag: boolean }
  const fileLinks = new Map<string, LinkRow[]>()
  const pendingAdds: LinkRow[] = []
  const linkOps: NonNullable<XerEdits['linkOps']> = edits?.linkOps
    ?? [...(edits?.removeLinks || []).map(l => ({ kind: 'remove' as const, ...l })), ...(edits?.setLinks || []).map(l => ({ kind: 'set' as const, ...l }))]
  if (linkOps.length) {
    for (const p of tables['TASKPRED'] || []) {
      const predecessorId = (p['pred_task_id'] || '').trim(), successorId = (p['task_id'] || '').trim(), key = linkKey(predecessorId, successorId)
      const type = (Object.keys(PRED) as LinkType[]).find(t => PRED[t] === (p['pred_type'] || '').trim()) ?? 'FS'
      const lagDays = Math.round(((parseFloat(p['lag_hr_cnt'] || '0') || 0) / lagDayHours(predecessorId, successorId)) * 100) / 100
      const pair = fileLinks.get(key) ?? []
      pair.push({ predecessorId, successorId, type, lagDays, fate: 'keep', ownLag: true })
      fileLinks.set(key, pair)
    }
    for (const op of linkOps) {
      // The pair's relationships as they are now: a new one exists only while no file row is left.
      const live = [...(fileLinks.get(linkKey(op.pred, op.succ)) ?? []).filter(l => l.fate !== 'remove'), ...pendingAdds.filter(l => l.predecessorId === op.pred && l.successorId === op.succ)]
      if (op.kind === 'set') {
        const l = live[linkIndex(live, op.pred, op.succ, op.type, op.fromType)]
        if (l) Object.assign(l, { type: op.type, lagDays: op.lagDays, fate: 'set', ownLag: l.ownLag && l.lagDays === op.lagDays })
        else pendingAdds.push({ predecessorId: op.pred, successorId: op.succ, type: op.type, lagDays: op.lagDays, fate: 'set', ownLag: false })
      } else {
        const l = op.type ? live.find(x => x.type === op.type) : live[0]
        if (!l) continue
        l.fate = 'remove'
        if (pendingAdds.includes(l)) pendingAdds.splice(pendingAdds.indexOf(l), 1)
      }
    }
  }
  /** An edited lag in hours: to the minute when the schedule was calculated so. */
  const lagHours = (l: LinkRow) => { const hpd = lagDayHours(l.predecessorId, l.successorId); return minute ? num(hoursText(Math.round(l.lagDays * hpd * 60))) : hrs(l.lagDays, hpd) }
  /** Activities with a predecessor once the edits are in (a task without duration is then a finish milestone, else a start one). */
  const hasPred = new Set<string>()
  if (minute && edits) {
    const nth = new Map<string, number>()
    for (const p of tables['TASKPRED'] || []) {
      const key = linkKey(p['pred_task_id'] || '', p['task_id'] || ''), n = nth.get(key) ?? 0
      nth.set(key, n + 1)
      if (fileLinks.get(key)?.[n]?.fate !== 'remove' && updates.has((p['pred_task_id'] || '').trim())) hasPred.add((p['task_id'] || '').trim())
    }
    for (const l of pendingAdds) hasPred.add(l.successorId)
  }
  const rowSeen = new Map<string, number>()
  let nextPredId = Math.max(0, ...(tables['TASKPRED'] || []).map(p => Number(p['task_pred_id']) || 0)) + 1
  const predFields = ['task_pred_id', 'task_id', 'pred_task_id', 'proj_id', 'pred_proj_id', 'pred_type', 'lag_hr_cnt']
  /** New TASKPRED rows for the relationships added in RunF9, in the table's own column order. */
  const addRows = (fieldIdx: Map<string, number>) => {
    const rows: string[] = []
    const width = Math.max(0, ...fieldIdx.values()) + 1
    for (const l of pendingAdds) {
      const cols = new Array<string>(width).fill('')
      cols[0] = '%R'
      const put = (f: string, v: string) => { const i = fieldIdx.get(f); if (i !== undefined) cols[i] = v }
      const succ = taskRow.get(l.successorId), pred = taskRow.get(l.predecessorId)
      put('task_pred_id', String(nextPredId++)); put('task_id', l.successorId); put('pred_task_id', l.predecessorId)
      put('proj_id', succ?.['proj_id'] || ''); put('pred_proj_id', pred?.['proj_id'] || '')
      put('pred_type', PRED[l.type]); put('lag_hr_cnt', lagHours(l))
      rows.push(cols.join('\t'))
    }
    pendingAdds.length = 0
    return rows
  }

  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const endsWithNl = /(\r\n|\n|\r)$/.test(original)
  const lines = original.replace(/^﻿/, '').split(/\r\n|\n|\r/)
  if (endsWithNl && lines[lines.length - 1] === '') lines.pop()
  let table = ''
  let idx = new Map<string, number>()
  let sawPredTable = false
  const out = lines.flatMap((line): string[] => {
    const cols = line.split('\t')
    const tag = cols[0].trim()
    // Relationships added in RunF9 go at the end of the TASKPRED table (or a new one before %E).
    const flushAdds = (): string[] => (table === 'TASKPRED' && pendingAdds.length ? addRows(idx) : [])
    if (tag === '%T') { const added = flushAdds(); table = (cols[1] || '').trim(); if (table === 'TASKPRED') sawPredTable = true; return [...added, line] }
    if (tag === '%E') {
      const added = flushAdds()
      if (!sawPredTable && pendingAdds.length) {
        const fidx = new Map(predFields.map((f, i) => [f, i + 1]))
        return [...added, '%T\tTASKPRED', ['%F', ...predFields].join('\t'), ...addRows(fidx), line]
      }
      return [...added, line]
    }
    if (tag === '%F') { idx = new Map(cols.slice(1).map((f, i) => [f.trim(), i + 1])); return [line] }
    if (tag !== '%R') return [line]
    const get = (f: string) => (idx.has(f) ? (cols[idx.get(f)!] ?? '') : '')
    const set = (f: string, v: string) => { const i = idx.get(f); if (i === undefined) return; while (cols.length <= i) cols.push(''); cols[i] = v }
    if (table === 'TASKPRED' && edits) {
      const key = linkKey(get('pred_task_id'), get('task_id'))
      const nth = rowSeen.get(key) ?? 0
      rowSeen.set(key, nth + 1)
      const l = fileLinks.get(key)?.[nth]
      if (l?.fate === 'remove') return []
      if (!l || l.fate === 'keep') return [line]
      set('pred_type', PRED[l.type])
      if (!l.ownLag) set('lag_hr_cnt', lagHours(l))
      return [cols.join('\t')]
    }
    if (table === 'TASK') {
      const u = updates.get(get('task_id').trim())
      const te = edits?.tasks.get(get('task_id').trim())
      const c = cal.get(get('clndr_id').trim()) || cal.get(projCal.get(get('proj_id').trim()) || '') || cal.get(defaultCal || '')
      const finish = c?.finish || '17:00', hpd = c?.hoursPerDay || 8
      if (te) {
        const wc = minute ? workCal.get(get('clndr_id').trim()) || workCal.get(projCal.get(get('proj_id').trim()) || '') || workCal.get(defaultCal || '') : undefined
        /** An edited date at the time its day's work starts or ends on this activity's calendar; a milestone is one moment, whichever date it carries. */
        const typed = (iso: string, edge: 'start' | 'finish', moment: 'start' | 'finish' | null) => (wc ? xerDate(edgeStamp(iso, wc, moment ?? edge)) : null)
        const kind = get('task_type').trim() === 'TT_Mile' ? 'start' as const : get('task_type').trim() === 'TT_FinMile' ? 'finish' as const : null
        if (te.progress) {
          const startTime = get('task_type').trim() === 'TT_FinMile' ? finish : c?.start || '08:00'
          // A start the file already had is not the edit's to change.
          if (!minute || !get('act_start_date').trim()) set('act_start_date', typed(te.progress.actualStart, 'start', kind) ?? withDate(get('act_start_date'), te.progress.actualStart, startTime))
          if (te.progress.actualFinish) {
            set('act_end_date', typed(te.progress.actualFinish, 'finish', kind) ?? withDate(get('act_end_date'), te.progress.actualFinish, finish))
            set('status_code', 'TK_Complete'); set('remain_drtn_hr_cnt', '0')
            if (idx.has('phys_complete_pct')) set('phys_complete_pct', '100')
          } else if (get('status_code').trim() === 'TK_NotStart') set('status_code', 'TK_Active')
        }
        if (te.remainingDays !== undefined && !te.progress?.actualFinish) set('remain_drtn_hr_cnt', hrs(te.remainingDays, hpd))
        if (te.originalDays !== undefined) set('target_drtn_hr_cnt', hrs(te.originalDays, hpd))
        if (te.constraint !== undefined) {
          set('cstr_type', te.constraint ? CSTR[te.constraint.type] : '')
          const atStart = !!te.constraint && ['SNET', 'SNLT', 'SO', 'MSO'].includes(te.constraint.type)
          const none = (f: string) => !(parseFloat(get(f).replace(',', '.')) > 0)
          const moment = kind ?? (none('target_drtn_hr_cnt') && none('remain_drtn_hr_cnt') && !get('act_start_date').trim() ? (hasPred.has(get('task_id').trim()) ? 'finish' : 'start') : null)
          set('cstr_date', te.constraint ? typed(te.constraint.date, atStart ? 'start' : 'finish', moment) ?? `${te.constraint.date} ${atStart ? c?.start || '08:00' : finish}` : '')
          const second = normalizeConstraintType(get('cstr_type2'))
          if (te.clearSecond || (second && te.setTypes?.includes(second))) { set('cstr_type2', ''); set('cstr_date2', '') }
        }
      }
      if (!u || get('status_code').trim() === 'TK_Complete') return [te ? cols.join('\t') : line]
      const active = get('status_code').trim() === 'TK_Active'
      set('driving_path_flag', u.driving ? 'Y' : 'N')
      if (u.exact) {
        // To the minute: a value that did not change keeps the file's own text, so an unedited file comes back the same.
        const x = u.exact
        const at = (f: string, v: string) => { if (isoAt(get(f)) !== v) set(f, xerDate(v)) }
        const hours = (f: string, minutes: number) => { const cur = parseFloat(get(f).replace(',', '.')); if (!(Math.abs(cur * 60 - minutes) < 1)) set(f, num(hoursText(minutes))) }
        const from = active ? x.resume ?? x.es : x.es
        for (const f of ['early_start_date', 'restart_date']) at(f, from)
        for (const f of ['early_end_date', 'reend_date']) at(f, x.ef)
        for (const f of ['late_start_date', 'rem_late_start_date']) at(f, x.ls)
        for (const f of ['late_end_date', 'rem_late_end_date']) at(f, x.lf)
        hours('total_float_hr_cnt', x.totalFloat)
        hours('free_float_hr_cnt', x.freeFloat)
        return [cols.join('\t')]
      }
      // A finish milestone starts and finishes at the end of its day.
      const start = get('task_type').trim() === 'TT_FinMile' ? finish : c?.start || '08:00'
      // P6 keeps where the remaining work of started activities begins here, not their actual start.
      const from = active ? u.remainingStart ?? null : u.earlyStart
      if (!active) set('early_start_date', withDate(get('early_start_date'), u.earlyStart, start))
      set('early_end_date', withDate(get('early_end_date'), u.earlyFinish, finish))
      set('late_start_date', withDate(get('late_start_date'), u.lateStart, start))
      set('late_end_date', withDate(get('late_end_date'), u.lateFinish, finish))
      if (from) set('restart_date', withDate(get('restart_date'), from, start))
      set('reend_date', withDate(get('reend_date'), u.earlyFinish, finish))
      set('rem_late_start_date', withDate(get('rem_late_start_date'), u.lateStart, start))
      set('rem_late_end_date', withDate(get('rem_late_end_date'), u.lateFinish, finish))
      set('total_float_hr_cnt', hrs(u.totalFloat, hpd))
      // Free float never exceeds total float in P6 (a date constraint can limit total float alone).
      set('free_float_hr_cnt', hrs(Math.min(u.freeFloat, Math.max(0, u.totalFloat)), hpd))
      return [cols.join('\t')]
    }
    // The progress option RunF9 scheduled with, when it was changed from the file's own.
    if (table === 'SCHEDOPTIONS' && opts.progressMode && (!projOfTasks.size || !get('proj_id').trim() || projOfTasks.has(get('proj_id').trim()))) {
      const retained = opts.progressMode === 'retained' ? 'Y' : 'N', override = opts.progressMode === 'override' ? 'Y' : 'N'
      if (get('sched_retained_logic').trim() === retained && get('sched_progress_override').trim() === override) return [line]
      set('sched_retained_logic', retained)
      set('sched_progress_override', override)
      return [cols.join('\t')]
    }
    if (table === 'PROJECT' && opts.forecastFinish && projOfTasks.has(get('proj_id').trim())) {
      const c = cal.get(get('clndr_id').trim()) || cal.get(defaultCal || '')
      // The time of the last calculated finish, when the forecast is that day.
      if (lastFinish && dayOfFinish(lastFinish) === opts.forecastFinish) { if (isoAt(get('scd_end_date')) !== lastFinish) set('scd_end_date', xerDate(lastFinish)) }
      else set('scd_end_date', withDate(get('scd_end_date'), opts.forecastFinish, c?.finish || '17:00'))
      return [cols.join('\t')]
    }
    return [line]
  })
  return out.join(eol) + (endsWithNl ? eol : '')
}
