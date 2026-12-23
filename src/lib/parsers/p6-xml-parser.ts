// Primavera P6 XML (PMXML, <APIBusinessObjects>) parser.
//
// Produces the same ParsedSchedule as the XER parser, with the same field semantics, so the XER and
// the P6 XML export of one project give identical activities, relationships, calendars and CPM:
//   PlannedDuration / RemainingDuration / TotalFloat / FreeFloat / Lag are hours: kept to the minute for
//   the calculation, and shown in days of the activity's calendar (lags in days of the lag calendar);
//   PlannedStart/Finish are the target dates (baseline fields, as XER target_start/end_date);
//   PhysicalPercentComplete (else PercentComplete) is the progress, as XER phys_complete_pct.
// Resources, resource rates and assignments are read for resource analysis (./resources.ts), and
// assignment / expense costs for earned value (./costs.ts), with the XER semantics. Everything the file
// carries that RunF9 does not use (activity codes, UDFs, roles, resource curves, notes, other
// projects, baselines, unmapped fields) is listed in the import exception report.

import type { Activity, Relationship } from '@/lib/db'
import type { LagCalendar, ProgressMode, ScheduleOptions, WorkCalendar } from '@/lib/planning/types'
import type { EmbeddedBaseline } from '@/lib/analysis/baseline'
import { randomUUID as uuid } from 'crypto'
import { ParsedSchedule, ParseOptions, makeActivity, isoDatePrefix, round2 } from './types'
import { calendarFrom, criticalRuleFrom, ImportNotes, isoAt, isoAtOrDay, lagCalendarFrom, lagCalendarOf, minutesOf, orderWbs, outsideLinkNote, outsideLinks, p6Constraint, plural, shiftHoursIfDifferent, SHIFT_HOURS_NOTE, spansOf, type Span } from './p6-common'
import { ExceptionCollector, type ExceptionEntity, type ExceptionSeverity } from './exceptions'
import { parseXmlTree, child, children, childText, XmlError, type XNode } from './xml-tree'
import { p6XmlResourceData } from './resources'

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const yes = (v: string) => /^(true|1|y|yes)$/i.test(v.trim())

/** True when the text looks like a Primavera P6 XML export. */
export function isP6Xml(text: string): boolean {
  return /<(?:\w+:)?APIBusinessObjects[\s>]/.test(text)
}

/** Reads the document; malformed or empty input becomes a plain-language Error (the upload answers 400). */
function readRoot(content: string): XNode {
  if (!content.trim()) throw new Error('The P6 XML file is empty')
  let root: XNode
  try {
    root = parseXmlTree(content)
  } catch (e) {
    throw new Error(`The P6 XML file is not well-formed XML (${e instanceof XmlError ? e.message : 'unreadable'}). Export it from P6 again (File › Export › Primavera PM XML)`)
  }
  if (root.name !== 'APIBusinessObjects') throw new Error('This XML file is not a Primavera P6 XML export (no <APIBusinessObjects> root)')
  return root
}

/* ─── calendars ─────────────────────────────────────────── */

function minutes(t: string): number | null {
  const m = t.match(/(?:T|^)(\d{1,2}):(\d{2})(?::(\d{2}))?/)
  return m ? +m[1] * 60 + +m[2] : null
}

/** P6 XML work periods: Finish is the last working minute (08:00–11:59 is four hours; 00:00 = midnight). */
function periods(workTimes: XNode[]): Span[] {
  return workTimes.flatMap(wt => {
    const s = minutes(childText(wt, 'Start')), f = minutes(childText(wt, 'Finish'))
    // The last working minute on P6's half-hour grid (11:59 = 12:00, 17:29 = 17:30, 23:59 = midnight).
    return s === null || f === null ? [] : spansOf(s, f % 30 === 29 ? f + 1 : f)
  })
}

/** Elements of a calendar the import reads (anything else in it is reported). */
const READ_CALENDAR = new Set(['ObjectId', 'Name', 'IsDefault', 'HoursPerDay', 'HoursPerWeek', 'HoursPerMonth', 'HoursPerYear', 'StandardWorkWeek', 'HolidayOrExceptions', 'HolidayExceptions',
  'BaseCalendarObjectId', 'ProjectObjectId', 'Type', 'IsPersonal', 'CreateDate', 'CreateUser', 'LastUpdateDate', 'LastUpdateUser'])

