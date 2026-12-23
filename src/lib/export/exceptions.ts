// Export exception reports: what RunF9 could not write (or had to change) in a given export format,
// so nothing is dropped silently. Each export carries its report where provenance already goes: the
// XLSX Provenance sheet, an X-RunF9-Export-Exceptions response header (also sent as X-Planora-…) on every download, and the
// JSON report itself on request (?format=...&exceptions=json).
//
// The report lists (1) what the source file carried that RunF9 never imported (from the upload's
// import exception report), (2) activities the export model leaves out (WBS summaries, level of
// effort), and (3) what the target format cannot hold or holds differently.

import type { GeneratedSchedule, PlanActivity, ProgressMode, WorkCalendar } from '@/lib/planning/types'
import { ExceptionCollector, type ExceptionReport } from '@/lib/parsers/exceptions'
import { p6ActivityName, xerText, xerWorkPeriods, P6_NAME_MAX } from './xer'
import { isMinutePrecise, lagCalendarText } from '@/lib/planning/cpm-input'
import { lagCalendarFor, lagOptionOf } from './exact'
import { hasResourceData } from '@/lib/planning/resource-types'

/**
 * Import exception fields that name the resources / assignments themselves. Older uploads (imported
 * before resource analysis read them) still carry these records; the XER and MS Project XML exports
 * write the resources and assignments, so for those formats the records are not losses. Records of
 * the parts resource analysis does not use (rate tables, resource curves, timephased data, roles) keep
 * their own field names and stay in the report.
 */
const RESOURCE_IMPORT_FIELDS = new Set(['RSRC', 'TASKRSRC', 'RSRCRATE', 'UMEASURE', 'Resources', 'Assignments', 'Resource', 'ResourceAssignment', 'ResourceRate', 'UnitOfMeasure'])
/** Export formats that write resources and assignments (XER RSRC / RSRCRATE / TASKRSRC, MSP Resources / Assignments). */
const WRITES_RESOURCES = new Set<ExportExceptionFormat>(['xer', 'xml'])

export type ExportExceptionFormat = 'xer' | 'xer-original' | 'xml' | 'csv' | 'xlsx-import' | 'xlsx-p6'

export interface ExportExceptionContext {
  /** The upload's import exception report (null for RunF9-built plans and older uploads) */
  importReport?: ExceptionReport | null
  /** Activities of the upload that the export model leaves out */
  excluded?: { code: string; type: 'summary' | 'loe' }[]
  progressMode?: ProgressMode | null
}

const FORMAT_LABEL: Record<ExportExceptionFormat, string> = {
  xer: 'P6 XER', 'xer-original': 'P6 XER', xml: 'MS Project XML', csv: 'CSV', 'xlsx-import': 'Excel import workbook', 'xlsx-p6': 'Excel P6 layout',
}

/** The working periods the P6 XER export writes for a calendar (see clndrData in ./xer). */
function xerWorkTimes(c: WorkCalendar): string {
  const hhmm = (x: number) => (x >= 24 ? '00:00' : `${String(Math.floor(x)).padStart(2, '0')}:${String(Math.round((x - Math.floor(x)) * 60)).padStart(2, '0')}`)
  return xerWorkPeriods(c.hoursPerDay).map(([from, to]) => `${hhmm(from)}-${hhmm(to)}`).join(',')
}

const isRunF9Rationale = (a: PlanActivity) => !!a.rationale?.summary && !a.rationale.summary.startsWith('From the uploaded file')

