// Primavera P6 XER File Parser
// XER is a tab-separated text format: %T table, %F field names, %R rows, %E end.

import type { Activity, Relationship } from '@/lib/db'
import type { LagCalendar, ProgressMode, ScheduleOptions, WorkCalendar } from '@/lib/planning/types'
import type { EmbeddedBaseline } from '@/lib/analysis/baseline'
import { randomUUID as uuid } from 'crypto'
import {
  ParsedSchedule, ParseOptions, makeActivity, isoDatePrefix, serialToIso, round2,
} from './types'
import { calendarFrom, criticalRuleFrom, ImportNotes, isoAt, isoAtOrDay, lagCalendarFrom, lagCalendarOf, minutesOf, orderWbs, outgoingLinks, outsideLinkNote, outsideLinks, p6Constraint, plural, shiftHoursIfDifferent, SHIFT_HOURS_NOTE, spansOf, type Span } from './p6-common'
import { notANumber, readXer, XerCutOffError, type XerRow } from './xer-reader'
import { xerResourceData } from './resources'
import { ExceptionCollector, type ExceptionEntity, type ExceptionSeverity } from './exceptions'

export { XerCutOffError } from './xer-reader'

type Row = XerRow

export function parseXER(content: string, scheduleId: string, opts: ParseOptions = {}): ParsedSchedule {
  const notes = new ImportNotes()
  const ex = new ExceptionCollector('import', 'p6_xer')
  const { tables, ended, lastTable } = readXer(content)
  if (!ended) {
    if (!lastTable) throw new Error('This file is not a Primavera P6 XER export: it has no tables. In P6 use File › Export › Primavera PM (XER).')
    if (!opts.allowIncomplete) throw new XerCutOffError(lastTable)
    notes.line('dates', `This XER is cut off: the end marker (%E) is missing, and the last table read was ${lastTable}. It was imported all the same. Activities or logic may be missing, so do not rely on its dates until it has been exported from P6 again.`)
    ex.add({ severity: 'loss', entity: 'project', field: '%E', disposition: 'dropped', example: lastTable, message: 'The file has no end marker; whatever came after the last row read is missing' })
  }

  /* ── Project ─────────────────────────────────────────── */
  const projects = tables['PROJECT'] || []
  // A P6 export often carries the update together with its baseline project(s). Import one project:
  // the requested one, else a non-baseline project (no orig_proj_id) with the most activities.
  // Counted once: a file with thousands of projects must not rescan the task table for every comparison.
  const tasksOf = new Map<string, number>()
  let unowned = 0
  for (const t of tables['TASK'] || []) { if (!t['proj_id']) unowned++; else tasksOf.set(t['proj_id'], (tasksOf.get(t['proj_id']) ?? 0) + 1) }
  const taskCount = (pid: string) => (tasksOf.get(pid) ?? 0) + unowned
  const candidates = projects.filter(p => !p['orig_proj_id'])
  const pool = candidates.length ? candidates : projects
  // The chooser sends proj_id, so an ID wins over another project's name that reads the same.
  const want = (opts.projectId || '').trim(), same = (v: string | undefined) => v?.trim().toLowerCase() === want.toLowerCase()
  const project = (want && (projects.find(p => p['proj_id'] === want) ?? projects.find(p => p['proj_short_name'] === want) ?? projects.find(p => same(p['proj_id']) || same(p['proj_short_name']))))
    || [...pool].sort((a, b) => taskCount(b['proj_id']) - taskCount(a['proj_id']))[0] || {}
  const projId = project['proj_id'] || null
  if (projects.length > 1) {
    const others = projects.filter(p => p !== project).map(p => `"${p['proj_short_name'] || p['proj_id']}"${p['orig_proj_id'] ? ' (baseline)' : ''}`)
    notes.line('dates', `XER contains ${projects.length} projects; imported "${project['proj_short_name'] || projId}" only. Not imported: ${others.join(', ')}.`)
    ex.add({ severity: 'warning', entity: 'project', field: 'PROJECT', disposition: 'preserved_in_raw', count: others.length, examples: projects.filter(p => p !== project).map(p => p['proj_short_name'] || p['proj_id']),
      message: `Only "${project['proj_short_name'] || projId}" was imported; the other projects (and their activities) stay in the original file` })
  }
  const projectsInFile = projects.map(p => ({
    id: p['proj_id'], code: p['proj_short_name'] || p['proj_id'], name: projectNameOf(p, tables['PROJWBS']) || p['proj_long_name'] || p['proj_short_name'] || p['proj_id'],
    activityCount: taskCount(p['proj_id']), dataDate: isoDatePrefix(p['last_recalc_date']) || isoDatePrefix(p['next_data_date']) || null,
    baseline: !!p['orig_proj_id'], imported: p === project,
  }))
  /** Every activity row of the file, for the dates of work in the projects not imported. */
  const taskById = new Map((tables['TASK'] || []).map(t => [t['task_id'], t]))
  const inProject = (r: Row) => !projId || !r['proj_id'] || r['proj_id'] === projId
  const embeddedBaseline = projId ? embeddedBaselineOf(projects, project, tables['TASK'] || []) : null
  if (embeddedBaseline) notes.line('info', `The file carries the P6 project baseline "${embeddedBaseline.name}" (${Object.keys(embeddedBaseline.finishes).length} activities); variance, BEI and missed tasks are measured against it unless an upload of this project is designated as Baseline.`)
  let outgoing: Row[] = []
  if (projId) {
    const otherTasks = (tables['TASK'] || []).filter(t => !inProject(t))
    if (otherTasks.length) ex.add({ severity: 'warning', entity: 'activity', field: 'TASK (other projects)', disposition: 'preserved_in_raw', count: otherTasks.length, examples: otherTasks.map(t => t['task_code'] || t['task_id']), message: 'Activities of the projects not imported' })
    tables['TASK'] = (tables['TASK'] || []).filter(inProject)
    tables['PROJWBS'] = (tables['PROJWBS'] || []).filter(inProject)
    const keep = new Set(tables['TASK'].map(t => t['task_id']))
    outgoing = (tables['TASKPRED'] || []).filter(p => keep.has(p['pred_task_id']) && !keep.has(p['task_id']))
    tables['TASKPRED'] = (tables['TASKPRED'] || []).filter(p => keep.has(p['task_id']))
  }
  const projectName = project['proj_short_name'] || project['proj_long_name'] || 'Imported Schedule'
  const projectKey = project['proj_short_name'] || project['proj_id'] || null
  const projectStart = isoDatePrefix(project['plan_start_date'])
  const dataDate = isoDatePrefix(project['last_recalc_date']) || isoDatePrefix(project['next_data_date']) || projectStart
  // Empty when the project was never scheduled in P6: the Must Finish By below is a requirement, not a finish the file calculated.
  const projectFinish = isoDatePrefix(project['scd_end_date'])
  // P6 stores the project's "Must Finish By" date in plan_end_date.
  const mustFinishBy = isoDatePrefix(project['plan_end_date'])

  /* ── Calendars ───────────────────────────────────────── */
  const calendars: WorkCalendar[] = []
  const calById = new Map<string, WorkCalendar>()
  let defaultCalFlag: string | null = null
  for (const c of tables['CALENDAR'] || []) {
    const id = c['clndr_id']
    if (!id) continue
    const cal = parseCalendarRow(c, notes, ex)
    calendars.push(cal)
    calById.set(id, cal)
    if (c['default_flag'] === 'Y' && !defaultCalFlag) defaultCalFlag = id
  }
  let defaultCalendarId: string | null = null
  if (project['clndr_id'] && calById.has(project['clndr_id'])) defaultCalendarId = project['clndr_id']
  else if (defaultCalFlag) defaultCalendarId = defaultCalFlag
  else if (calendars.length) defaultCalendarId = calendars[0].id

  const hoursPerDay = (clndrId: string | undefined | null): number => {
    const cal = (clndrId && calById.get(clndrId)) || (defaultCalendarId ? calById.get(defaultCalendarId) : undefined)
    return cal && cal.hoursPerDay > 0 ? cal.hoursPerDay : 8
  }

  // The day and time the file means; the day alone is kept beside it for display.
  const options: ScheduleOptions = { timeUnit: 'minute' }
  const dataDateAt = isoAt(project['last_recalc_date']) || isoAt(project['next_data_date']) || (isoDatePrefix(project['last_recalc_date']) || isoDatePrefix(project['next_data_date']) ? null : isoAt(project['plan_start_date']))
  if (dataDateAt) options.dataDateAt = dataDateAt
  if (isoAt(project['plan_start_date'])) options.projectStartAt = isoAt(project['plan_start_date'])
  if (isoAt(project['plan_end_date'])) options.mustFinishByAt = isoAt(project['plan_end_date'])

  /* ── Scheduling options (P6 SCHEDOPTIONS) ─────────────── */
  const opt = (tables['SCHEDOPTIONS'] || []).find(o => !projId || !o['proj_id'] || o['proj_id'] === projId)
  const progressMode = progressModeFromSchedOptions(opt)
  if (opt && !progressMode) {
    notes.line('dates', 'The file schedules out-of-sequence progress with P6 "Actual Dates", which RunF9 does not model; RunF9 uses Retained Logic. Choose Progress Override for this upload if that matches your P6 settings better.')
    ex.add({ severity: 'warning', entity: 'project', field: 'SCHEDOPTIONS.sched_retained_logic', disposition: 'converted', example: project['proj_short_name'] || projId, message: 'Out-of-sequence progress "Actual Dates" is not modeled; Retained Logic is used' })
  }
  const lagText = opt?.['sched_calendar_on_relationship_lag']
  const lagCalendar: LagCalendar = lagCalendarFrom(lagText) ?? 'predecessor'
  if (lagText && !lagCalendarFrom(lagText)) ex.add({ severity: 'warning', entity: 'relationship', field: 'SCHEDOPTIONS.sched_calendar_on_relationship_lag', disposition: 'converted', example: lagText, message: 'Unknown lag calendar option; lags are counted on the predecessor calendar (P6 default)' })
  if (lagCalendar !== 'predecessor') options.lagCalendar = lagCalendar
  const criticalRule = criticalRuleFrom(project['critical_path_type'], parseFloat(project['critical_drtn_hr_cnt'] || ''))
  if (criticalRule) options.criticalRule = criticalRule
  const ignoresOtherProjects = /none|ignore/i.test(opt?.['sched_outer_depend_type'] ?? '')

  /* ── WBS ─────────────────────────────────────────────── */
  const wbsRows = new Map<string, Row>()
  for (const w of tables['PROJWBS'] || []) if (w['wbs_id']) wbsRows.set(w['wbs_id'], w)
  const wbsCache = new Map<string, string>()
  const wbsPath = (wbsId: string): string => {
    if (!wbsId) return ''
    const cached = wbsCache.get(wbsId)
    if (cached !== undefined) return cached
    const parts: string[] = []
    const seen = new Set<string>()
    let cur = wbsRows.get(wbsId)
    while (cur && !seen.has(cur['wbs_id'])) {
      seen.add(cur['wbs_id'])
      if (cur['proj_node_flag'] === 'Y') break // project root node, not part of the path
      parts.unshift(cur['wbs_short_name'] || cur['wbs_name'] || cur['wbs_id'])
      cur = wbsRows.get(cur['parent_wbs_id'])
    }
    const leaf = wbsRows.get(wbsId)
    let path = parts.join('.')
    if (!wbsRows.has(wbsId)) path = wbsId
    else if (leaf && leaf['wbs_name'] && leaf['wbs_name'] !== leaf['wbs_short_name'] && leaf['proj_node_flag'] !== 'Y') path = `${path} ${leaf['wbs_name']}`
    wbsCache.set(wbsId, path)
    return path
  }

  /** Nodes as P6 shows them; the project's own node is the project, so it is left out (as in the path). */
  const wbsNodes = orderWbs([...wbsRows.values()].filter(w => w['proj_node_flag'] !== 'Y').map(w => ({
    id: w['wbs_id'], parentId: wbsRows.get(w['parent_wbs_id'])?.['proj_node_flag'] === 'Y' ? null : w['parent_wbs_id'] || null,
    code: w['wbs_short_name'] || w['wbs_id'], name: w['wbs_name'] || w['wbs_short_name'] || w['wbs_id'], seq: w['seq_num'] ? Number(w['seq_num']) : null,
  })))
  const isWbsNode = new Set(wbsNodes.map(n => n.id))

  /* ── Activities ──────────────────────────────────────── */
  // task_id is P6's primary key; a repeated one means a hand-edited or merged file. Keep the first row.
  const seenTaskIds = new Set<string>()
  const duplicates: string[] = []
  const tasks = (tables['TASK'] || []).filter(t => {
    const id = t['task_id']
    if (!id) return true
    if (seenTaskIds.has(id)) { duplicates.push(`${id}${t['task_code'] ? ` (${t['task_code']})` : ''}`); return false }
    seenTaskIds.add(id)
    return true
  })
  if (duplicates.length) {
    notes.line('content', `TASK table repeats task_id ${duplicates.slice(0, 10).join(', ')}${duplicates.length > 10 ? ` and ${duplicates.length - 10} more` : ''}; only the first row of each was imported.`)
    ex.add({ severity: 'loss', entity: 'activity', field: 'TASK.task_id', disposition: 'dropped', count: duplicates.length, examples: duplicates, message: 'Repeated task_id rows; only the first row of each was imported' })
  }
  const byTaskId = new Map<string, Activity>()
  const fileTimes: NonNullable<ParsedSchedule['fileTimes']> = {}
  const activities: Activity[] = tasks.map(t => {
    const clndrId = t['clndr_id'] || defaultCalendarId
    const code = t['task_code'] || t['task_id']
    if (t['clndr_id'] && !calById.has(t['clndr_id'])) {
      notes.add('dates', 'calendar', `${t['task_code']}: ${t['clndr_id']}`, (n, eg) => `${plural(n, 'activity uses a calendar', 'activities use a calendar')} that is not in the CALENDAR table; the project default calendar is used (${eg}).`)
      ex.add({ severity: 'warning', entity: 'calendar', field: 'TASK.clndr_id', disposition: 'defaulted', example: code, message: 'Activity calendar not in the CALENDAR table; the project default calendar is used' })
    }
    const hpd = hoursPerDay(clndrId)
    /** Hours of a field, as written; null when it is empty or no number. */
    const hours = (field: string): number | null => {
      const v = t[field]
      if (v === undefined || v === '') return null
      if (notANumber(v)) {
        notes.add('dates', `number:${field}`, code, (n, eg) => `${plural(n, 'activity has', 'activities have')} a value in ${field} that is not a number (${eg}).`)
        ex.add({ severity: 'warning', entity: 'activity', field: `TASK.${field}`, disposition: 'defaulted', example: `${code} (${v.slice(0, 20)})`, message: 'Not a number; what could be read of it was used' })
      }
      const h = parseFloat(v)
      return Number.isFinite(h) ? h : null
    }
    const days = (h: number | null) => (h === null ? null : round2(h / hpd))

    let status: Activity['status'] = 'not_started'
    if (t['status_code'] === 'TK_Complete') status = 'complete'
    else if (t['status_code'] === 'TK_Active') status = 'in_progress'

    // P6 keeps physical % only for the Physical type; for Duration (its default) and Units the percent is
    // derived, and phys_complete_pct stays 0 unless someone typed it.
    const numOf = (k: string) => { const n = parseFloat(t[k] ?? ''); return Number.isFinite(n) ? n : null }
    let pct: number
    /** The percent the type asks for cannot be worked out, so the physical % is read instead */
    let physicalInstead = false
    if (t['complete_pct_type'] === 'CP_Drtn') {
      const od = numOf('target_drtn_hr_cnt') ?? 0, rd = numOf('remain_drtn_hr_cnt') ?? od
      // Remaining longer than original (common once work has started) is 0% by duration, not a wrong percent in the file.
      pct = od > 0 ? Math.max(0, Math.round((100 * (od - rd)) / od * 100) / 100) : numOf('phys_complete_pct') ?? 0
      physicalInstead = od <= 0
    } else if (t['complete_pct_type'] === 'CP_Units') {
      const act = (numOf('act_work_qty') ?? 0) + (numOf('act_equip_qty') ?? 0), rem = (numOf('remain_work_qty') ?? 0) + (numOf('remain_equip_qty') ?? 0)
      pct = act + rem > 0 ? Math.round((100 * act) / (act + rem) * 100) / 100 : numOf('phys_complete_pct') ?? 0
      physicalInstead = act + rem <= 0
    } else pct = parseFloat(t['phys_complete_pct'] || t['complete_pct'] || '0') || 0
    if (pct < 0 || pct > 100) {
      const set = pct < 0 ? 0 : 100
      notes.add('content', `pct${set}`, code, (n, eg) => `${plural(n, 'activity has', 'activities have')} a percent complete outside 0–100 in the file; set to ${set} (${eg}).`)
      ex.add({ severity: 'warning', entity: 'activity', field: 'TASK.phys_complete_pct', disposition: 'converted', example: code, message: 'Percent complete outside 0–100 was clamped' })
      pct = pct < 0 ? 0 : 100
    }
    if (status === 'complete' && pct === 0) pct = 100
    const pctType = t['complete_pct_type']
    if (pctType && !['CP_Phys', 'CP_Drtn', 'CP_Units'].includes(pctType)) ex.add({ severity: 'warning', entity: 'activity', field: 'TASK.complete_pct_type', disposition: 'converted', example: `${code} (${pctType})`, message: 'Unknown percent complete type; the physical % complete is read' })
    else if (physicalInstead && status === 'in_progress' && !/^TT_(Mile|FinMile|LOE|WBS)$/.test(t['task_type'] ?? '')) ex.add({ severity: 'info', entity: 'activity', field: 'TASK.complete_pct_type', disposition: 'defaulted', example: code, message: `Percent complete could not be worked out from ${pctType === 'CP_Units' ? 'units (the activity has none)' : 'durations (the original duration is 0)'}; the physical % complete is read` })
    if (t['task_type'] === 'TT_Rsrc') ex.add({ severity: 'warning', entity: 'activity', field: 'TASK.task_type', disposition: 'converted', example: code, message: 'Resource dependent activities are scheduled as task dependent (on the activity calendar, not resource calendars)' })

    let activityType: Activity['activityType'] = 'task'
    let milestoneKind: Activity['milestoneKind'] = null
    if (t['task_type'] === 'TT_Mile' || t['task_type'] === 'TT_FinMile') {
      activityType = 'milestone'
      // P6 start milestones (TT_Mile) occur at the start of their day, finish milestones at the end
      milestoneKind = t['task_type'] === 'TT_Mile' ? 'start' : 'finish'
    }
    else if (t['task_type'] === 'TT_LOE') activityType = 'loe'
    else if (t['task_type'] === 'TT_WBS') activityType = 'summary'

    const tf = days(hours('total_float_hr_cnt'))
    const ff = days(hours('free_float_hr_cnt'))

    const first = p6Constraint(t['cstr_type'], t['cstr_date'], code, { type: 'TASK.cstr_type', date: 'TASK.cstr_date' }, notes, ex)
    const second = p6Constraint(t['cstr_type2'], t['cstr_date2'], code, { type: 'TASK.cstr_type2', date: 'TASK.cstr_date2' }, notes, ex)

    const original = hours('target_drtn_hr_cnt'), remaining = hours('remain_drtn_hr_cnt')
    const suspendDate = isoAtOrDay(t['suspend_date']), resumeDate = isoAtOrDay(t['resume_date'])
    if (suspendDate && !resumeDate && status === 'in_progress') notes.add('dates', 'suspended', code, (n, eg) => `${plural(n, 'activity is', 'activities are')} suspended with no resume date; ${n === 1 ? 'its' : 'their'} remaining work is scheduled from the data date (${eg}).`)

    const a = makeActivity(scheduleId, {
      activityId: t['task_code'] || t['task_id'] || '',
      name: t['task_name'] || 'Unnamed Activity',
      wbs: wbsPath(t['wbs_id'] || ''),
      duration: days(original) ?? 0,
      remainingDuration: days(remaining) ?? 0,
      durationMinutes: minutesOf(original === null ? null : Math.max(0, original)),
      remainingMinutes: minutesOf(remaining === null ? null : Math.max(0, remaining)),
      percentComplete: pct,
      earlyStart: isoDatePrefix(t['early_start_date']) || isoDatePrefix(t['restart_date']),
      earlyFinish: isoDatePrefix(t['early_end_date']) || isoDatePrefix(t['reend_date']),
      lateStart: isoDatePrefix(t['late_start_date']),
      lateFinish: isoDatePrefix(t['late_end_date']),
      actualStart: isoDatePrefix(t['act_start_date']),
      actualFinish: isoDatePrefix(t['act_end_date']),
      actualStartAt: isoAt(t['act_start_date']),
      actualFinishAt: isoAt(t['act_end_date']),
      baselineStart: isoDatePrefix(t['target_start_date']),
      baselineFinish: isoDatePrefix(t['target_end_date']),
      totalFloat: tf ?? 0,
      freeFloat: ff ?? 0,
      // Level of effort and WBS summary activities are never critical (P6 excludes them from the critical path).
      isCritical: activityType !== 'loe' && activityType !== 'summary' && (t['driving_path_flag'] === 'Y' || (tf !== null && tf <= 0 && status !== 'complete')),
      status,
      activityType,
      milestoneKind,
      calendarId: clndrId || null,
      constraintType: first?.type ?? null, constraintDate: first?.date ?? null, constraintAt: first?.at ?? null,
      constraint2Type: second?.type ?? null, constraint2Date: second?.date ?? null, constraint2At: second?.at ?? null,
      suspendDate, resumeDate,
      externalEarlyStart: ignoresOtherProjects ? null : isoAtOrDay(t['external_early_start_date']),
      externalLateFinish: ignoresOtherProjects ? null : isoAtOrDay(t['external_late_end_date']),
      wbsId: isWbsNode.has(t['wbs_id']) ? t['wbs_id'] : null,
      sourceId: t['task_id'] || null,
    })
    fileTimes[a.id] = {
      earlyStart: isoAt(t['early_start_date']) || isoAt(t['restart_date']), earlyFinish: isoAt(t['early_end_date']) || isoAt(t['reend_date']),
      lateStart: isoAt(t['late_start_date']), lateFinish: isoAt(t['late_end_date']), totalFloat: tf,
    }
    if (t['task_id']) byTaskId.set(t['task_id'], a)
    return a
  })

  /* ── Relationships ───────────────────────────────────── */
  const relationships: Relationship[] = []
  const calOf = (id: string | null | undefined) => calById.get(id ?? '') ?? calById.get(defaultCalendarId ?? '')
  const linkTypeOf = (p: Row): Relationship['type'] => { const t = (p['pred_type'] || 'PR_FS').replace('PR_', ''); return t === 'SS' || t === 'FF' || t === 'SF' ? t : 'FS' }
  outgoingLinks({ ignored: ignoresOtherProjects, notes, ex, field: 'TASKPRED (to other projects)', disposition: 'preserved_in_raw' })(
    outgoing.flatMap(p => { const from = byTaskId.get(p['pred_task_id']); return from ? [{ from, to: taskById.get(p['task_id'])?.['task_code'] ?? p['task_id'] }] : [] }))
  const holdFromOutside = outsideLinks({ ignored: ignoresOtherProjects, lagCalendar, notes, fileTimes, calendarOf: calOf })
  for (const p of tables['TASKPRED'] || []) {
    const pred = byTaskId.get(p['pred_task_id'])
    const succ = byTaskId.get(p['task_id'])
    if (!pred || !succ) {
      const other = taskById.get(p['pred_task_id']), from = other?.['task_code'] ?? p['pred_task_id']
      if (succ) holdFromOutside({
        id: `${from} → ${succ.activityId}`, type: linkTypeOf(p), lagHours: parseFloat(p['lag_hr_cnt'] || '0'), successor: succ,
        other: other ? {
          calendarId: other['clndr_id'] || null, start: isoAt(other['act_start_date']) || isoAt(other['restart_date']) || isoAt(other['early_start_date']),
          finish: isoAt(other['act_end_date']) || isoAt(other['reend_date']) || isoAt(other['early_end_date']),
        } : null,
      })
      ex.add({ severity: 'loss', entity: 'relationship', field: 'TASKPRED', disposition: 'dropped', example: `${from} -> ${succ?.activityId ?? p['task_id']}`, message: outsideLinkNote(ignoresOtherProjects) })
      continue
    }
    const type = linkTypeOf(p)
    if (p['pred_type'] && !['PR_FS', 'PR_SS', 'PR_FF', 'PR_SF'].includes(p['pred_type'])) ex.add({ severity: 'warning', entity: 'relationship', field: 'TASKPRED.pred_type', disposition: 'converted', example: `${pred.activityId} -> ${succ.activityId} (${p['pred_type']})`, message: 'Unknown relationship type read as finish-to-start' })
    // Lags are hours of the calendar the file's scheduling options name (the predecessor's unless it says otherwise).
    const lagHours = parseFloat(p['lag_hr_cnt'] || '0') || 0
    if (notANumber(p['lag_hr_cnt'])) ex.add({ severity: 'warning', entity: 'relationship', field: 'TASKPRED.lag_hr_cnt', disposition: 'defaulted', example: `${pred.activityId} -> ${succ.activityId}`, message: 'Not a number; what could be read of it was used' })
    const lagCal = lagCalendarOf(lagCalendar, calOf(pred.calendarId), calOf(succ.calendarId), calOf(defaultCalendarId))
    const lag = round2(lagHours / (lagCal?.hoursPerDay || 8))
    relationships.push({ id: uuid(), scheduleId, predecessorId: pred.id, successorId: succ.id, type, lag, lagMinutes: minutesOf(lagHours) })
  }

  // Tables RunF9 does not model. They stay in the stored original file and the .xer export of this
  // upload passes them through unchanged (see exportXerFromOriginal); other exports leave them out.
  const notModeled = Object.keys(tables).filter(t => !MODELED_TABLES.has(t) && tables[t].length > 0)
  for (const t of notModeled) {
    const [entity, severity] = TABLE_ENTITY[t] ?? ['other', 'info']
    ex.add({ severity, entity, field: t, disposition: 'preserved_in_raw', count: tables[t].length, examples: tables[t].map(rowKey),
      message: `${TABLE_LABELS[t] ? `${TABLE_LABELS[t][0].toUpperCase()}${TABLE_LABELS[t].slice(1)}` : `Table ${t}`}: ${EV_ONLY_TABLES.has(t) ? 'read only for earned value (from the stored file), not otherwise imported' : 'not used by RunF9'}; kept in the original file and in this upload's P6 (.xer) export, not in the MS Project, Excel or CSV exports` })
  }
  // Fields of the tables RunF9 reads that carry data it does not map.
  for (const [table, read] of Object.entries(READ_FIELDS)) {
    const rows = tables[table] || []
    if (!rows.length) continue
    const fields = new Set<string>()
    for (const r of rows) for (const f of Object.keys(r)) if (!read.has(f) && r[f] !== '') fields.add(f)
    for (const f of fields) {
      const withValue = rows.filter(r => r[f] !== '')
      const [entity, severity] = FIELD_ENTITY[`${table}.${f}`] ?? [TABLE_ENTITY[table]?.[0] ?? 'other', 'info' as ExceptionSeverity]
      ex.add({ severity, entity, field: `${table}.${f}`, disposition: 'preserved_in_raw', count: withValue.length, examples: withValue.map(r => r['task_code'] || rowKey(r)),
        message: FIELD_NOTES[`${table}.${f}`] ?? 'Field not mapped by RunF9; kept in the original file and in this upload\'s P6 (.xer) export' })
    }
  }
  const unused = notModeled.filter(t => !EV_ONLY_TABLES.has(t))
  if (unused.length) {
    notes.line('info', `Not used in RunF9's analysis: ${unused.map(t => `${t} (${tables[t].length} ${tables[t].length === 1 ? 'row' : 'rows'}${TABLE_LABELS[t] ? `, ${TABLE_LABELS[t]}` : ''})`).join('; ')}. They are kept in the original file and in this upload's P6 (.xer) export, but not in the MS Project, Excel or CSV exports.`)
  }

  return {
    projectName, dataDate, projectStart, projectFinish, mustFinishBy, projectKey, progressMode,
    runf9Export: isRunF9Xer(content),
    activities, relationships, calendars, defaultCalendarId, options, wbsNodes, wbsProject: { code: projectName, name: projectNameOf(project, tables['PROJWBS']) || project['proj_long_name'] || projectName }, projectsInFile, fileTimes,
    ...(ended ? {} : { incomplete: true }),
    warnings: notes.lines(),
    exceptions: ex.report(),
    sourceType: 'p6_xer', embeddedBaseline,
    resourceCounts: tables['TASKRSRC'] ? resourceCountsFrom(tables['TASKRSRC'], tasks) : undefined,
    resources: xerResourceData(tables, byTaskId, dataDate),
  }
}