function parseCalendar(c: XNode, notes: ImportNotes, ex: ExceptionCollector): { cal: WorkCalendar; isDefault: boolean } {
  const id = childText(c, 'ObjectId')
  const name = childText(c, 'Name') || `Calendar ${id}`
  const std = child(c, 'StandardWorkWeek')
  let week: (Span[] | undefined)[] | null = null
  if (std) {
    week = []
    for (const d of children(std, 'StandardWorkHours')) {
      const n = DAY_NAMES.indexOf(childText(d, 'DayOfWeek').toLowerCase())
      if (n >= 0) week[n] = periods(children(d, 'WorkTime'))
    }
  } else {
    notes.line('dates', `Calendar "${name}" has no work week in the file; Monday to Friday is assumed.`)
    ex.add({ severity: 'warning', entity: 'calendar', field: 'Calendar.StandardWorkWeek', disposition: 'defaulted', example: name, message: 'Calendar without a work week; Monday–Friday assumed' })
  }
  if (childText(c, 'BaseCalendarObjectId')) ex.add({ severity: 'info', entity: 'calendar', field: 'Calendar.BaseCalendarObjectId', disposition: 'dropped', example: name, message: 'Base calendar link not kept; the calendar\'s own work week and exceptions are used' })
  for (const f of c.children) if (!READ_CALENDAR.has(f.name) && (f.children.length || !EMPTYISH.test(f.text.trim()))) {
    // Nested data in a calendar can be work time: it must not go missing quietly.
    ex.add({ severity: f.children.length ? 'warning' : 'info', entity: 'calendar', field: `Calendar.${f.name}`, disposition: 'dropped', example: name, message: `Part of the calendar RunF9 does not read; ${ORIGINAL_ONLY.toLowerCase()}` })
    if (f.children.length) notes.add('dates', `calendar-part:${f.name}`, name, (n, eg) => `${plural(n, 'calendar has', 'calendars have')} a section RunF9 does not read (${f.name}), so ${n === 1 ? 'its' : 'their'} working time may be incomplete (${eg}).`)
  }

  // Oracle's name is HolidayOrExceptions; the other spelling is what earlier RunF9 test files used.
  const dated = new Map<string, Span[]>()
  for (const e of [...children(child(c, 'HolidayOrExceptions'), 'HolidayOrException'), ...children(child(c, 'HolidayExceptions'), 'HolidayException')]) {
    const iso = isoDatePrefix(childText(e, 'Date'))
    if (iso) dated.set(iso, periods(children(e, 'WorkTime')))
  }
  const cal = calendarFrom({ id, name, hoursPerDay: parseFloat(childText(c, 'HoursPerDay')), week, dated })
  const shift = shiftHoursIfDifferent(cal)
  if (shift) ex.add({ severity: 'info', entity: 'calendar', field: 'Calendar.HoursPerDay', disposition: 'converted', example: `${name}: works ${shift} h, set to ${cal.hoursPerDay} h/day`, message: SHIFT_HOURS_NOTE })
  return { cal, isDefault: yes(childText(c, 'IsDefault')) }
}

/* ─── field coverage ────────────────────────────────────── */

const READ_PROJECT = new Set(['ObjectId', 'Id', 'Name', 'DataDate', 'PlannedStartDate', 'StartDate', 'MustFinishByDate', 'ScheduledFinishDate', 'FinishDate', 'ActivityDefaultCalendarObjectId',
  'CurrentBaselineProjectObjectId', 'LastRecalculationDate', 'Calendar', 'WBS', 'Activity', 'Relationship', 'ResourceAssignment', 'ScheduleOptions', 'ActivityCodeType', 'ActivityCode', 'UDF', 'ActivityNote', 'ProjectNote',
  'CriticalActivityFloatThreshold', 'CriticalActivityPathType', 'EarnedValueComputeType' /* earned value (./costs.ts) */])
const READ_ACTIVITY = new Set(['ObjectId', 'Id', 'Name', 'Type', 'Status', 'CalendarObjectId', 'WBSObjectId', 'ProjectObjectId', 'PlannedDuration', 'RemainingDuration', 'AtCompletionDuration', 'ActualDuration',
  'PhysicalPercentComplete', 'PercentComplete', 'DurationPercentComplete', 'PercentCompleteType', 'PlannedStartDate', 'PlannedFinishDate', 'ActualStartDate', 'ActualFinishDate',
  'EarlyStartDate', 'EarlyFinishDate', 'RemainingEarlyStartDate', 'RemainingEarlyFinishDate', 'LateStartDate', 'LateFinishDate', 'StartDate', 'FinishDate', 'TotalFloat', 'FreeFloat',
  'PrimaryConstraintType', 'PrimaryConstraintDate', 'SecondaryConstraintType', 'SecondaryConstraintDate', 'DrivingPathFlag', 'IsLongestPath', 'IsCritical', 'Code', 'UDF',
  'SuspendDate', 'ResumeDate', 'ExternalEarlyStartDate', 'ExternalLateFinishDate',
  'CalendarName', 'WBSCode', 'WBSName', 'ProjectId', 'GUID',
  // units % complete for earned value (./costs.ts)
  'ActualLaborUnits', 'ActualNonLaborUnits', 'RemainingLaborUnits', 'RemainingNonLaborUnits'])
const READ_RELATIONSHIP = new Set(['ObjectId', 'PredecessorActivityObjectId', 'SuccessorActivityObjectId', 'Type', 'Lag', 'PredecessorProjectObjectId', 'SuccessorProjectObjectId',
  'PredecessorActivityId', 'SuccessorActivityId', 'PredecessorProjectId', 'SuccessorProjectId'])
/** Values that carry no information (defaults P6 writes for every activity). */
const EMPTYISH = /^(|0|0\.0+|false|<none>)$/i