export function exportExceptions(s: GeneratedSchedule, format: ExportExceptionFormat, ctx: ExportExceptionContext = {}): ExceptionReport {
  const ex = new ExceptionCollector('export', format)
  const label = FORMAT_LABEL[format]
  // The P6 export of an uploaded P6 file re-emits the original file row for row: everything the file
  // carried is written back, including what RunF9 does not model.
  if (format === 'xer-original') return ex.report()

  const resources = hasResourceData(s.resources) ? s.resources : null
  const writesResources = !!resources && WRITES_RESOURCES.has(format)

  /* 1. What the source file carried that RunF9 never imported */
  for (const r of ctx.importReport?.records || []) {
    if (r.disposition !== 'dropped' && r.disposition !== 'preserved_in_raw') continue
    if (writesResources && RESOURCE_IMPORT_FIELDS.has(r.field)) continue
    ex.add({
      severity: r.severity, entity: r.entity, field: r.field, disposition: 'dropped', count: r.count, examples: r.examples,
      message: `Not imported into RunF9, so not in this ${label} export${r.disposition === 'preserved_in_raw' ? ' (it is in the original file and in the upload\'s P6 .xer export)' : ' (the original file is kept with the upload)'}: ${r.message}`,
    })
  }

  /* 2. Activities the export model leaves out */
  const summaries = (ctx.excluded || []).filter(x => x.type === 'summary')
  if (summaries.length) ex.add({ severity: 'warning', entity: 'activity', field: 'WBS summary activities', disposition: 'dropped', count: summaries.length, examples: summaries.map(x => x.code), message: 'WBS summary activities are not written; the WBS hierarchy is rebuilt from the activities\' WBS' })
  const loe = (ctx.excluded || []).filter(x => x.type === 'loe')
  if (loe.length && format !== 'xml') ex.add({ severity: 'loss', entity: 'activity', field: 'Level of effort activities', disposition: 'dropped', count: loe.length, examples: loe.map(x => x.code), message: `Level of effort activities (and their links) are not written to the ${label} export; the MS Project XML export keeps them` })

  /* 3. What the format cannot hold */
  if (resources && !WRITES_RESOURCES.has(format)) {
    const ids = new Set(resources.resources.map(r => r.id))
    const asg = resources.assignments.filter(a => ids.has(a.resourceId))
    ex.add({ severity: 'warning', entity: 'resource', field: 'Resources', disposition: 'dropped', count: resources.resources.length, examples: resources.resources.map(r => r.code), message: `Resources are not written to the ${label} export; the P6 XER and MS Project XML exports carry them` })
    ex.add({ severity: 'warning', entity: 'assignment', field: 'Resource assignments', disposition: 'dropped', count: asg.length, examples: asg.map(a => a.activityCode || a.activityId), message: `Resource assignments (budgeted, actual and remaining units) are not written to the ${label} export; the P6 XER and MS Project XML exports carry them` })
  }

  const acts = s.activities
  /** Calculated to the minute: the XER and MS Project exports write exact hours, times and calendar periods. */
  const minute = isMinutePrecise(s.options)
  const withConstraint = acts.filter(a => a.constraint)
  const started = acts.filter(a => a.actualStart || a.actualFinish || (a.status && a.status !== 'not_started'))
  const withBaseline = acts.filter(a => a.baselineStart || a.baselineFinish)
  const calById = new Map(s.calendars.map(c => [c.id, c]))
  const nonDefaultCal = acts.filter(a => a.calendarId && a.calendarId !== s.defaultCalendarId)
  const runf9Rationale = acts.filter(isRunF9Rationale)
  const lossOfCalendars = () => {
    if (s.calendars.length) ex.add({ severity: 'loss', entity: 'calendar', field: 'Calendars', disposition: 'dropped', count: s.calendars.length, examples: s.calendars.map(c => c.name), message: `Calendar definitions (work week, hours per day, holidays) are not written to the ${label} export; durations are work days of each activity's calendar` })
  }
  const lossOfProject = () => {
    if (s.mustFinishBy) ex.add({ severity: 'loss', entity: 'project', field: 'Must Finish By', disposition: 'dropped', example: s.mustFinishBy, message: 'The required finish (Must Finish By) is not written; float in the export is not measured against it' })
    if (s.dataDate) ex.add({ severity: 'warning', entity: 'project', field: 'Data date', disposition: 'dropped', example: s.dataDate, message: 'The data date is not written' })
  }
  const assumptions = () => {
    if (s.assumptions.length) ex.add({ severity: 'info', entity: 'other', field: 'Assumptions', disposition: 'dropped', count: s.assumptions.length, message: 'Assumptions are in the Basis of Schedule narrative, not in this format' })
  }

  // One constraint per activity is written by the spreadsheet formats, and lags as numbers of days.
  const second = acts.filter(a => a.constraint2)
  if (second.length && (format === 'csv' || format === 'xlsx-import' || format === 'xlsx-p6')) ex.add({ severity: 'loss', entity: 'constraint', field: 'Second constraint', disposition: 'dropped', count: second.length, examples: second.map(a => `${a.code} (${a.constraint2!.type} ${a.constraint2!.date})`), message: `P6's secondary constraint is not written to the ${label} export; the P6 XER keeps it` })
  const around = s.links.filter(l => l.lag !== 0 && lagOptionOf(s, l) === '24h')
  if (around.length && (format === 'csv' || format === 'xlsx-import')) ex.add({ severity: 'warning', entity: 'relationship', field: 'Elapsed lags', disposition: 'converted', count: around.length, message: 'Lags on a 24-hour calendar are written in elapsed days ("ed", "edays"). MS Project and RunF9 read them that way; in P6 set the lag calendar to 24 hours and enter them by hand' })

  switch (format) {
    case 'xer': {
      const extra = s.calendars.filter(c => c.extraWorkDays?.length)
      if (extra.length && !minute) ex.add({ severity: 'loss', entity: 'calendar', field: 'CALENDAR.clndr_data (extra work days)', disposition: 'dropped', count: extra.reduce((n, c) => n + (c.extraWorkDays?.length ?? 0), 0), examples: extra.map(c => `${c.name}: ${c.extraWorkDays!.slice(0, 3).join(', ')}`), message: 'Work days added on a non-work weekday (calendar exceptions that add work) are not written; only holidays are' })
      const times = s.calendars.filter(c => c.workTimes?.length && c.workTimes.map(w => `${w.from}-${w.to}`).join(',') !== xerWorkTimes(c))
      if (times.length && !minute) ex.add({ severity: 'info', entity: 'calendar', field: 'CALENDAR.clndr_data (work times)', disposition: 'converted', count: times.length, examples: times.map(c => c.name), message: 'Work times of day are written as 08:00 starts with a 12:00–13:00 lunch; hours per day are kept' })
      const ownLag = s.links.filter(l => l.lagCalendar && l.lag !== 0 && l.lagCalendar !== (s.options?.lagCalendar ?? 'predecessor'))
      if (minute && ownLag.length) ex.add({ severity: 'info', entity: 'relationship', field: 'TASKPRED.lag_hr_cnt', disposition: 'converted', count: ownLag.length, examples: ownLag.map(l => `${acts.find(a => a.id === l.from)?.code} -> ${acts.find(a => a.id === l.to)?.code}`), message: `P6 counts every lag of a project on one calendar; lags on another are written as the hours on ${lagCalendarText(s.options)} that reach the same date now` })
      const renamed = acts.filter(a => xerText(a.name) !== a.name)
      if (renamed.length) ex.add({ severity: 'info', entity: 'activity', field: 'TASK.task_name (characters)', disposition: 'converted', count: renamed.length, examples: renamed.map(a => a.code), message: 'Characters P6 cannot store in an XER (outside Windows-1252) were replaced' })
      const long = acts.filter(a => p6ActivityName(a.name) !== xerText(a.name))
      if (long.length) ex.add({ severity: 'warning', entity: 'activity', field: 'TASK.task_name (length)', disposition: 'converted', count: long.length, examples: long.map(a => a.code), message: `Names longer than P6's ${P6_NAME_MAX} characters were shortened at a word` })
      if (runf9Rationale.length) ex.add({ severity: 'info', entity: 'activity', field: 'Rationale', disposition: 'dropped', count: runf9Rationale.length, examples: runf9Rationale.map(a => a.code), message: 'Why each activity exists (rationale and sources) is not written; overrides with reasons go into the notebook' })
      assumptions()
      break
    }
    case 'xml': {
      const two = withConstraint.filter(a => a.constraint!.type === 'SO' || a.constraint!.type === 'FO')
      if (two.length) ex.add({ severity: 'warning', entity: 'constraint', field: 'ConstraintType (Start On / Finish On)', disposition: 'converted', count: two.length, examples: two.map(a => `${a.code} (${a.constraint!.type})`), message: 'MS Project has no Start On / Finish On; written as Must Start On / Must Finish On, which overrule logic' })
      const loeIn = acts.filter(a => a.levelOfEffort)
      if (loeIn.length) ex.add({ severity: 'warning', entity: 'activity', field: 'Level of effort', disposition: 'converted', count: loeIn.length, examples: loeIn.map(a => a.code), message: 'MS Project has no level-of-effort type; written as tasks spanning their linked work, marked "Level of Effort" in Text2' })
      const hpd = (id?: string) => (calById.get(id || s.defaultCalendarId) ?? calById.get(s.defaultCalendarId))?.hoursPerDay ?? 8
      const byId = new Map(acts.map(a => [a.id, a]))
      if (minute) {
        const cal = (id?: string) => calById.get(id || s.defaultCalendarId) ?? s.calendars[0]
        const moved = s.links.filter(l => l.lag !== 0 && lagOptionOf(s, l) !== '24h' && cal() && lagCalendarFor(lagOptionOf(s, l), cal(byId.get(l.from)?.calendarId), cal(byId.get(l.to)?.calendarId), cal()).id !== cal(byId.get(l.to)?.calendarId).id)
        if (moved.length) ex.add({ severity: 'warning', entity: 'relationship', field: 'PredecessorLink.LinkLag', disposition: 'converted', count: moved.length, examples: moved.map(l => `${byId.get(l.from)?.code} -> ${byId.get(l.to)?.code}`), message: `MS Project counts lag on the successor's calendar; these lags (on ${lagCalendarText(s.options)}) are written as the hours that reach the same date now, or as elapsed time where only that does` })
        const second = acts.filter(a => a.constraint2)
        if (second.length) ex.add({ severity: 'warning', entity: 'constraint', field: 'Second constraint', disposition: 'converted', count: second.length, examples: second.map(a => `${a.code} (${a.constraint2!.type} ${a.constraint2!.date})`), message: 'MS Project keeps one constraint per task; a second one that limits the finish is written as a Deadline, any other only when the task has no first constraint' })
        const held = acts.filter(a => (a.externalEarlyStart && !a.actualStart) || a.externalLateFinish)
        if (held.length) ex.add({ severity: 'warning', entity: 'constraint', field: 'Dates from other projects', disposition: 'converted', count: held.length, examples: held.map(a => a.code), message: 'An external early start is written as Start No Earlier Than when the task has no constraint of its own; external late finishes are not written' })
        const suspended = acts.filter(a => a.resumeDate && a.actualStart && !a.actualFinish)
        if (suspended.length) ex.add({ severity: 'loss', entity: 'activity', field: 'Suspend / resume dates', disposition: 'dropped', count: suspended.length, examples: suspended.map(a => a.code), message: 'The date suspended work resumes is not written; MS Project will schedule the remaining work from the status date' })
      }
      const lagOnOtherCal = minute ? [] : s.links.filter(l => l.lag !== 0 && hpd(byId.get(l.from)?.calendarId) !== hpd(byId.get(l.to)?.calendarId))
      if (lagOnOtherCal.length) ex.add({ severity: 'warning', entity: 'relationship', field: 'PredecessorLink.LinkLag', disposition: 'converted', count: lagOnOtherCal.length, examples: lagOnOtherCal.map(l => `${byId.get(l.from)?.code} -> ${byId.get(l.to)?.code}`), message: 'MS Project schedules lag on the successor\'s calendar; RunF9 (like P6) uses the predecessor\'s. Lags between calendars with different hours per day may schedule differently' })
      if (s.mustFinishBy) ex.add({ severity: 'info', entity: 'project', field: 'Must Finish By', disposition: 'converted', example: s.mustFinishBy, message: 'The required finish is written as a Deadline on the project\'s finish task' })
      if (ctx.progressMode) ex.add({ severity: 'info', entity: 'project', field: 'Out-of-sequence progress', disposition: 'dropped', example: ctx.progressMode === 'override' ? 'Progress override' : 'Retained logic', message: 'MS Project has no retained-logic / progress-override setting' })
      assumptions()
      break
    }
    case 'csv': {
      lossOfCalendars()
      if (nonDefaultCal.length) ex.add({ severity: 'loss', entity: 'calendar', field: 'Activity calendar', disposition: 'dropped', count: nonDefaultCal.length, examples: nonDefaultCal.map(a => a.code), message: 'Which calendar an activity uses is not written' })
      if (withConstraint.length) ex.add({ severity: 'loss', entity: 'constraint', field: 'Constraints', disposition: 'dropped', count: withConstraint.length, examples: withConstraint.map(a => `${a.code} (${a.constraint!.type} ${a.constraint!.date})`), message: 'Date constraints are not written' })
      const kinds = acts.filter(a => a.type === 'milestone' && a.milestoneKind)
      if (kinds.length) ex.add({ severity: 'info', entity: 'activity', field: 'Milestone type', disposition: 'converted', count: kinds.length, examples: kinds.map(a => a.code), message: 'Start vs finish milestones are not distinguished (both are zero-duration rows)' })
      lossOfProject()
      break
    }
    case 'xlsx-import': {
      if (minute) ex.add({ severity: 'warning', entity: 'activity', field: 'Exact hours', disposition: 'converted', count: acts.length, message: 'Durations and lags are in work days to two decimals; the exact hours, shift times and second constraints are on the EXACT HOURS sheet, which RunF9 reads back. P6 and MS Project do not' })
      if (s.calendars.length) ex.add({ severity: 'loss', entity: 'calendar', field: 'Calendars', disposition: 'converted', count: s.calendars.length, examples: s.calendars.map(c => c.name), message: 'Calendar definitions are listed on the CALENDARS sheet, which RunF9 reads back; P6 and MS Project need the calendars set up by hand before the import' })
      if (started.length) ex.add({ severity: 'loss', entity: 'activity', field: 'Progress (actual dates, % complete, remaining)', disposition: 'converted', count: started.length, examples: started.map(a => a.code), message: 'Actual dates, remaining duration and % complete are on the TASK sheet; the MS Project sheet has no progress. For a progressed schedule use the P6 XER or MS Project XML export' })
      if (withBaseline.length) ex.add({ severity: 'warning', entity: 'baseline', field: 'Baseline dates', disposition: 'dropped', count: withBaseline.length, examples: withBaseline.map(a => a.code), message: 'Baseline (target) dates are not written' })
      if (s.mustFinishBy) ex.add({ severity: 'loss', entity: 'project', field: 'Must Finish By', disposition: 'converted', example: s.mustFinishBy, message: 'The required finish (Must Finish By) is on the PROJECT SETTINGS sheet, which RunF9 reads back; set it by hand in P6' })
      if (s.dataDate) ex.add({ severity: 'warning', entity: 'project', field: 'Data date', disposition: 'converted', example: s.dataDate, message: 'The data date is on the PROJECT SETTINGS sheet, which RunF9 reads back; set it by hand in P6 or MS Project' })
      break
    }
    case 'xlsx-p6': {
      lossOfCalendars()
      if (s.links.length) ex.add({ severity: 'loss', entity: 'relationship', field: 'Relationships', disposition: 'dropped', count: s.links.length, message: 'The P6 layout is a presentation of dates and float; it carries no logic (use the .xer or import workbook)' })
      if (withConstraint.length) ex.add({ severity: 'loss', entity: 'constraint', field: 'Constraints', disposition: 'dropped', count: withConstraint.length, examples: withConstraint.map(a => a.code), message: 'Date constraints are not written' })
      if (withBaseline.length) ex.add({ severity: 'warning', entity: 'baseline', field: 'Baseline dates', disposition: 'dropped', count: withBaseline.length, examples: withBaseline.map(a => a.code), message: 'Baseline (target) dates are not written' })
      if (started.length) ex.add({ severity: 'warning', entity: 'activity', field: 'Progress (% complete, remaining)', disposition: 'dropped', count: started.length, examples: started.map(a => a.code), message: 'Percent complete and remaining duration are not written' })
      lossOfProject()
      break
    }
  }
  return ex.report()
}