/** A project's name: P6 keeps it on the project's own WBS node. */
function projectNameOf(project: Row, wbs: Row[] | undefined): string | null {
  return (wbs ?? []).find(w => w['proj_id'] === project['proj_id'] && w['proj_node_flag'] === 'Y')?.['wbs_name'] || null
}

/**
 * The P6 project baseline exported in the same XER as the imported project: the project its
 * sum_base_proj_id names, else a project whose orig_proj_id points at the imported one. Its TASK
 * dates by task_code are the per-activity baseline: P6 "BL Project Start/Finish" = the actual date
 * once the activity started/finished in the baseline, else its planned (target) date.
 */
export function embeddedBaselineOf(projects: Row[], project: Row, tasks: Row[]): EmbeddedBaseline | null {
  const pid = project['proj_id']
  if (!pid) return null
  const base = (project['sum_base_proj_id'] && project['sum_base_proj_id'] !== pid && projects.find(p => p['proj_id'] === project['sum_base_proj_id']))
    || projects.find(p => p['proj_id'] && p['proj_id'] !== pid && p['orig_proj_id'] === pid)
  if (!base) return null
  const starts: Record<string, string> = {}
  const finishes: Record<string, string> = {}
  for (const t of tasks) {
    if (t['proj_id'] !== base['proj_id'] || !t['task_code'] || t['task_type'] === 'TT_LOE' || t['task_type'] === 'TT_WBS') continue
    const st = isoDatePrefix(t['act_start_date']) || isoDatePrefix(t['target_start_date']) || isoDatePrefix(t['early_start_date'])
    const fi = isoDatePrefix(t['act_end_date']) || isoDatePrefix(t['target_end_date']) || isoDatePrefix(t['early_end_date'])
    if (st) starts[t['task_code']] = st
    if (fi) finishes[t['task_code']] = fi
  }
  if (!Object.keys(finishes).length) return null
  return {
    projectId: base['proj_id'], name: base['proj_short_name'] || base['proj_long_name'] || base['proj_id'],
    dataDate: isoDatePrefix(base['last_recalc_date']) || isoDatePrefix(base['next_data_date']) || null, starts, finishes,
  }
}

