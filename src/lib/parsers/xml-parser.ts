// Microsoft Project XML Parser (MSPDI, xmlns http://schemas.microsoft.com/project)

import type { Activity, Relationship } from '@/lib/db'
import type { ConstraintType, ScheduleOptions, WorkCalendar } from '@/lib/planning/types'
import { randomUUID as uuid } from 'crypto'
import { ParsedSchedule, makeActivity, isoDatePrefix, addDaysIso, round2 } from './types'
import { calendarFrom, isoAt, minutesOf, orderWbs, spanHours, spansOf, type Span } from './p6-common'
import { mspResourceData } from './resources'
import { exactLag, resourceCalendars, splitSpanDays, weekPeriods } from './msp-time'
import { ExceptionCollector, type ExceptionEntity, type ExceptionSeverity } from './exceptions'

/** Field id of Text1, which exportMspXml (and many P6→MSP exports) use for the activity code. */
export const MSP_TEXT1_FIELD_ID = '188743731'

const MSP_CONSTRAINTS: Record<string, ConstraintType | 'ALAP' | null> = {
  '0': null, '1': 'ALAP', '2': 'MSO', '3': 'MFO', '4': 'SNET', '5': 'SNLT', '6': 'FNET', '7': 'FNLT',
}
const MSP_LINK_TYPES: Record<string, Relationship['type']> = { '0': 'FF', '1': 'FS', '2': 'SF', '3': 'SS' }

/* ─── tiny XML helpers (no dependency) ─────────────────── */

/** A numeric character reference; one outside Unicode (a damaged or crafted file) is dropped, not thrown. */
const codePoint = (n: number) => (n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '')

function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => codePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** All inner contents of <tag>…</tag> (exact tag name, non-greedy; tags we use are not self-nesting). */
function allBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g')
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) out.push(m[1])
  return out
}