const ROOT_ENTITY: Record<string, [ExceptionEntity, ExceptionSeverity, string]> = {
  Role: ['resource', 'info', 'Roles are not modeled'],
  ActivityCodeType: ['code', 'warning', 'Activity code types are not modeled'],
  ActivityCode: ['code', 'warning', 'Activity code values are not modeled'],
  UDFType: ['udf', 'warning', 'User-defined field definitions are not modeled'],
  UDFValue: ['udf', 'warning', 'User-defined field values are not modeled'],
  BaselineProject: ['baseline', 'warning', 'Baseline projects other than the project\'s current baseline are not used'],
  CostAccount: ['other', 'info', 'Cost accounts are not modeled'],
  Currency: ['other', 'info', 'Currencies: only the base currency symbol is read, for earned value'],
  EPS: ['other', 'info', 'EPS nodes are not modeled'],
  OBS: ['other', 'info', 'OBS nodes are not modeled'],
  FinancialPeriod: ['other', 'info', 'Financial periods are not modeled'],
  NotebookTopic: ['other', 'info', 'Notebook topics are not modeled'],
  ProjectCodeType: ['code', 'info', 'Project code types are not modeled'],
  ProjectCode: ['code', 'info', 'Project codes are not modeled'],
  ResourceCodeType: ['code', 'info', 'Resource code types are not modeled'],
  ResourceCode: ['code', 'info', 'Resource codes are not modeled'],
  UnitOfMeasure: ['other', 'info', 'Units of measure are not modeled'],
  ExpenseCategory: ['other', 'info', 'Expense categories are not modeled'],
  ActivityExpense: ['other', 'info', 'Expenses are read only for earned value (from the stored file), not otherwise imported'],
  ProjectExpense: ['other', 'info', 'Expenses are read only for earned value (from the stored file), not otherwise imported'],
  ActivityStep: ['activity', 'info', 'Activity steps are not modeled'],
  ActivityNote: ['activity', 'info', 'Activity notebooks are not modeled'],
  ProjectNote: ['project', 'info', 'Project / WBS notebooks are not modeled'],
  WBSMilestone: ['activity', 'info', 'WBS milestones are not modeled'],
  Risk: ['other', 'info', 'Risks are not modeled'],
}
/** Root elements the import reads (resources, rates, units of measure and assignments: resource analysis). */
const READ_ROOT = new Set(['Project', 'Calendar', 'Relationship', 'Resource', 'ResourceRate', 'UnitOfMeasure', 'ResourceAssignment'])
/** Elements earned value reads from the stored file; the schedule import and RunF9's exports do not carry them. */
const EV_ONLY = new Set(['ActivityExpense', 'ProjectExpense', 'Currency'])
const ORIGINAL_ONLY = 'The original file is kept with the upload; this data is not used by RunF9 and is not written by its exports'

/* ─── main ──────────────────────────────────────────────── */