/**
 * P6 "When scheduling progressed activities use": Retained Logic (sched_retained_logic = Y), Progress
 * Override (sched_progress_override = Y) or Actual Dates (both N, returned as null: not modeled).
 */
export function progressModeFromSchedOptions(opt: Row | undefined | null): ProgressMode | null {
  if (!opt) return null
  const yes = (v: string | undefined) => (v || '').trim().toUpperCase() === 'Y'
  if (yes(opt['sched_progress_override'])) return 'override'
  if (yes(opt['sched_retained_logic'])) return 'retained'
  return null
}

/**
 * True when the XER was written by RunF9's own exporter (its ERMHDR names RunF9, or Planora for files
 * exported before the rename, as the exporting application), so a re-import is recognized as RunF9's
 * output rather than the project's record.
 */
export function isRunF9Xer(content: string): boolean {
  const first = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/, 1)[0] || ''
  const cols = first.split('\t')
  return cols[0].trim() === 'ERMHDR' && ['RunF9', 'Planora'].includes(cols[5]?.trim() ?? '')
}

/** Tables earned value reads from the stored original file (./costs.ts); the schedule import does not carry them. */
const EV_ONLY_TABLES = new Set(['PROJCOST', 'CURRTYPE'])
const MODELED_TABLES = new Set(['CALENDAR', 'PROJECT', 'PROJWBS', 'TASK', 'TASKPRED', 'SCHEDOPTIONS', 'RSRC', 'RSRCRATE', 'TASKRSRC', 'UMEASURE'])