function firstBlock(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`))
  return m ? m[1] : null
}

/** Remove nested child blocks so that tag lookups only see an element's own fields. */
function stripBlocks(xml: string, tags: string[]): string {
  let out = xml
  for (const t of tags) out = out.replace(new RegExp(`<${t}(?:\\s[^>]*)?>[\\s\\S]*?</${t}>`, 'g'), '')
  return out
}

function tagText(xml: string, tag: string): string {
  const b = firstBlock(xml, tag)
  return b === null ? '' : decodeXml(b.trim())
}

/* ─── durations ─────────────────────────────────────────── */

/** MSPDI duration "PT8H30M0S" / "P2DT4H0M0S" / "-PT8H0M0S" → hours (a "D" component counts as one work day). */
/** MS Project duration and lag format codes that mean elapsed (wall-clock) time. */
const ELAPSED_FORMATS = new Set(['4', '6', '8', '10', '12', '36', '38', '40', '42', '44'])
/** A link between two large summaries becomes one link per pair of work tasks: beyond this it is not applied. */
const MAX_SUMMARY_LINKS = 2500

export function mspDurationHours(dur: string, hoursPerDay: number): number {
  if (!dur) return 0
  const m = dur.trim().match(/^(-)?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/)
  if (!m) {
    const n = parseFloat(dur)
    return isNaN(n) ? 0 : n * hoursPerDay
  }
  const [, neg, , , d, h, mi, s] = m
  const hours = (d ? +d * hoursPerDay : 0) + (h ? +h : 0) + (mi ? +mi / 60 : 0) + (s ? +s / 3600 : 0)
  return neg ? -hours : hours
}

/* ─── calendars ─────────────────────────────────────────── */

interface RawCal { uid: string; name: string; base: string; isBase: boolean; block: string }

function timeToMin(t: string): number | null {
  const m = t.match(/(\d{1,2}):(\d{2})/)
  return m ? +m[1] * 60 + +m[2] : null
}

/** A day's WorkingTime periods (ToTime 00:00 = midnight). */
function workingSpans(block: string): Span[] {
  return allBlocks(block, 'WorkingTime').flatMap(wt => {
    const f = timeToMin(tagText(wt, 'FromTime')), t = timeToMin(tagText(wt, 'ToTime'))
    return f === null || t === null ? [] : spansOf(f, t)
  })
}
/** MS Project's standard day, for a work day the file gives no times for. */
const STANDARD_DAY: Span[] = [[480, 720], [780, 1020]]

function expandRange(from: string | null, to: string | null, max = 366): string[] | null {
  if (!from) return []
  const end = to || from
  const out: string[] = []
  let d = from
  while (d <= end) {
    out.push(d)
    if (out.length > max) return null
    d = addDaysIso(d, 1)
  }
  return out
}

function buildCalendars(xml: string, warnings: string[], ex: ExceptionCollector): { calendars: Map<string, WorkCalendar>; baseIds: Set<string> } {
  const calsBlock = firstBlock(xml, 'Calendars') || ''
  const raws: RawCal[] = allBlocks(calsBlock, 'Calendar').map(block => {
    const own = stripBlocks(block, ['WeekDays', 'Exceptions', 'WorkWeeks'])
    return {
      uid: tagText(own, 'UID'),
      name: tagText(own, 'Name'),
      base: tagText(own, 'BaseCalendarUID'),
      isBase: tagText(own, 'IsBaseCalendar') !== '0',
      block,
    }
  })
  const rawById = new Map(raws.map(r => [r.uid, r]))
  const result = new Map<string, WorkCalendar>()

  /** Working periods per weekday and dated exceptions (null = works that day, times not given), a base calendar's included. */
  interface Resolved { week: Span[][]; dated: Map<string, Span[] | null> }
  const resolved = new Map<string, Resolved>()
  const resolve = (r: RawCal, depth = 0): Resolved => {
    const done = resolved.get(r.uid)
    if (done) return done
    const baseRaw = r.base && r.base !== '-1' ? rawById.get(r.base) : undefined
    const base = baseRaw && depth < 10 ? resolve(baseRaw, depth + 1) : undefined
    const week: Span[][] = base ? [...base.week] : [0, 1, 2, 3, 4, 5, 6].map(d => (d >= 1 && d <= 5 ? STANDARD_DAY : []))
    const dated = new Map(base?.dated)

    const addException = (fromS: string, toS: string, times: Span[] | null, label: string) => {
      const days = expandRange(isoDatePrefix(fromS), isoDatePrefix(toS))
      if (days === null) {
        warnings.push(`Calendar "${r.name}": exception "${label}" spans more than a year (recurring?); skipped`)
        ex.add({ severity: 'loss', entity: 'calendar', field: 'Calendar.Exception', disposition: 'dropped', example: `${r.name}: ${label}`, message: 'Calendar exception spanning more than a year was skipped' })
        return
      }
      for (const d of days) dated.set(d, times)
    }
    /** The times of an exception: none when it is off, its own, or null when it works without saying when. */
    const timesOf = (block: string, working: boolean): Span[] | null => { const own = workingSpans(block); return working ? (own.length ? own : null) : [] }

    const weekDays = firstBlock(r.block, 'WeekDays') || ''
    for (const wd of allBlocks(weekDays, 'WeekDay')) {
      const type = tagText(wd, 'DayType')
      const working = tagText(wd, 'DayWorking') === '1'
      if (type === '0') {
        // MSP 2003-style exception inside WeekDays
        const tp = firstBlock(wd, 'TimePeriod') || ''
        addException(tagText(tp, 'FromDate'), tagText(tp, 'ToDate'), timesOf(wd, working), 'exception')
        continue
      }
      const n = parseInt(type, 10)
      if (n >= 1 && n <= 7) week[n - 1] = working ? timesOf(wd, true) ?? STANDARD_DAY : []
    }
    for (const exc of allBlocks(firstBlock(r.block, 'Exceptions') || '', 'Exception')) {
      const tp = firstBlock(exc, 'TimePeriod') || ''
      const own = stripBlocks(exc, ['TimePeriod', 'WorkingTimes'])
      const type = tagText(own, 'Type')
      if (type && type !== '1') {
        warnings.push(`Calendar "${r.name}": recurring exception "${tagText(own, 'Name')}" (type ${type}) not expanded`)
        ex.add({ severity: 'loss', entity: 'calendar', field: 'Calendar.Exception.Type', disposition: 'dropped', example: `${r.name}: ${tagText(own, 'Name')}`, message: 'Recurring calendar exceptions are not expanded; their non-work days are missing' })
        continue
      }
      addException(tagText(tp, 'FromDate'), tagText(tp, 'ToDate'), timesOf(exc, tagText(own, 'DayWorking') === '1'), tagText(own, 'Name'))
    }

    const longest = week.reduce((m, d) => (spanHours(d) > spanHours(m) ? d : m), [] as Span[])
    const usual = (date: string) => { const d = week[new Date(date + 'T00:00:00Z').getUTCDay()]; return d.length ? d : longest.length ? longest : STANDARD_DAY }
    result.set(r.uid, calendarFrom({ id: r.uid, name: r.name || `Calendar ${r.uid}`, week, dated: new Map([...dated].map(([d, t]) => [d, t ?? usual(d)])) }))
    const out = { week, dated }
    resolved.set(r.uid, out)
    return out
  }
  for (const r of raws) resolve(r)
  for (const r of raws) if (r.base && r.base !== '-1' && !rawById.has(r.base)) ex.add({ severity: 'warning', entity: 'calendar', field: 'Calendar.BaseCalendarUID', disposition: 'defaulted', example: r.name || r.uid, message: 'Base calendar not in the file; days the calendar does not define default to Monday–Friday' })
  return { calendars: result, baseIds: new Set(raws.filter(r => r.isBase).map(r => r.uid)) }
}

/* ─── main ──────────────────────────────────────────────── */

/** Task fields the importer reads (anything else carrying data is listed in the exception report). */
const MSP_TASK_READ = new Set(['UID', 'ID', 'Name', 'OutlineLevel', 'IsNull', 'Summary', 'WBS', 'OutlineNumber', 'CalendarUID', 'Duration', 'RemainingDuration', 'PercentComplete',
  'ActualStart', 'ActualFinish', 'TotalSlack', 'FreeSlack', 'Critical', 'ConstraintType', 'ConstraintDate', 'Milestone', 'Start', 'Finish', 'EarlyStart', 'EarlyFinish',
  'LateStart', 'LateFinish', 'Deadline',
  // derived by MS Project from the fields above, or bookkeeping without schedule meaning
  'GUID', 'CreateDate', 'Type', 'DurationFormat', 'ActualDuration', 'Estimated', 'Active', 'Manual', 'ManualStart', 'ManualFinish', 'ManualDuration', 'StartText', 'FinishText',
  'PercentWorkComplete', 'PhysicalPercentComplete', 'StartSlack', 'FinishSlack', 'IgnoreResourceCalendar', 'CalendarName'])
const MSP_EMPTYISH = /^(|0|0\.0+|-1|PT0H0M0S|false)$/i
// Resources and Assignments are not listed here: resource analysis reads them (./resources.ts) and
// earned value reads their costs (./costs.ts). The parts neither uses are reported by
// resourceExceptions below.
const MSP_COLLECTIONS: [string, string, ExceptionEntity, ExceptionSeverity, string][] = [
  ['OutlineCodes', 'OutlineCode', 'code', 'warning', 'Outline code definitions are not modeled'],
  ['WBSMasks', 'WBSMask', 'other', 'info', 'WBS code masks are not modeled'],
  ['Views', 'View', 'other', 'info', 'Views are not imported'],
  ['Filters', 'Filter', 'other', 'info', 'Filters are not imported'],
  ['Groups', 'Group', 'other', 'info', 'Groups are not imported'],
  ['Tables', 'Table', 'other', 'info', 'Tables are not imported'],
  ['Maps', 'Map', 'other', 'info', 'Import/export maps are not imported'],
  ['Reports', 'Report', 'other', 'info', 'Reports are not imported'],
]

/**
 * The parts of <Resources> / <Assignments> that resource analysis and earned value do not use:
 * resource calendars that are not kept (not base calendars and used by no task), cost rate tables and
 * dated rate changes, availability periods, timephased assignment data and work contours.
 */
function resourceExceptions(xml: string, keptCalendars: Set<string>, ex: ExceptionCollector) {
  const resources = allBlocks(firstBlock(xml, 'Resources') || '', 'Resource')
    .map(b => ({ b, own: stripBlocks(b, ['Baseline', 'ExtendedAttribute', 'AvailabilityPeriods', 'Rates', 'TimephasedData', 'WorkingTimes']) }))
    .filter(r => tagText(r.own, 'UID') !== '0' && tagText(r.own, 'IsNull') !== '1')
  const label = (r: { own: string }) => tagText(r.own, 'Name') || tagText(r.own, 'UID')
  const ownCal = resources.filter(r => { const c = tagText(r.own, 'CalendarUID'); return c && c !== '-1' && !keptCalendars.has(c) })
  if (ownCal.length) ex.add({ severity: 'info', entity: 'resource', field: 'Resource.CalendarUID', disposition: 'dropped', count: ownCal.length, examples: ownCal.map(label), message: 'Resource calendars (other than base calendars) are not kept; resource analysis uses the project and activity calendars for these resources' })
  // MS Project writes rate tables A–E for every resource; only tables B–E with a rate, or more than
  // one dated rate in table A, carry anything beyond the costs it already calculated.
  const rated = resources.filter(r => {
    const rates = allBlocks(firstBlock(r.b, 'Rates') || '', 'Rate')
    const priced = (x: string) => ['StandardRate', 'OvertimeRate', 'CostPerUse'].some(f => (parseFloat(tagText(x, f)) || 0) !== 0)
    return rates.filter(x => (tagText(x, 'RateTable') || '0') === '0').length > 1 || rates.some(x => (tagText(x, 'RateTable') || '0') !== '0' && priced(x))
  })
  if (rated.length) ex.add({ severity: 'info', entity: 'resource', field: 'Resource.Rates', disposition: 'dropped', count: rated.length, examples: rated.map(label), message: 'Cost rate tables and dated rate changes are not used; earned value reads the costs MS Project calculated (task and assignment cost fields)' })
  const avail = resources.filter(r => allBlocks(firstBlock(r.b, 'AvailabilityPeriods') || '', 'AvailabilityPeriod').length > 1)
  if (avail.length) ex.add({ severity: 'info', entity: 'resource', field: 'Resource.AvailabilityPeriods', disposition: 'dropped', count: avail.length, examples: avail.map(label), message: 'Availability that changes over time is not modeled; resource analysis uses the resource\'s Max Units' })
  const asg = allBlocks(firstBlock(xml, 'Assignments') || '', 'Assignment').filter(b => tagText(b, 'ResourceUID') !== '-1' && tagText(b, 'ResourceUID') !== '-65535')
  const asgLabel = (b: string) => `Task ${tagText(b, 'TaskUID')} / resource ${tagText(b, 'ResourceUID')}`
  const phased = asg.filter(b => /<TimephasedData[\s>]/.test(b))
  if (phased.length) ex.add({ severity: 'info', entity: 'assignment', field: 'Assignment.TimephasedData', disposition: 'dropped', count: phased.length, examples: phased.map(asgLabel), message: 'Timephased assignment work is not used; resource analysis spreads each assignment\'s work evenly over the activity\'s working days' })
  const contoured = asg.filter(b => { const c = tagText(stripBlocks(b, ['Baseline', 'TimephasedData', 'ExtendedAttribute']), 'WorkContour'); return c !== '' && c !== '0' })
  if (contoured.length) ex.add({ severity: 'info', entity: 'assignment', field: 'Assignment.WorkContour', disposition: 'converted', count: contoured.length, examples: contoured.map(asgLabel), message: 'Work contours are not modeled; the work is spread evenly (flat contour)' })
}

export function parseMSProjectXML(content: string, scheduleId: string): ParsedSchedule {
  const warnings: string[] = []
  const ex = new ExceptionCollector('import', 'ms_xml')
  const xml = content.replace(/^﻿/, '')

  // A collection opened more often than it is closed is a damaged file; reading on would retry from every
  // opener (minutes on a large file), so it is refused here with a plain message.
  for (const t of ['Calendars', 'Tasks', 'Resources', 'Assignments', 'ExtendedAttributes', 'OutlineCodes', 'WBSMasks', 'Views', 'Filters', 'Groups', 'Tables', 'Maps', 'Reports', 'Task', 'PredecessorLink', 'Calendar', 'Resource', 'Assignment']) {
    // Openers with attributes count too (<Task a="1">): each unclosed one would rescan to the end of the file.
    if ((xml.match(new RegExp(`<${t}(?:\\s[^>]*)?(?<!/)>`, 'g'))?.length ?? 0) !== xml.split(`</${t}>`).length - 1) throw new Error(`This MS Project XML file is damaged: a <${t}> section is not closed. Export it again from MS Project (File → Save As → XML).`)
  }

  // Project-level fields only (exclude nested collections that also contain <Name>, <Start>, …)
  const header = stripBlocks(xml, ['Calendars', 'Tasks', 'Resources', 'Assignments', 'ExtendedAttributes', 'OutlineCodes', 'WBSMasks', 'Views', 'Filters', 'Groups', 'Tables', 'Maps', 'Reports'])
  const title = tagText(header, 'Title')
  const fileName = tagText(header, 'Name').replace(/\.(xml|mpp)$/i, '')
  const projectStart = isoDatePrefix(tagText(header, 'StartDate'))
  const projectFinish = isoDatePrefix(tagText(header, 'FinishDate'))
  const dataDate = isoDatePrefix(tagText(header, 'StatusDate')) || isoDatePrefix(tagText(header, 'CurrentDate'))
  // Kept to the minute: the status date and start with their times, lags on the successor's calendar (as MS Project counts them).
  const options: ScheduleOptions = { timeUnit: 'minute', lagCalendar: 'successor' }
  if (isoAt(tagText(header, 'StatusDate'))) options.dataDateAt = isoAt(tagText(header, 'StatusDate'))
  if (isoAt(tagText(header, 'StartDate'))) options.projectStartAt = isoAt(tagText(header, 'StartDate'))
  const minutesPerDay = parseFloat(tagText(header, 'MinutesPerDay'))
  const projectCalUid = tagText(header, 'CalendarUID')

  // Is Text1 used as an activity code?
  const extAttrs = allBlocks(firstBlock(xml, 'ExtendedAttributes') || '', 'ExtendedAttribute')
  const codeFieldIds = new Set<string>()
  const typeFieldIds = new Set<string>()
  for (const ea of extAttrs) {
    const fid = tagText(ea, 'FieldID')
    const alias = tagText(ea, 'Alias')
    if (/\b(activity\s*type|task\s*type)\b/i.test(alias)) typeFieldIds.add(fid)
    else if (/\b(activity\s*id|activity\s*code|task\s*code|code)\b/i.test(alias)) codeFieldIds.add(fid)
  }
  const fieldLabel = new Map(extAttrs.map(ea => [tagText(ea, 'FieldID'), tagText(ea, 'Alias') || tagText(ea, 'FieldName') || tagText(ea, 'FieldID')]))
  // Project-level collections RunF9 does not model.
  for (const [coll, item, entity, severity, message] of MSP_COLLECTIONS) {
    const items = allBlocks(firstBlock(xml, coll) || '', item)
      .filter(b => !(item === 'Resource' && tagText(b, 'UID') === '0') && !(item === 'Assignment' && tagText(b, 'ResourceUID') === '-1'))
    if (items.length) ex.add({ severity, entity, field: coll, disposition: 'dropped', count: items.length, examples: items.map(b => tagText(b, 'Name') || tagText(b, 'Alias') || tagText(b, 'UID')), message })
  }
  const unusedAttrs = extAttrs.filter(ea => !codeFieldIds.has(tagText(ea, 'FieldID')) && !typeFieldIds.has(tagText(ea, 'FieldID')))
  if (unusedAttrs.length) ex.add({ severity: 'warning', entity: 'udf', field: 'ExtendedAttributes', disposition: 'dropped', count: unusedAttrs.length, examples: unusedAttrs.map(ea => tagText(ea, 'Alias') || tagText(ea, 'FieldName') || tagText(ea, 'FieldID')), message: 'Custom field definitions (other than the activity ID and activity type fields) are not modeled' })

  const { calendars: calMap, baseIds } = buildCalendars(xml, warnings, ex)
  const defaultCalendarId = projectCalUid && calMap.has(projectCalUid) ? projectCalUid : calMap.size ? Array.from(calMap.keys())[0] : null
  const defaultHpd = minutesPerDay > 0 ? minutesPerDay / 60 : (defaultCalendarId ? calMap.get(defaultCalendarId)!.hoursPerDay : 8)

  // One "day" in MS Project is the project's minutes per day, whatever hours the project calendar works.
  if (defaultCalendarId) calMap.set(defaultCalendarId, { ...calMap.get(defaultCalendarId)!, hoursPerDay: defaultHpd })

  const tasksBlock = firstBlock(xml, 'Tasks') || ''
  const taskBlocks = allBlocks(tasksBlock, 'Task')
  const activities: Activity[] = []
  const byUid = new Map<string, Activity>()
  const hpdByUid = new Map<string, number>()
  let projectSummaryName = ''
  const outlineStack: string[] = []
  // The summary tasks above the current row (UIDs), and the work tasks under each summary: a link drawn
  // to or from a summary in MS Project applies to the work under it.
  const summaryUidStack: string[] = []
  const workUnder = new Map<string, string[]>()
  const rowKeyed: Activity[] = []
  let inactive = 0
  const wbsNodes: Parameters<typeof orderWbs>[0] = []
  const fileTimes: NonNullable<ParsedSchedule['fileTimes']> = {}
  const pendingLinks: { succUid: string; block: string }[] = []
  const deadlines: { a: Activity; date: string; at: string | null }[] = []
  const weeks = weekPeriods(xml), resourceCals = resourceCalendars(xml)
  /** Not-started manual tasks held at their date, and split tasks imported over their whole span. */
  const manual: Activity[] = [], undatedManual: string[] = [], splits: string[] = []
  /** Durations as MS Project has them, where the imported one differs (a percentage lag is a share of this one) */
  const workMinutes = new Map<string, number>()

  for (const block of taskBlocks) {
    const own = stripBlocks(block, ['PredecessorLink', 'ExtendedAttribute', 'Baseline', 'TimephasedData'])
    const uid = tagText(own, 'UID')
    const name = tagText(own, 'Name')
    const outlineLevel = tagText(own, 'OutlineLevel')
    if (tagText(own, 'IsNull') === '1') { ex.add({ severity: 'info', entity: 'activity', field: 'Task.IsNull', disposition: 'dropped', example: `UID ${uid}`, message: 'Blank (null) task rows are skipped' }); continue }
    if (uid === '0' || outlineLevel === '0') { projectSummaryName = name; continue } // project summary task
    if (!name) { ex.add({ severity: 'loss', entity: 'activity', field: 'Task.Name', disposition: 'dropped', example: `UID ${uid}`, message: 'Task without a name was skipped' }); continue }

    // An inactive task stays in the MS Project file for the record but is not part of the schedule.
    if (tagText(own, 'Active') === '0') { inactive++; ex.add({ severity: 'warning', entity: 'activity', field: 'Task.Active', disposition: 'dropped', example: name, message: 'Inactive task left out (MS Project does not schedule it)' }); continue }

    const isSummary = tagText(own, 'Summary') === '1'
    // Outline: a work task belongs to the nearest summary above it; its WBS is that summary's path
    // ("1.2 Foundations", like the P6 parser's WBS path) so the hierarchy can be rebuilt on export.
    // A real outline is a few levels deep; a huge number in a damaged file must not size the stack.
    const level = Math.min(parseInt(outlineLevel, 10), 64)
    const ownWbs = tagText(own, 'WBS') || tagText(own, 'OutlineNumber')
    let parentWbs = ''
    if (level > 0) {
      outlineStack.length = Math.min(outlineStack.length, level - 1)
      summaryUidStack.length = Math.min(summaryUidStack.length, level - 1)
      for (let k = outlineStack.length - 1; k >= 0 && !parentWbs; k--) parentWbs = outlineStack[k] || ''
      if (isSummary) {
        while (outlineStack.length < level - 1) outlineStack.push('')
        outlineStack.push(ownWbs ? `${ownWbs} ${name}` : '')
        wbsNodes.push({ id: uid, parentId: [...summaryUidStack].reverse().find(Boolean) ?? null, code: ownWbs || uid, name, seq: wbsNodes.length })
        while (summaryUidStack.length < level - 1) summaryUidStack.push('')
        summaryUidStack.push(uid)
        if (!workUnder.has(uid)) workUnder.set(uid, [])
      } else {
        for (const s of summaryUidStack) if (s) workUnder.get(s)?.push(uid)
      }
    }
    const calUidRaw = tagText(own, 'CalendarUID')
    const hasOwnCal = !!calUidRaw && calUidRaw !== '-1' && calMap.has(calUidRaw)
    if (calUidRaw && calUidRaw !== '-1' && !calMap.has(calUidRaw)) {
      warnings.push(`Task "${name}": calendar UID ${calUidRaw} not found; using project calendar`)
      ex.add({ severity: 'warning', entity: 'calendar', field: 'Task.CalendarUID', disposition: 'defaulted', example: name, message: 'Task calendar not in the file; the project calendar was used' })
    }
    const calendarId = hasOwnCal ? calUidRaw : defaultCalendarId
    const hpd = hasOwnCal ? calMap.get(calUidRaw)!.hoursPerDay : defaultHpd
    const days = (d: string) => round2(mspDurationHours(d, hpd) / hpd)
    // Slack values are integers in tenths of minutes
    const slack = (v: string) => (v === '' ? null : round2(parseFloat(v) / (600 * hpd)))

    // Elapsed durations ("30 edays": a cure, a lead time) are wall-clock time, not working time.
    const elapsedDuration = ELAPSED_FORMATS.has(tagText(own, 'DurationFormat'))
    let duration = days(tagText(own, 'Duration'))
    if (elapsedDuration && duration > 0) {
      const calendarDays = mspDurationHours(tagText(own, 'Duration'), 24) / 24
      duration = Math.max(1, Math.round((calendarDays * 5) / 7))
      ex.add({ severity: 'warning', entity: 'activity', field: 'Task.DurationFormat (elapsed)', disposition: 'converted', example: name, message: 'Elapsed duration converted to work days (five per seven calendar days)' })
    }
    const remTxt = tagText(own, 'RemainingDuration')
    const pct = parseFloat(tagText(own, 'PercentComplete') || '0') || 0
    const actualStart = isoDatePrefix(tagText(own, 'ActualStart'))
    const actualFinish = isoDatePrefix(tagText(own, 'ActualFinish'))
    let status: Activity['status'] = 'not_started'
    if (pct >= 100 || actualFinish) status = 'complete'
    else if (pct > 0 || actualStart) status = 'in_progress'

    const tf = slack(tagText(own, 'TotalSlack'))
    const ff = slack(tagText(own, 'FreeSlack'))
    const critTxt = tagText(own, 'Critical')
    const isCritical = critTxt !== '' ? critTxt === '1' : tf !== null && tf <= 0 && status !== 'complete'

    let constraintType: ConstraintType | null = null
    let constraintDate: string | null = null
    const cCode = tagText(own, 'ConstraintType')
    const mapped = MSP_CONSTRAINTS[cCode]
    if (mapped === 'ALAP') {
      warnings.push(`Task "${name}": As Late As Possible constraint is not modeled; ignored`)
      ex.add({ severity: 'loss', entity: 'constraint', field: 'Task.ConstraintType=1 (ALAP)', disposition: 'dropped', example: name, message: 'As Late As Possible is not modeled; the task is scheduled as soon as possible' })
    } else if (mapped) {
      constraintDate = isoDatePrefix(tagText(own, 'ConstraintDate'))
      if (constraintDate) constraintType = mapped
      else {
        warnings.push(`Task "${name}": constraint ${mapped} has no ConstraintDate; ignored`)
        ex.add({ severity: 'loss', entity: 'constraint', field: 'Task.ConstraintDate', disposition: 'dropped', example: name, message: 'Constraint without a date was ignored' })
      }
    } else if (cCode && !(cCode in MSP_CONSTRAINTS)) {
      ex.add({ severity: 'loss', entity: 'constraint', field: 'Task.ConstraintType', disposition: 'dropped', example: `${name} (${cCode})`, message: 'Unrecognized constraint type was ignored' })
    }

    // A manually scheduled task stays where the scheduler put it, whatever its links say. Started and finished
    // ones have actual dates; the others are held by a Start On or After constraint at that date.
    const isManual = tagText(own, 'Manual') === '1' && !isSummary && status === 'not_started'
    const heldAt = isManual ? isoDatePrefix(tagText(own, 'ManualStart')) || isoDatePrefix(tagText(own, 'Start')) : null
    const holds = isManual && !constraintType && !!heldAt
    if (holds) { constraintType = 'SNET'; constraintDate = heldAt }
    if (isManual && !constraintType) undatedManual.push(name)

    let code = ''
    let loe = false
    for (const ea of allBlocks(block, 'ExtendedAttribute')) {
      const fid = tagText(ea, 'FieldID')
      if (!codeFieldIds.has(fid) && !typeFieldIds.has(fid) && tagText(ea, 'Value') !== '') ex.add({ severity: 'warning', entity: 'udf', field: `Task.ExtendedAttribute[${fieldLabel.get(fid) || fid}]`, disposition: 'dropped', example: name, message: 'Custom field value not modeled' })
      if (!code && codeFieldIds.has(fid)) code = tagText(ea, 'Value')
      // A P6 level-of-effort activity exported to MS Project (which has no LOE type) is named in an "Activity Type" text field.
      if (typeFieldIds.has(fid) && /^\s*(level\s*of\s*effort|loe)\s*$/i.test(tagText(ea, 'Value'))) loe = true
    }
    const idTxt = tagText(own, 'ID') || uid

    let baselineStart: string | null = null
    let baselineFinish: string | null = null
    for (const bl of allBlocks(block, 'Baseline')) {
      const num = tagText(bl, 'Number')
      if (num === '0') {
        baselineStart = isoDatePrefix(tagText(bl, 'Start'))
        baselineFinish = isoDatePrefix(tagText(bl, 'Finish'))
      } else ex.add({ severity: 'warning', entity: 'baseline', field: `Task.Baseline[${num || '?'}]`, disposition: 'dropped', example: name, message: 'Only Baseline (0) is imported; other saved baselines are not' })
    }
    const timephased = allBlocks(block, 'TimephasedData').length
    if (timephased) ex.add({ severity: 'info', entity: 'other', field: 'Task.TimephasedData', disposition: 'dropped', count: timephased, example: name, message: 'Timephased data is not imported' })
    for (const oc of allBlocks(block, 'OutlineCode')) if (tagText(oc, 'ValueID') || tagText(oc, 'Value')) ex.add({ severity: 'warning', entity: 'code', field: 'Task.OutlineCode', disposition: 'dropped', example: name, message: 'Outline code values are not modeled' })
    // Simple fields RunF9 does not read that carry data.
    const simple = /<([A-Za-z][\w]*)>([^<]*)<\/\1>/g
    let fm: RegExpExecArray | null
    const ownFlat = stripBlocks(own, ['OutlineCode', 'TimephasedData'])
    while ((fm = simple.exec(ownFlat)) !== null) {
      if (MSP_TASK_READ.has(fm[1]) || MSP_EMPTYISH.test(fm[2].trim())) continue
      const entity: ExceptionEntity = /Work|Cost|Overtime|BCWS|BCWP|ACWP|CV|SV|VAC|EAC|Fixed/.test(fm[1]) ? 'assignment' : fm[1] === 'Notes' || fm[1] === 'Hyperlink' || fm[1] === 'HyperlinkAddress' ? 'other' : 'activity'
      ex.add({ severity: 'info', entity, field: `Task.${fm[1]}`, disposition: 'dropped', example: name, message: 'Field not mapped by RunF9; the original file is kept with the upload' })
    }

    const isMilestone = tagText(own, 'Milestone') === '1'
    let split: { minutes: number } | null = null
    // A split task: more working time from start to finish than its duration. Its span keeps its dates and its successors'.
    if (!isSummary && !isMilestone && !loe && !elapsedDuration && status === 'not_started' && duration > 0 && calendarId && calMap.has(calendarId)) {
      const uids = [calendarId, ...(tagText(own, 'IgnoreResourceCalendar') === '1' ? [] : resourceCals.get(uid) ?? [])].filter(c => calMap.has(c))
      const span = splitSpanDays(tagText(own, 'Start'), tagText(own, 'Finish'), mspDurationHours(tagText(own, 'Duration'), hpd), uids.map(c => ({ cal: calMap.get(c)!, week: weeks.get(c) })))
      if (span && span.days > duration && !(remTxt && days(remTxt) !== duration)) {
        if (span.clear) {
          splits.push(`${name} (${duration} work days over ${span.days})`)
          workMinutes.set(uid, minutesOf(mspDurationHours(tagText(own, 'Duration'), hpd)) ?? 0)
          duration = span.days
          split = span
        } else ex.add({ severity: 'warning', entity: 'activity', field: 'Task.Finish', disposition: 'converted', example: `${name} (${duration} work days, ${span.days} from start to finish)`, message: 'The task finishes about a day later in MS Project than its duration gives (a short split, or a day off not in the file); the duration was kept' })
      }
    }
    // Start vs finish milestone (P6 TT_Mile / TT_FinMile) from its time of day: at or before the
    // calendar's first working time, or as work resumes after a break = start milestone; at or after its
    // last, or as work breaks off = finish milestone.
    let milestoneKind: Activity['milestoneKind'] = null
    if (isMilestone) {
      const t = timeToMin((tagText(own, 'Start').split('T')[1] || ''))
      const wt = (calendarId ? calMap.get(calendarId)?.workTimes : undefined) || [{ from: '08:00', to: '17:00' }]
      const dayStart = timeToMin(wt[0].from) ?? 480, dayEnd = timeToMin(wt[wt.length - 1].to) ?? 1020
      if (t !== null) milestoneKind = t <= dayStart || wt.some(p => timeToMin(p.from) === t) ? 'start' : t >= dayEnd || wt.some(p => timeToMin(p.to) === t) ? 'finish' : null
    }
    // MS Project Deadline: a target finish. Kept as the activity's finish constraint (or the project's
    // required finish on an end activity) once the links are known.
    const deadline = isoDatePrefix(tagText(own, 'Deadline'))
    const a = makeActivity(scheduleId, {
      activityId: code || `A${idTxt}`,
      name,
      wbs: isSummary ? ownWbs : parentWbs || ownWbs,
      duration,
      remainingDuration: split ? duration : remTxt ? (elapsedDuration ? Math.min(duration, Math.round((mspDurationHours(remTxt, 24) / 24 * 5) / 7)) : days(remTxt)) : status === 'complete' ? 0 : duration,
      // An elapsed duration is approximated in work days above, so it has no exact minutes.
      durationMinutes: split ? split.minutes : elapsedDuration ? null : minutesOf(mspDurationHours(tagText(own, 'Duration'), hpd)),
      remainingMinutes: split ? split.minutes : elapsedDuration ? null : remTxt ? minutesOf(mspDurationHours(remTxt, hpd)) : status === 'complete' ? 0 : minutesOf(mspDurationHours(tagText(own, 'Duration'), hpd)),
      percentComplete: pct,
      earlyStart: isoDatePrefix(tagText(own, 'EarlyStart')) || isoDatePrefix(tagText(own, 'Start')),
      earlyFinish: isoDatePrefix(tagText(own, 'EarlyFinish')) || isoDatePrefix(tagText(own, 'Finish')),
      lateStart: isoDatePrefix(tagText(own, 'LateStart')),
      lateFinish: isoDatePrefix(tagText(own, 'LateFinish')),
      actualStart,
      actualFinish,
      actualStartAt: isoAt(tagText(own, 'ActualStart')),
      actualFinishAt: isoAt(tagText(own, 'ActualFinish')),
      baselineStart,
      baselineFinish,
      totalFloat: tf ?? 0,
      freeFloat: ff ?? 0,
      isCritical: isSummary || loe ? false : isCritical,
      status,
      activityType: isSummary ? 'summary' : isMilestone ? 'milestone' : loe ? 'loe' : 'task',
      milestoneKind,
      calendarId,
      constraintType,
      constraintDate: constraintType ? constraintDate : null,
      constraintAt: holds ? isoAt(tagText(own, 'ManualStart')) || isoAt(tagText(own, 'Start')) : constraintType ? isoAt(tagText(own, 'ConstraintDate')) : null,
      wbsId: isSummary ? (wbsNodes.at(-1)?.id === uid ? uid : null) : level > 0 ? [...summaryUidStack].reverse().find(Boolean) ?? null : null,
      sourceId: uid,
    })
    fileTimes[a.id] = {
      earlyStart: isoAt(tagText(own, 'EarlyStart')) || isoAt(tagText(own, 'Start')), earlyFinish: isoAt(tagText(own, 'EarlyFinish')) || isoAt(tagText(own, 'Finish')),
      lateStart: isoAt(tagText(own, 'LateStart')), lateFinish: isoAt(tagText(own, 'LateFinish')), totalFloat: tf,
    }
    activities.push(a)
    if (!code) rowKeyed.push(a)
    if (holds) manual.push(a)
    if (deadline && !isSummary) deadlines.push({ a, date: deadline, at: isoAt(tagText(own, 'Deadline')) })
    byUid.set(uid, a)
    hpdByUid.set(uid, hpd)
    for (const link of allBlocks(block, 'PredecessorLink')) pendingLinks.push({ succUid: uid, block: link })
  }

  // A row number can equal another task's own code (row 1010 and activity A1010): the row then takes its Unique ID too.
  const fromRow = new Set(rowKeyed), ownCodes = new Set(activities.filter(a => !fromRow.has(a)).map(a => a.activityId))
  for (const a of rowKeyed) if (ownCodes.has(a.activityId)) a.activityId += `-U${a.sourceId}`
  const idKeyed = rowKeyed.length
  // Without an activity code of their own, tasks are known by their MS Project row ID, which renumbers when rows are
  // inserted or deleted. Say so: comparing two updates then matches by row, not by task.
  if (idKeyed > 0) ex.add({ severity: 'warning', entity: 'activity', field: 'Task.ID', disposition: 'defaulted', count: idKeyed, message: 'Tasks without a code of their own are identified by their MS Project row number. When rows are renumbered between updates, RunF9 keeps each task on its earlier ID using the Unique ID in the file' })
  if (inactive > 0) warnings.push(`${inactive} inactive task${inactive === 1 ? ' was' : 's were'} left out (MS Project does not schedule inactive tasks)`)
  if (splits.length) {
    warnings.push(`${splits.length} split task${splits.length === 1 ? ' was' : 's were'} imported as one task over the whole span, so ${splits.length === 1 ? 'its dates and its' : 'their dates and their'} successors hold: ${splits.slice(0, 5).join(', ')}${splits.length > 5 ? ', …' : ''}`)
    ex.add({ severity: 'warning', entity: 'activity', lead: true, field: 'Split tasks', disposition: 'converted', count: splits.length, examples: splits, message: 'The task has more working time between its start and finish than its duration (a split, or time off not in the file). It was imported with the whole span as its duration' })
  }
  const relationships: Relationship[] = []
  const convertedLags: string[] = []
  let summaryLinks = 0
  for (const { succUid, block } of pendingLinks) {
    const predUid = tagText(block, 'PredecessorUID')
    const pred = byUid.get(predUid)
    const succ = byUid.get(succUid)
    if (!pred || !succ) {
      warnings.push(`Predecessor UID ${predUid} of task UID ${succUid} not found${tagText(block, 'CrossProject') === '1' ? ' (cross-project link)' : ''}; skipped`)
      ex.add({ severity: 'loss', entity: 'relationship', field: 'PredecessorLink', disposition: 'dropped', example: `UID ${predUid} -> UID ${succUid}`, message: 'Link to a task not in the file (cross-project or summary) was skipped' })
      continue
    }
    if (!(tagText(block, 'Type') in MSP_LINK_TYPES) && tagText(block, 'Type') !== '') ex.add({ severity: 'warning', entity: 'relationship', field: 'PredecessorLink.Type', disposition: 'converted', example: `${pred.activityId} -> ${succ.activityId}`, message: 'Unknown link type read as finish-to-start' })
    const type = MSP_LINK_TYPES[tagText(block, 'Type')] ?? 'FS'
    const lagRaw = parseFloat(tagText(block, 'LinkLag') || '0') || 0
    const fmt = tagText(block, 'LagFormat')
    /** The lag after `p`: elapsed lags run around the clock, percentage lags are a share of the predecessor's duration. */
    const lagAfter = (p: Activity): Pick<Relationship, 'lag' | 'lagMinutes' | 'lagCalendar'> => {
      const predHpd = (p.calendarId ? calMap.get(p.calendarId)?.hoursPerDay : undefined) ?? defaultHpd
      const c = lagRaw ? exactLag(lagRaw, fmt, ELAPSED_FORMATS.has(fmt), workMinutes.get(p.sourceId ?? '') ?? p.durationMinutes ?? Math.round(p.duration * predHpd * 60), predHpd) : null
      if (!c) return { lag: round2(lagRaw / (600 * (hpdByUid.get(succUid) ?? defaultHpd))), lagMinutes: Math.round(lagRaw / 10) }
      if (c.percent) {
        const link = `${p.activityId} -> ${succ.activityId}: ${c.percent}`
        convertedLags.push(link)
        ex.add({ severity: 'warning', entity: 'relationship', field: 'PredecessorLink.LagFormat (percent)', disposition: 'converted', example: link, message: 'Percentage lag converted to a fixed lag, that share of the predecessor\'s duration' })
      }
      return { lag: c.lag, lagMinutes: c.minutes, ...(c.elapsed ? { lagCalendar: '24h' as const } : {}) }
    }
    // A link on a summary task applies to the work under it (summaries themselves are not scheduled).
    const leaves = (uid: string, a: Activity) => (a.activityType === 'summary' ? (workUnder.get(uid) ?? []).map(u => byUid.get(u)).filter((x): x is Activity => !!x && x.activityType !== 'summary') : [a])
    const preds = leaves(predUid, pred), succs = leaves(succUid, succ)
    if (pred.activityType === 'summary' || succ.activityType === 'summary') {
      if (!preds.length || !succs.length || preds.length * succs.length > MAX_SUMMARY_LINKS) {
        warnings.push(`Link ${pred.activityId} → ${succ.activityId} is on a summary task and could not be applied to the work under it; skipped`)
        ex.add({ severity: 'loss', entity: 'relationship', field: 'PredecessorLink (summary task)', disposition: 'dropped', example: `${pred.activityId} -> ${succ.activityId}`, message: 'Link on a summary task could not be applied to its work tasks' })
        continue
      }
      summaryLinks++
      ex.add({ severity: 'warning', entity: 'relationship', field: 'PredecessorLink (summary task)', disposition: 'converted', example: `${pred.activityId} -> ${succ.activityId}`, message: 'Link on a summary task applied to each work task under it' })
    }
    for (const p of preds) {
      const lag = lagAfter(p)
      for (const q of succs) if (p !== q) relationships.push({ id: uuid(), scheduleId, predecessorId: p.id, successorId: q.id, type, ...lag })
    }
  }
  if (convertedLags.length) warnings.push(`${convertedLags.length} percentage lag${convertedLags.length === 1 ? ' was' : 's were'} converted to a fixed lag: ${convertedLags.slice(0, 5).join('; ')}${convertedLags.length > 5 ? '; …' : ''}`)
  if (manual.length) {
    // MS Project lets a manual task start before its links allow. A start constraint cannot do that, so say which.
    const byId = new Map(activities.map(a => [a.id, a]))
    const held = new Set(manual.map(a => a.id))
    const early = new Set<string>()
    for (const r of relationships) {
      if (!held.has(r.successorId) || r.lag < 0) continue
      const p = byId.get(r.predecessorId)!, q = byId.get(r.successorId)!
      const bound = r.type === 'FS' ? p.actualFinish ?? p.earlyFinish : r.type === 'SS' ? p.actualStart ?? p.earlyStart : null
      if (bound && q.constraintDate && bound > q.constraintDate) early.add(q.activityId)
    }
    const names = (list: string[]) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}`
    warnings.push(`${manual.length} manually scheduled task${manual.length === 1 ? ' was' : 's were'} given a Start On or After constraint at the date set in MS Project: ${names(manual.map(a => a.name))}`)
    ex.add({ severity: 'warning', entity: 'constraint', field: 'Task.Manual', disposition: 'converted', count: manual.length, examples: manual.map(a => `${a.activityId} ${a.name}`), message: 'Manually scheduled task: held at its date by a Start On or After constraint' })
    if (early.size) {
      warnings.push(`${early.size} of them start${early.size === 1 ? 's' : ''} before ${early.size === 1 ? 'its' : 'their'} logic allows in MS Project (${names([...early])}). RunF9 follows the logic, so ${early.size === 1 ? 'it moves' : 'they move'} later.`)
      ex.add({ severity: 'warning', entity: 'activity', field: 'Task.Manual (before its logic)', disposition: 'converted', count: early.size, examples: [...early], message: 'The task starts before its predecessors allow, which MS Project permits for manual tasks; RunF9 follows the logic' })
    }
  }
  if (undatedManual.length) ex.add({ severity: 'warning', entity: 'activity', field: 'Task.Manual (no date)', disposition: 'dropped', count: undatedManual.length, examples: undatedManual, message: 'Manually scheduled task without a date: it is scheduled from its logic' })
  if (summaryLinks > 0) warnings.push(`${summaryLinks} link${summaryLinks === 1 ? '' : 's'} on summary tasks ${summaryLinks === 1 ? 'was' : 'were'} applied to the work tasks under them`)

  // Deadlines: an end activity's (nothing follows it) is the project's required finish (RunF9's own
  // export writes the required finish there, as P6 Must Finish By); any other activity's becomes its
  // Finish On or Before constraint unless it already has a constraint, which it keeps.
  const hasSucc = new Set(relationships.map(r => r.predecessorId))
  let mustFinishBy: string | null = null
  for (const { a, date, at } of deadlines) {
    if (!hasSucc.has(a.id)) {
      if (!mustFinishBy || date > mustFinishBy) { mustFinishBy = date; options.mustFinishByAt = at }
      ex.add({ severity: 'info', entity: 'project', field: 'Task.Deadline', disposition: 'converted', example: a.activityId, message: 'Deadline on an end task read as the project\'s required finish (Must Finish By)' })
    } else if (!a.constraintType) {
      a.constraintType = 'FNLT'; a.constraintDate = date; a.constraintAt = at
      ex.add({ severity: 'info', entity: 'constraint', field: 'Task.Deadline', disposition: 'converted', example: a.activityId, message: 'Deadline read as a Finish On or Before constraint' })
    } else if (a.constraintType !== 'MSO' && a.constraintType !== 'MFO') {
      a.constraint2Type = 'FNLT'; a.constraint2Date = date; a.constraint2At = at
      ex.add({ severity: 'info', entity: 'constraint', field: 'Task.Deadline (second constraint)', disposition: 'converted', example: a.activityId, message: 'Deadline on a task that has a constraint read as a second, Finish On or Before constraint' })
    } else ex.add({ severity: 'warning', entity: 'constraint', field: 'Task.Deadline', disposition: 'dropped', example: a.activityId, message: 'Deadline on a task held by a Must Start On or Must Finish On constraint is not kept (the constraint is)' })
  }

  // base calendars plus any (resource) calendar a task actually uses
  const calendars = Array.from(calMap.values()).filter(c => baseIds.has(c.id) || c.id === defaultCalendarId || activities.some(a => a.calendarId === c.id))
  resourceExceptions(xml, new Set(calendars.map(c => c.id)), ex)

  return {
    rowIds: rowKeyed.map(a => a.activityId),
    projectName: title || projectSummaryName || fileName || 'Imported Schedule',
    mustFinishBy,
    dataDate,
    projectStart,
    projectFinish,
    projectKey: title || projectSummaryName || fileName || null,
    activities,
    relationships,
    calendars,
    defaultCalendarId,
    options,
    wbsNodes: orderWbs(wbsNodes),
    fileTimes,
    warnings,
    exceptions: ex.report(),
    sourceType: 'ms_xml',
    resources: mspResourceData(xml, byUid, defaultHpd),
  }
}