export function parseP6Xml(content: string, scheduleId: string, opts: ParseOptions = {}): ParsedSchedule {
  const root = readRoot(content)
  const notes = new ImportNotes()
  const ex = new ExceptionCollector('import', 'p6_xml')

  /* ── Project ─────────────────────────────────────────── */
  const projects = children(root, 'Project')
  if (!projects.length) throw new Error('The P6 XML file contains no <Project>. Export a project (not only global data) from P6')
  const actsOf = (p: XNode) => children(p, 'Activity').length
  const want = (opts.projectId || '').trim().toLowerCase()
  // The chooser sends ObjectId, so it wins over another project's ID that reads the same.
  const requested = want ? projects.find(p => childText(p, 'ObjectId') === want) ?? projects.find(p => childText(p, 'Id').toLowerCase() === want) : undefined
  const project = requested || projects.find(p => actsOf(p) > 0)
  if (!project) throw new Error('The P6 XML file has no activities in any project')
  const projObjectId = childText(project, 'ObjectId')
  const projLabel = childText(project, 'Id') || childText(project, 'Name') || projObjectId
  if (projects.length > 1) {
    const others = projects.filter(p => p !== project)
    notes.line('dates', `P6 XML contains ${projects.length} projects; imported "${projLabel}" only. Not imported: ${others.map(p => `"${childText(p, 'Id') || childText(p, 'ObjectId')}"`).join(', ')}.`)
    ex.add({ severity: 'warning', entity: 'project', field: 'Project', disposition: 'dropped', count: others.length, examples: others.map(p => childText(p, 'Id') || childText(p, 'ObjectId')), message: `Only "${projLabel}" was imported; ${ORIGINAL_ONLY.toLowerCase()}` })
    const otherActs = others.reduce((n, p) => n + actsOf(p), 0)
    if (otherActs) ex.add({ severity: 'warning', entity: 'activity', field: 'Activity (other projects)', disposition: 'dropped', count: otherActs, examples: others.flatMap(p => children(p, 'Activity').map(a => childText(a, 'Id'))), message: 'Activities of the projects not imported' })
  }

  const projectsInFile = projects.map(p => ({
    id: childText(p, 'ObjectId') || childText(p, 'Id'), code: childText(p, 'Id') || childText(p, 'ObjectId'), name: childText(p, 'Name') || childText(p, 'Id') || childText(p, 'ObjectId'),
    activityCount: actsOf(p), dataDate: isoDatePrefix(childText(p, 'DataDate')), baseline: false, imported: p === project,
  }))

  const projectName = childText(project, 'Id') || childText(project, 'Name') || 'Imported Schedule'
  const projectKey = childText(project, 'Id') || projObjectId || null
  const projectStart = isoDatePrefix(childText(project, 'PlannedStartDate')) || isoDatePrefix(childText(project, 'StartDate'))
  const dataDate = isoDatePrefix(childText(project, 'DataDate')) || isoDatePrefix(childText(project, 'LastRecalculationDate')) || projectStart
  const mustFinishBy = isoDatePrefix(childText(project, 'MustFinishByDate'))
  const projectFinish = isoDatePrefix(childText(project, 'ScheduledFinishDate')) || mustFinishBy

  // The day and time the file means; the day alone is kept beside it for display.
  const options: ScheduleOptions = { timeUnit: 'minute' }
  const startField = ['PlannedStartDate', 'StartDate'].map(f => childText(project, f)).find(isoDatePrefix)
  const dataDateAt = isoAt(['DataDate', 'LastRecalculationDate'].map(f => childText(project, f)).find(isoDatePrefix) ?? startField)
  if (dataDateAt) options.dataDateAt = dataDateAt
  if (isoAt(startField)) options.projectStartAt = isoAt(startField)
  if (isoAt(childText(project, 'MustFinishByDate'))) options.mustFinishByAt = isoAt(childText(project, 'MustFinishByDate'))

  /* ── Scheduling options ──────────────────────────────── */
  const so = child(project, 'ScheduleOptions')
  let progressMode: ProgressMode | null = null
  const oos = childText(so, 'OutOfSequenceScheduleType').toLowerCase().replace(/[^a-z]/g, '')
  if (oos === 'progressoverride') progressMode = 'override'
  else if (oos === 'retainedlogic') progressMode = 'retained'
  else if (oos) {
    notes.line('dates', 'The file schedules out-of-sequence progress with P6 "Actual Dates", which RunF9 does not model; RunF9 uses Retained Logic. Choose Progress Override for this upload if that matches your P6 settings better.')
    ex.add({ severity: 'warning', entity: 'project', field: 'ScheduleOptions.OutOfSequenceScheduleType', disposition: 'converted', example: childText(so, 'OutOfSequenceScheduleType'), message: 'Out-of-sequence progress "Actual Dates" is not modeled; Retained Logic is used' })
  }
  const lagText = childText(so, 'RelationshipLagCalendar')
  const lagCalendar: LagCalendar = lagCalendarFrom(lagText) ?? 'predecessor'
  if (lagText && !lagCalendarFrom(lagText)) ex.add({ severity: 'warning', entity: 'relationship', field: 'ScheduleOptions.RelationshipLagCalendar', disposition: 'converted', example: lagText, message: 'Unknown lag calendar option; lags are counted on the predecessor calendar (P6 default)' })
  if (lagCalendar !== 'predecessor') options.lagCalendar = lagCalendar
  const fromEither = (f: string) => childText(so, f) || childText(project, f)
  const criticalRule = criticalRuleFrom(fromEither('CriticalActivityPathType'), parseFloat(fromEither('CriticalActivityFloatThreshold')))
  if (criticalRule) options.criticalRule = criticalRule
  const ignoresOtherProjects = yes(childText(so, 'IgnoreOtherProjectRelationships'))

  /* ── Calendars (global and project) ──────────────────── */
  const calendars: WorkCalendar[] = []
  const calById = new Map<string, WorkCalendar>()
  let defaultFlag: string | null = null
  for (const c of [...children(root, 'Calendar'), ...children(project, 'Calendar')]) {
    const { cal, isDefault } = parseCalendar(c, notes, ex)
    if (!cal.id || calById.has(cal.id)) continue
    calendars.push(cal)
    calById.set(cal.id, cal)
    if (isDefault && !defaultFlag) defaultFlag = cal.id
  }
  const projCal = childText(project, 'ActivityDefaultCalendarObjectId')
  const defaultCalendarId = projCal && calById.has(projCal) ? projCal : defaultFlag ?? calendars[0]?.id ?? null
  const hoursPerDay = (calId: string | null | undefined): number => {
    const cal = (calId && calById.get(calId)) || (defaultCalendarId ? calById.get(defaultCalendarId) : undefined)
    return cal && cal.hoursPerDay > 0 ? cal.hoursPerDay : 8
  }

  /* ── WBS ─────────────────────────────────────────────── */
  const wbsById = new Map<string, XNode>()
  for (const w of children(project, 'WBS')) if (childText(w, 'ObjectId')) wbsById.set(childText(w, 'ObjectId'), w)
  const wbsCache = new Map<string, string>()
  const wbsPath = (wbsId: string): string => {
    if (!wbsId || wbsId === projObjectId) return ''
    const cached = wbsCache.get(wbsId)
    if (cached !== undefined) return cached
    const parts: string[] = []
    const seen = new Set<string>()
    let cur = wbsById.get(wbsId)
    while (cur && !seen.has(childText(cur, 'ObjectId'))) {
      seen.add(childText(cur, 'ObjectId'))
      parts.unshift(childText(cur, 'Code') || childText(cur, 'Name') || childText(cur, 'ObjectId'))
      cur = wbsById.get(childText(cur, 'ParentObjectId'))
    }
    const leaf = wbsById.get(wbsId)
    let path = parts.join('.')
    if (!leaf) path = wbsId
    else if (childText(leaf, 'Name') && childText(leaf, 'Name') !== childText(leaf, 'Code')) path = `${path} ${childText(leaf, 'Name')}`
    wbsCache.set(wbsId, path)
    return path
  }

  const wbsNodes = orderWbs([...wbsById].map(([id, w]) => ({
    id, parentId: childText(w, 'ParentObjectId') || null, code: childText(w, 'Code') || id, name: childText(w, 'Name') || childText(w, 'Code') || id,
    seq: childText(w, 'SequenceNumber') ? Number(childText(w, 'SequenceNumber')) : null,
  })))

  /* ── Activities ──────────────────────────────────────── */
  const seen = new Set<string>()
  const duplicates: string[] = []
  const actNodes = children(project, 'Activity').filter(a => {
    const id = childText(a, 'ObjectId')
    if (!id) return true
    if (seen.has(id)) { duplicates.push(`${id}${childText(a, 'Id') ? ` (${childText(a, 'Id')})` : ''}`); return false }
    seen.add(id)
    return true
  })
  if (duplicates.length) {
    notes.line('content', `Activity ObjectId repeated: ${duplicates.slice(0, 10).join(', ')}${duplicates.length > 10 ? ` and ${duplicates.length - 10} more` : ''}; only the first of each was imported.`)
    ex.add({ severity: 'loss', entity: 'activity', field: 'Activity.ObjectId', disposition: 'dropped', count: duplicates.length, examples: duplicates, message: 'Repeated activity ObjectIds; only the first of each was imported' })
  }
  // Percentages: P6 XML writes fractions (0.4 = 40%); a file with any value above 1 is read as 0–100.
  const pctValues = actNodes.flatMap(a => ['PhysicalPercentComplete', 'PercentComplete', 'DurationPercentComplete'].map(f => parseFloat(childText(a, f)))).filter(n => !isNaN(n))
  const pctScale = pctValues.some(n => n > 1) ? 1 : 100

  const byObjectId = new Map<string, Activity>()
  const fileTimes: NonNullable<ParsedSchedule['fileTimes']> = {}
  const unmappedFields = new Map<string, string[]>()
  const activities: Activity[] = actNodes.map(t => {
    const code = childText(t, 'Id') || childText(t, 'ObjectId')
    const calRaw = childText(t, 'CalendarObjectId')
    const clndrId = calRaw || defaultCalendarId
    if (calRaw && !calById.has(calRaw)) {
      notes.add('dates', 'calendar', `${code}: ${calRaw}`, (n, eg) => `${plural(n, 'activity uses a calendar', 'activities use a calendar')} that is not in the file; the project default calendar is used (${eg}).`)
      ex.add({ severity: 'warning', entity: 'calendar', field: 'Activity.CalendarObjectId', disposition: 'defaulted', example: code, message: 'Activity calendar not in the file; the project default calendar is used' })
    }
    const hpd = hoursPerDay(clndrId)
    // Empty or not a number (a damaged file): no value, never NaN.
    const hours = (field: string): number | null => { const h = parseFloat(childText(t, field)); return Number.isFinite(h) ? h : null }
    const days = (h: number | null) => (h === null ? null : round2(h / hpd))

    const st = childText(t, 'Status').toLowerCase().replace(/\s+/g, '')
    const status: Activity['status'] = st === 'completed' ? 'complete' : st === 'inprogress' ? 'in_progress' : 'not_started'

    // Physical % is the activity's percent only for the Physical type; for Duration (P6's default) and Units,
    // P6 writes the derived percent in PercentComplete / DurationPercentComplete / UnitsPercentComplete.
    const pctKind = childText(t, 'PercentCompleteType').toLowerCase()
    const positive = (...tags: string[]) => tags.map(x => childText(t, x)).find(v => parseFloat(v) > 0)
    const rawPct = (pctKind === 'duration' ? positive('PercentComplete', 'DurationPercentComplete')
      : pctKind === 'units' ? positive('PercentComplete', 'UnitsPercentComplete') : undefined)
      ?? (childText(t, 'PhysicalPercentComplete') || childText(t, 'PercentComplete') || '0')
    let pct = round2((parseFloat(rawPct) || 0) * pctScale)
    if (pctScale === 100 && parseFloat(rawPct) > 0) ex.add({ severity: 'info', entity: 'activity', field: 'Activity.PhysicalPercentComplete', disposition: 'converted', example: code, message: 'P6 XML percent (a fraction, 0–1) converted to 0–100' })
    if (pct < 0 || pct > 100) {
      const set = pct < 0 ? 0 : 100
      notes.add('content', `pct${set}`, code, (n, eg) => `${plural(n, 'activity has', 'activities have')} a percent complete outside 0–100 in the file; set to ${set} (${eg}).`)
      ex.add({ severity: 'warning', entity: 'activity', field: 'Activity.PhysicalPercentComplete', disposition: 'converted', example: code, message: 'Percent complete outside 0–100 was clamped' })
      pct = pct < 0 ? 0 : 100
    }
    if (status === 'complete' && pct === 0) pct = 100
    if (pctKind && !['physical', 'duration', 'units'].includes(pctKind)) ex.add({ severity: 'warning', entity: 'activity', field: 'Activity.PercentCompleteType', disposition: 'converted', example: `${code} (${childText(t, 'PercentCompleteType')})`, message: 'Unknown percent complete type; the physical % complete is read' })

    const type = childText(t, 'Type').toLowerCase().replace(/\s+/g, '')
    let activityType: Activity['activityType'] = 'task'
    let milestoneKind: Activity['milestoneKind'] = null
    if (type === 'startmilestone' || type === 'finishmilestone') { activityType = 'milestone'; milestoneKind = type === 'startmilestone' ? 'start' : 'finish' }
    else if (type === 'levelofeffort') activityType = 'loe'
    else if (type === 'wbssummary') activityType = 'summary'
    else if (type === 'resourcedependent') ex.add({ severity: 'warning', entity: 'activity', field: 'Activity.Type', disposition: 'converted', example: code, message: 'Resource dependent activities are scheduled as task dependent (on the activity calendar, not resource calendars)' })
    else if (type && type !== 'taskdependent') ex.add({ severity: 'warning', entity: 'activity', field: 'Activity.Type', disposition: 'converted', example: `${code} (${childText(t, 'Type')})`, message: 'Unknown activity type read as a task' })

    const tf = days(hours('TotalFloat'))
    const ff = days(hours('FreeFloat'))

    const [first, second] = ['Primary', 'Secondary'].map(k => p6Constraint(childText(t, `${k}ConstraintType`), childText(t, `${k}ConstraintDate`), code, { type: `Activity.${k}ConstraintType`, date: `Activity.${k}ConstraintDate` }, notes, ex))
    const original = hours('PlannedDuration'), remaining = hours('RemainingDuration')
    const suspendDate = isoAtOrDay(childText(t, 'SuspendDate')), resumeDate = isoAtOrDay(childText(t, 'ResumeDate'))
    if (suspendDate && !resumeDate && status === 'in_progress') notes.add('dates', 'suspended', code, (n, eg) => `${plural(n, 'activity is', 'activities are')} suspended with no resume date; ${n === 1 ? 'its' : 'their'} remaining work is scheduled from the data date (${eg}).`)

    // Activity codes, UDF values and fields RunF9 does not map.
    const codes = children(t, 'Code').length
    if (codes) ex.add({ severity: 'warning', entity: 'code', field: 'Activity.Code', disposition: 'dropped', count: codes, example: code, message: `Activity code assignments are not modeled; ${ORIGINAL_ONLY.toLowerCase()}` })
    const udfs = children(t, 'UDF').length
    if (udfs) ex.add({ severity: 'warning', entity: 'udf', field: 'Activity.UDF', disposition: 'dropped', count: udfs, example: code, message: `User-defined field values are not modeled; ${ORIGINAL_ONLY.toLowerCase()}` })
    for (const f of t.children) {
      if (READ_ACTIVITY.has(f.name) || (!f.children.length && EMPTYISH.test(f.text.trim()))) continue
      const list = unmappedFields.get(f.name) || []
      list.push(code)
      unmappedFields.set(f.name, list)
    }

    const driving = yes(childText(t, 'DrivingPathFlag')) || yes(childText(t, 'IsLongestPath'))
    const a = makeActivity(scheduleId, {
      activityId: code,
      name: childText(t, 'Name') || 'Unnamed Activity',
      wbs: wbsPath(childText(t, 'WBSObjectId')),
      duration: days(original) ?? 0,
      remainingDuration: days(remaining) ?? 0,
      durationMinutes: minutesOf(original === null ? null : Math.max(0, original)),
      remainingMinutes: minutesOf(remaining === null ? null : Math.max(0, remaining)),
      percentComplete: pct,
      earlyStart: isoDatePrefix(childText(t, 'EarlyStartDate')) || isoDatePrefix(childText(t, 'RemainingEarlyStartDate')),
      earlyFinish: isoDatePrefix(childText(t, 'EarlyFinishDate')) || isoDatePrefix(childText(t, 'RemainingEarlyFinishDate')),
      lateStart: isoDatePrefix(childText(t, 'LateStartDate')),
      lateFinish: isoDatePrefix(childText(t, 'LateFinishDate')),
      actualStart: isoDatePrefix(childText(t, 'ActualStartDate')),
      actualFinish: isoDatePrefix(childText(t, 'ActualFinishDate')),
      actualStartAt: isoAt(childText(t, 'ActualStartDate')),
      actualFinishAt: isoAt(childText(t, 'ActualFinishDate')),
      baselineStart: isoDatePrefix(childText(t, 'PlannedStartDate')),
      baselineFinish: isoDatePrefix(childText(t, 'PlannedFinishDate')),
      totalFloat: tf ?? 0,
      freeFloat: ff ?? 0,
      isCritical: activityType !== 'loe' && activityType !== 'summary' && (driving || (tf !== null && tf <= 0 && status !== 'complete')),
      status,
      activityType,
      milestoneKind,
      calendarId: clndrId || null,
      constraintType: first?.type ?? null, constraintDate: first?.date ?? null, constraintAt: first?.at ?? null,
      constraint2Type: second?.type ?? null, constraint2Date: second?.date ?? null, constraint2At: second?.at ?? null,
      suspendDate, resumeDate,
      externalEarlyStart: ignoresOtherProjects ? null : isoAtOrDay(childText(t, 'ExternalEarlyStartDate')),
      externalLateFinish: ignoresOtherProjects ? null : isoAtOrDay(childText(t, 'ExternalLateFinishDate')),
      wbsId: wbsById.has(childText(t, 'WBSObjectId')) ? childText(t, 'WBSObjectId') : null,
      sourceId: childText(t, 'ObjectId') || null,
    })
    fileTimes[a.id] = {
      earlyStart: isoAt(childText(t, 'EarlyStartDate')) || isoAt(childText(t, 'RemainingEarlyStartDate')), earlyFinish: isoAt(childText(t, 'EarlyFinishDate')) || isoAt(childText(t, 'RemainingEarlyFinishDate')),
      lateStart: isoAt(childText(t, 'LateStartDate')), lateFinish: isoAt(childText(t, 'LateFinishDate')), totalFloat: tf,
    }
    if (childText(t, 'ObjectId')) byObjectId.set(childText(t, 'ObjectId'), a)
    return a
  })
  for (const [f, ids] of unmappedFields) {
    ex.add({ severity: 'info', entity: 'activity', field: `Activity.${f}`, disposition: 'dropped', count: ids.length, examples: ids, message: `Field not mapped by RunF9; ${ORIGINAL_ONLY.toLowerCase()}` })
  }

  /* ── Relationships ───────────────────────────────────── */
  const relationships: Relationship[] = []
  const calOf = (id: string | null | undefined) => calById.get(id ?? '') ?? calById.get(defaultCalendarId ?? '')
  const holdFromOutside = outsideLinks({ ignored: ignoresOtherProjects, lagCalendar, notes, fileTimes, calendarOf: calOf })
  /** Activities of the projects not imported: their dates hold the work that waits for them. */
  const elsewhere = new Map(projects.filter(p => p !== project).flatMap(p => children(p, 'Activity').map(a => [childText(a, 'ObjectId'), a] as const)))
  const allRels = [...children(root, 'Relationship'), ...projects.flatMap(p => children(p, 'Relationship'))]
  const outgoing = allRels.filter(r => byObjectId.has(childText(r, 'PredecessorActivityObjectId')) && !byObjectId.has(childText(r, 'SuccessorActivityObjectId')))
  if (outgoing.length) ex.add({ severity: 'warning', entity: 'relationship', field: 'Relationship (to other projects)', disposition: 'dropped', count: outgoing.length, examples: outgoing.map(r => `${byObjectId.get(childText(r, 'PredecessorActivityObjectId'))!.activityId} -> ${childText(r, 'SuccessorActivityId') || childText(r, 'SuccessorActivityObjectId')}`), message: 'Relationships to work in other projects are not followed; the activity\'s external late finish is used when the file gives one' })
  const relNodes = [...children(project, 'Relationship'), ...children(root, 'Relationship')]
    .filter(r => byObjectId.has(childText(r, 'SuccessorActivityObjectId')))
  const relFields = new Map<string, number>()
  for (const r of relNodes) {
    const pred = byObjectId.get(childText(r, 'PredecessorActivityObjectId'))
    const succ = byObjectId.get(childText(r, 'SuccessorActivityObjectId'))!
    if (!pred) {
      const other = elsewhere.get(childText(r, 'PredecessorActivityObjectId'))
      const from = childText(other, 'Id') || childText(r, 'PredecessorActivityId') || childText(r, 'PredecessorActivityObjectId')
      const at = (...fields: string[]) => fields.map(f => isoAt(childText(other, f))).find(Boolean) ?? null
      holdFromOutside({
        id: `${from} → ${succ.activityId}`, type: linkTypeOf(r), lagHours: parseFloat(childText(r, 'Lag')) || 0, successor: succ,
        other: other ? {
          calendarId: childText(other, 'CalendarObjectId') || null, start: at('ActualStartDate', 'RemainingEarlyStartDate', 'EarlyStartDate', 'StartDate'),
          finish: at('ActualFinishDate', 'RemainingEarlyFinishDate', 'EarlyFinishDate', 'FinishDate'),
        } : null,
      })
      ex.add({ severity: 'loss', entity: 'relationship', field: 'Relationship', disposition: 'dropped', example: `${from} -> ${succ.activityId}`, message: outsideLinkNote(ignoresOtherProjects) })
      continue
    }
    const rt = childText(r, 'Type').toLowerCase().replace(/[^a-z]/g, '')
    const type = linkTypeOf(r)
    if (rt && !['finishtostart', 'starttostart', 'finishtofinish', 'starttofinish'].includes(rt)) ex.add({ severity: 'warning', entity: 'relationship', field: 'Relationship.Type', disposition: 'converted', example: `${pred.activityId} -> ${succ.activityId} (${childText(r, 'Type')})`, message: 'Unknown relationship type read as finish-to-start' })
    // Lags are hours of the calendar the file's scheduling options name (the predecessor's unless it says otherwise).
    const lagHours = parseFloat(childText(r, 'Lag')) || 0
    const lag = round2(lagHours / (lagCalendarOf(lagCalendar, calOf(pred.calendarId), calOf(succ.calendarId), calOf(null))?.hoursPerDay || 8))
    for (const f of r.children) if (!READ_RELATIONSHIP.has(f.name) && !EMPTYISH.test(f.text.trim())) relFields.set(f.name, (relFields.get(f.name) ?? 0) + 1)
    relationships.push({ id: uuid(), scheduleId, predecessorId: pred.id, successorId: succ.id, type, lag, lagMinutes: minutesOf(lagHours) })
  }
  for (const [f, n] of relFields) ex.add({ severity: 'info', entity: 'relationship', field: `Relationship.${f}`, disposition: 'dropped', count: n, message: `Field not mapped by RunF9; ${ORIGINAL_ONLY.toLowerCase()}` })

  /* ── Resources and assignments (resource analysis; counts for the DCMA resource check) ─ */
  const assignments = [...children(project, 'ResourceAssignment'), ...children(root, 'ResourceAssignment')].filter(r => byObjectId.has(childText(r, 'ActivityObjectId')))
  const resources = p6XmlResourceData(root, project, byObjectId, dataDate)
  const roleOnly = assignments.filter(r => !childText(r, 'ResourceObjectId'))
  if (roleOnly.length) ex.add({ severity: 'info', entity: 'assignment', field: 'ResourceAssignment.RoleObjectId', disposition: 'dropped', count: roleOnly.length, examples: roleOnly.map(r => byObjectId.get(childText(r, 'ActivityObjectId'))!.activityId), message: `Assignments to a role with no resource are not loaded for resource analysis (they count for the DCMA resource check); ${ORIGINAL_ONLY.toLowerCase()}` })
  const curved = assignments.filter(r => childText(r, 'ResourceCurveObjectId'))
  if (curved.length) ex.add({ severity: 'info', entity: 'assignment', field: 'ResourceAssignment.ResourceCurveObjectId', disposition: 'dropped', count: curved.length, examples: curved.map(r => byObjectId.get(childText(r, 'ActivityObjectId'))!.activityId), message: `Resource curves are not modeled; resource analysis spreads each assignment's units evenly over the activity; ${ORIGINAL_ONLY.toLowerCase()}` })
  let resourceCounts: Record<string, number> | undefined
  if (assignments.length || children(project, 'ResourceAssignment').length) {
    resourceCounts = {}
    for (const id of byObjectId.keys()) resourceCounts[id] = 0
    for (const r of assignments) resourceCounts[childText(r, 'ActivityObjectId')]++
  }

  /* ── Baseline (the project's current baseline, when exported with it) ─ */
  const baselines = children(root, 'BaselineProject')
  const baseId = childText(project, 'CurrentBaselineProjectObjectId')
  const base = (baseId && baselines.find(b => childText(b, 'ObjectId') === baseId)) || (baselines.length === 1 && !baseId ? baselines[0] : undefined)
  const embeddedBaseline = base ? baselineOf(base) : null
  if (embeddedBaseline) notes.line('info', `The file carries the P6 project baseline "${embeddedBaseline.name}" (${Object.keys(embeddedBaseline.finishes).length} activities); variance, BEI and missed tasks are measured against it unless an upload of this project is designated as Baseline.`)

  /* ── Everything else in the file ─────────────────────── */
  const tally = new Map<string, { n: number; examples: string[] }>()
  const count = (name: string, node: XNode) => {
    const t = tally.get(name) || { n: 0, examples: [] }
    t.n++
    t.examples.push(childText(node, 'Id') || childText(node, 'Name') || childText(node, 'ObjectId'))
    tally.set(name, t)
  }
  for (const n of root.children) {
    if (READ_ROOT.has(n.name)) continue
    if (n.name === 'BaselineProject' && n === base) continue
    count(n.name, n)
  }
  for (const n of project.children) {
    if (READ_PROJECT.has(n.name) && !['ActivityCodeType', 'ActivityCode', 'UDF', 'ActivityNote', 'ProjectNote'].includes(n.name)) continue
    if (!n.children.length) {
      if (!EMPTYISH.test(n.text.trim())) count(`Project.${n.name}`, n)
      continue
    }
    count(n.name, n)
  }
  for (const [name, t] of tally) {
    const [entity, severity, message] = ROOT_ENTITY[name] ?? (name.startsWith('Project.') ? ['project', 'info', 'Project field not mapped by RunF9'] : ['other', 'info', `Element <${name}> is not used by RunF9`])
    ex.add({ severity, entity, field: name, disposition: 'dropped', count: t.n, examples: t.examples, message: `${message}; ${EV_ONLY.has(name) ? 'the original file is kept with the upload; RunF9\'s exports do not write it' : ORIGINAL_ONLY.toLowerCase()}` })
  }
  const notUsed = Array.from(tally.entries()).filter(([n]) => !n.startsWith('Project.') && !EV_ONLY.has(n))
  if (notUsed.length) notes.line('info', `Not used in RunF9's analysis: ${notUsed.map(([n, t]) => `${n} (${t.n})`).join('; ')}. They are kept in the original file but not in RunF9's exports.`)

  return {
    projectName, dataDate, projectStart, projectFinish, mustFinishBy, projectKey, progressMode,
    activities, relationships, calendars, defaultCalendarId, options, wbsNodes, wbsProject: { code: projectName, name: childText(project, 'Name') || projectName }, projectsInFile, fileTimes, warnings: notes.lines(),
    exceptions: ex.report(),
    sourceType: 'p6_xml', embeddedBaseline, resourceCounts, resources,
  }
}