/** Fields the importer reads from the tables it models; anything else with a value is reported. */
const READ_FIELDS: Record<string, Set<string>> = {
  PROJECT: new Set(['proj_id', 'proj_short_name', 'proj_long_name', 'plan_start_date', 'plan_end_date', 'scd_end_date', 'last_recalc_date', 'next_data_date', 'clndr_id', 'orig_proj_id', 'sum_base_proj_id', 'critical_drtn_hr_cnt', 'critical_path_type', 'ev_compute_type' /* earned value (./costs.ts) */]),
  CALENDAR: new Set(['clndr_id', 'clndr_name', 'clndr_data', 'default_flag', 'day_hr_cnt', 'proj_id']),
  PROJWBS: new Set(['wbs_id', 'proj_id', 'wbs_short_name', 'wbs_name', 'parent_wbs_id', 'proj_node_flag', 'seq_num']),
  TASK: new Set(['task_id', 'proj_id', 'wbs_id', 'clndr_id', 'task_code', 'task_name', 'status_code', 'phys_complete_pct', 'complete_pct', 'complete_pct_type', 'task_type',
    'total_float_hr_cnt', 'free_float_hr_cnt', 'cstr_type', 'cstr_date', 'cstr_type2', 'cstr_date2', 'suspend_date', 'resume_date', 'external_early_start_date', 'external_late_end_date', 'target_drtn_hr_cnt', 'remain_drtn_hr_cnt', 'early_start_date', 'early_end_date',
    'restart_date', 'reend_date', 'late_start_date', 'late_end_date', 'act_start_date', 'act_end_date', 'target_start_date', 'target_end_date', 'driving_path_flag',
    // units % complete
    'act_work_qty', 'remain_work_qty', 'act_equip_qty', 'remain_equip_qty']),
  TASKPRED: new Set(['task_pred_id', 'task_id', 'pred_task_id', 'proj_id', 'pred_proj_id', 'pred_type', 'lag_hr_cnt']),
  SCHEDOPTIONS: new Set(['schedoptions_id', 'proj_id', 'sched_retained_logic', 'sched_progress_override', 'sched_calendar_on_relationship_lag', 'sched_outer_depend_type']),
}
/** Entity and severity of the tables RunF9 does not model. */
const TABLE_ENTITY: Record<string, [ExceptionEntity, ExceptionSeverity]> = {
  ACTVTYPE: ['code', 'warning'], ACTVCODE: ['code', 'warning'], TASKACTV: ['code', 'warning'], PCATTYPE: ['code', 'info'], PCATVAL: ['code', 'info'], PROJPCAT: ['code', 'info'],
  RCATTYPE: ['code', 'info'], RCATVAL: ['code', 'info'], RSRCRCAT: ['code', 'info'],
  UDFTYPE: ['udf', 'warning'], UDFVALUE: ['udf', 'warning'],
  RSRC: ['resource', 'warning'], RSRCRATE: ['resource', 'info'], ROLES: ['resource', 'info'], ROLERATE: ['resource', 'info'], RSRCROLE: ['resource', 'info'], RSRCCURVDATA: ['resource', 'info'],
  TASKRSRC: ['assignment', 'warning'],
  ACCOUNT: ['other', 'info'], PROJCOST: ['other', 'info'], COSTTYPE: ['other', 'info'], FINDATES: ['other', 'info'], TRSRCFIN: ['other', 'info'], TASKFIN: ['other', 'info'],
  CURRTYPE: ['other', 'info'], TASKMEMO: ['activity', 'info'], MEMOTYPE: ['activity', 'info'], TASKPROC: ['activity', 'info'], OBS: ['other', 'info'],
  PROJWBS: ['activity', 'info'], TASK: ['activity', 'info'], TASKPRED: ['relationship', 'info'], CALENDAR: ['calendar', 'info'], PROJECT: ['project', 'info'], SCHEDOPTIONS: ['project', 'info'],
}
const FIELD_ENTITY: Record<string, [ExceptionEntity, ExceptionSeverity]> = {
  'TASK.duration_type': ['activity', 'info'], 'TASK.float_path': ['activity', 'info'],
  'TASK.expect_end_date': ['activity', 'warning'],
  'TASK.rsrc_id': ['resource', 'info'], 'CALENDAR.base_clndr_id': ['calendar', 'info'],
}
const FIELD_NOTES: Record<string, string> = {
  'TASK.expect_end_date': 'Expected finish is not modeled; the remaining duration is used',
  'CALENDAR.base_clndr_id': 'Base calendar link not kept; the calendar\'s own work week and exceptions are used',
}
/** Fields that identify a row to a scheduler, most telling first. */
const ROW_KEYS = ['task_code', 'wbs_short_name', 'proj_short_name', 'rsrc_short_name', 'role_short_name', 'short_name', 'clndr_name', 'actv_code_type', 'udf_type_label', 'acct_short_name', 'memo_type', 'fk_id', 'task_id']
/** A short identifier for a row of any table: a known name / code field, else its first *_id. */
function rowKey(r: Row): string {
  const k = ROW_KEYS.find(f => r[f]) || Object.keys(r).find(f => /_id$/.test(f) && r[f]) || Object.keys(r)[0]
  return k ? r[k] : ''
}
const TABLE_LABELS: Record<string, string> = {
  ACTVTYPE: 'activity code types', ACTVCODE: 'activity code values', TASKACTV: 'activity code assignments',
  UDFTYPE: 'user-defined fields', UDFVALUE: 'user-defined field values', RSRC: 'resources', TASKRSRC: 'resource assignments',
  ACCOUNT: 'cost accounts', PROJCOST: 'expenses', TASKMEMO: 'notebooks', MEMOTYPE: 'notebook topics', ROLES: 'roles',
  RSRCRATE: 'resource rates', OBS: 'OBS', CURRTYPE: 'currencies', SCHEDOPTIONS: 'scheduling options', TASKPROC: 'steps',
}

function resourceCountsFrom(rows: Row[], tasks: Row[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const t of tasks) if (t['task_id']) counts[t['task_id']] = 0
  for (const r of rows) if (r['task_id'] && r['task_id'] in counts) counts[r['task_id']]++
  return counts
}

/** Resource assignments per P6 task_id from an XER's TASKRSRC table; null when the file has no TASKRSRC table. */
export function xerResourceCounts(content: string): Record<string, number> | null {
  const { tables } = readXer(content)
  return tables['TASKRSRC'] ? resourceCountsFrom(tables['TASKRSRC'], tables['TASK'] || []) : null
}

/* ─── table reader ────────────────────────────────────── */

/** All tables of an XER as rows keyed by field name. */
export function readXerTables(content: string): Record<string, Row[]> {
  return readXer(content).tables
}

/** A P6 calendar row as the calendar the import schedules on. */
export const xerWorkCalendar = (c: Row): WorkCalendar => parseCalendarRow(c, null, null)

/** A P6 calendar row's hours per day and the time of day work starts and ends (from clndr_data). */
export function xerCalendarTimes(c: Row): { hoursPerDay: number; start: string; finish: string } {
  const cal = parseCalendarRow(c, null, null)
  const dow = findChild(c['clndr_data'] ? parseClndrData(c['clndr_data']) : null, 'DaysOfWeek')
  let start: number | null = null, finish: number | null = null
  for (const d of dow?.children || []) {
    for (const iv of d.children) {
      const a = attrMap(iv.attrs)
      const s = toMinutes(a['s']), f = toMinutes(a['f'])
      if (s !== null && (start === null || s < start)) start = s
      if (f !== null && (finish === null || (f === 0 ? 24 * 60 : f) > finish)) finish = f === 0 ? 24 * 60 : f
    }
    if (start !== null) break
  }
  const hm = (m: number) => `${String(Math.floor(Math.min(m, 23 * 60 + 59) / 60)).padStart(2, '0')}:${String(Math.min(m, 23 * 60 + 59) % 60).padStart(2, '0')}`
  return { hoursPerDay: cal.hoursPerDay, start: start !== null ? hm(start) : '08:00', finish: finish !== null ? hm(finish) : '17:00' }
}