/** "Start to Start" (any spacing or case) → SS; anything unknown is finish-to-start. */
function linkTypeOf(r: XNode): Relationship['type'] {
  const t = childText(r, 'Type').toLowerCase().replace(/[^a-z]/g, '')
  return t === 'starttostart' ? 'SS' : t === 'finishtofinish' ? 'FF' : t === 'starttofinish' ? 'SF' : 'FS'
}

/** Per-activity baseline dates of a P6 XML BaselineProject (same rule as the XER embedded baseline). */
function baselineOf(base: XNode): EmbeddedBaseline | null {
  const starts: Record<string, string> = {}
  const finishes: Record<string, string> = {}
  for (const t of children(base, 'Activity')) {
    const code = childText(t, 'Id')
    const type = childText(t, 'Type').toLowerCase().replace(/\s+/g, '')
    if (!code || type === 'levelofeffort' || type === 'wbssummary') continue
    const st = isoDatePrefix(childText(t, 'ActualStartDate')) || isoDatePrefix(childText(t, 'PlannedStartDate')) || isoDatePrefix(childText(t, 'EarlyStartDate'))
    const fi = isoDatePrefix(childText(t, 'ActualFinishDate')) || isoDatePrefix(childText(t, 'PlannedFinishDate')) || isoDatePrefix(childText(t, 'EarlyFinishDate'))
    if (st) starts[code] = st
    if (fi) finishes[code] = fi
  }
  if (!Object.keys(finishes).length) return null
  return {
    projectId: childText(base, 'ObjectId'), name: childText(base, 'Id') || childText(base, 'Name') || childText(base, 'ObjectId'),
    dataDate: isoDatePrefix(childText(base, 'DataDate')) || null, starts, finishes,
  }
}

/** Resource assignments per activity ObjectId of the P6 XML's imported project (DCMA resource check). */
export function p6XmlResourceCounts(content: string, opts: { projectId?: string | null } = {}): Record<string, number> | null {
  try {
    return parseP6Xml(content, 'resource-counts', opts).resourceCounts ?? null
  } catch {
    return null
  }
}