/* ─── P6 calendar (clndr_data) ────────────────────────── */

interface CNode { name: string; attrs: string; children: CNode[] }

/** Parse P6's nested "(0||Name(attrs)(children))" format into a tree. */
export function parseClndrData(data: string): CNode | null {
  const s = data.replace(/[\x00-\x1f\x7f]/g, ' ')
  let i = s.indexOf('(')
  if (i < 0) return null
  const skipWs = () => { while (i < s.length && /\s/.test(s[i])) i++ }
  const node = (): CNode => {
    i++ // '('
    let header = ''
    while (i < s.length && s[i] !== '(' && s[i] !== ')') header += s[i++]
    const name = (header.includes('||') ? header.split('||')[1] : header).trim()
    let attrs = ''
    if (s[i] === '(') {
      i++
      while (i < s.length && s[i] !== ')') attrs += s[i++]
      i++
    }
    const children: CNode[] = []
    skipWs()
    if (s[i] === '(') {
      i++
      for (;;) {
        skipWs()
        if (i >= s.length) break
        if (s[i] === ')') { i++; break }
        if (s[i] === '(') children.push(node())
        else i++
      }
    }
    skipWs()
    if (s[i] === ')') i++
    return { name, attrs: attrs.trim(), children }
  }
  return node()
}

function attrMap(attrs: string): Record<string, string> {
  const parts = attrs.split('|')
  const m: Record<string, string> = {}
  for (let k = 0; k + 1 < parts.length; k += 2) m[parts[k].trim()] = parts[k + 1].trim()
  return m
}

function toMinutes(t: string | undefined): number | null {
  if (!t) return null
  const m = t.match(/^(\d{1,2}):(\d{2})/)
  return m ? +m[1] * 60 + +m[2] : null
}

/** The working periods of a day node ("f|00:00" = midnight). */
function daySpans(intervals: CNode[]): Span[] {
  return intervals.flatMap(iv => {
    const a = attrMap(iv.attrs), s = toMinutes(a['s']), f = toMinutes(a['f'])
    return s === null || f === null ? [] : spansOf(s, f)
  })
}

function findChild(n: CNode | null | undefined, name: string): CNode | undefined {
  if (!n) return undefined
  if (n.name.toLowerCase() === name.toLowerCase()) return n
  for (const c of n.children) {
    const f = findChild(c, name)
    if (f) return f
  }
  return undefined
}

function parseCalendarRow(c: Row, notes: ImportNotes | null, ex: ExceptionCollector | null): WorkCalendar {
  const name = c['clndr_name'] || `Calendar ${c['clndr_id']}`
  const tree = c['clndr_data'] ? parseClndrData(c['clndr_data']) : null
  const dow = findChild(tree, 'DaysOfWeek')
  let week: (Span[] | undefined)[] | null = null
  if (dow) {
    week = []
    for (const d of dow.children) {
      const n = parseInt(d.name, 10)
      if (n >= 1 && n <= 7) week[n - 1] = daySpans(d.children)
    }
  } else {
    notes?.line('dates', `Calendar "${name}" has no work week in the file; Monday to Friday is assumed.`)
    ex?.add({ severity: 'warning', entity: 'calendar', field: 'CALENDAR.clndr_data', disposition: 'defaulted', example: name, message: 'Calendar without a work week; Monday–Friday assumed' })
  }
  const dated = new Map<string, Span[]>()
  for (const e of findChild(tree, 'Exceptions')?.children || []) {
    const serial = parseInt(attrMap(e.attrs)['d'] || '', 10)
    const iso = isNaN(serial) ? null : serialToIso(serial)
    if (iso) dated.set(iso, daySpans(e.children))
  }
  const cal = calendarFrom({ id: c['clndr_id'], name, hoursPerDay: parseFloat(c['day_hr_cnt'] || ''), week, dated })
  const shift = shiftHoursIfDifferent(cal)
  if (shift) ex?.add({ severity: 'info', entity: 'calendar', field: 'CALENDAR.day_hr_cnt', disposition: 'converted', example: `${name}: works ${shift} h, set to ${cal.hoursPerDay} h/day`, message: SHIFT_HOURS_NOTE })
  return cal
}
