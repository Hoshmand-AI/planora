// The one place a schedule becomes a CPM calculation (CpmInput).
//
// Every recalculation of an uploaded schedule goes through here: the main calculation
// (complete-schedule.ts), DCMA and the standards packs, risk analysis, time impact, windows, edits,
// recovery and leveling. Whatever changes a date (progress mode, start or finish milestone, lag calendar,
// time unit, exact times, the second constraint, resume and external dates, work marked complete without an
// actual finish, rounding) is carried once, so two pages cannot show different finishes for one schedule.
// cpm-input.test.ts fails when a caller runs the CPM without it.

import type { Activity, Relationship } from '@/lib/db'
import {
  CONSTRAINT_TYPES, LAG_CALENDARS, type AnalyzableActivity, type ConstraintType, type CpmActivity, type CpmConstraint, type CpmInput, type CpmLink,
  type CriticalRule, type GeneratedSchedule, type LagCalendar, type ProgressMode, type ScheduleOptions, type WorkCalendar,
} from './types'
import { defaultCalendar } from './calendar'

/* ─── Calculation options ─────────────────────────────── */

/** Stored or parsed options, checked field by field; null when nothing usable is set (whole-day calculation). */
export function scheduleOptionsFrom(raw: unknown): ScheduleOptions | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: ScheduleOptions = {}
  if (r.timeUnit === 'minute' || r.timeUnit === 'day') out.timeUnit = r.timeUnit
  if ((LAG_CALENDARS as readonly unknown[]).includes(r.lagCalendar)) out.lagCalendar = r.lagCalendar as ScheduleOptions['lagCalendar']
  const c = r.criticalRule as Partial<{ kind: string; maxHours: number }> | null | undefined
  if (c?.kind === 'longest_path') out.criticalRule = { kind: 'longest_path' }
  else if (c?.kind === 'float' && Number.isFinite(c.maxHours)) out.criticalRule = { kind: 'float', maxHours: Math.max(0, c.maxHours!) }
  for (const k of ['dataDateAt', 'projectStartAt', 'mustFinishByAt'] as const) if (typeof r[k] === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(r[k])) out[k] = r[k]
  return Object.keys(out).length ? out : null
}

export const isMinutePrecise = (o: ScheduleOptions | null | undefined): boolean => o?.timeUnit === 'minute'

const LAG_CALENDAR_TEXT: Record<LagCalendar, string> = { predecessor: "the predecessor's calendar", successor: "the successor's calendar", project: 'the project default calendar', '24h': 'a 24-hour calendar' }
/** The calendar lags are counted on, in words. */
export const lagCalendarText = (o: ScheduleOptions | null | undefined): string => LAG_CALENDAR_TEXT[o?.lagCalendar ?? 'predecessor']

/** The critical definition in words, for reports and screens. */
export function criticalRuleText(rule: CriticalRule | null | undefined): string {
  if (rule?.kind === 'longest_path') return 'on the longest path to the project finish'
  return rule?.kind === 'float' && rule.maxHours > 0 ? `total float of ${rule.maxHours} ${rule.maxHours === 1 ? 'hour' : 'hours'} or less` : 'total float of 0 or less'
}

/* ─── Values a file leaves open ───────────────────────── */

/**
 * The finish used for work the file marks complete but gives no actual finish (a spreadsheet with only
 * "100%"): the file's own finish when that is before the data date, else the day before the data date.
 */
export function assumedFinishOf(a: { earlyFinish?: string | null; baselineFinish?: string | null }, dataDate: string | null | undefined): string | null {
  const dd = dataDate ? dataDate.slice(0, 10) : null
  const own = (a.earlyFinish ?? a.baselineFinish ?? null)?.slice(0, 10) ?? null
  if (!dd) return own
  return own && own < dd ? own : new Date(Date.parse(dd + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10)
}

/** The whole-day calculation's rounding of a duration, the same for every caller. */
export const wholeDays = (days: number): number => Math.max(0, Math.round(Number(days) || 0))

/** What a value in days changed by, to the hundredth shown: 8.91 − 12.79 is −3.88, not −3.879999999999999. */
export const dayDelta = (before: number, after: number): number => Math.round((after - before) * 100) / 100 || 0

/**
 * Two readings of a duration to compare: to the hundredth of a day when both updates gave minutes, else in whole days,
 * because an upload from before RunF9 kept hours holds rounded ones.
 */
export function comparableDays(before: Pick<Activity, 'durationMinutes'>, after: Pick<Activity, 'durationMinutes'>): (days: number) => number {
  return before.durationMinutes != null && after.durationMinutes != null ? d => Math.round(d * 100) / 100 : Math.round
}

type RemainingFields = Pick<Activity, 'status' | 'activityType' | 'duration' | 'remainingDuration' | 'actualFinish'> & Pick<Activity, 'durationMinutes' | 'remainingMinutes'>
/**
 * Remaining work days the CPM schedules an open activity on (undefined = its original duration): the
 * remaining duration when in progress, and, as P6 does, also for a not-started activity whose remaining
 * duration differs from its original. A remaining of 0 on not-started work is how files without a
 * remaining field arrive, so it means "not given". Whole days, except where the file gave minutes.
 */
export function scheduledRemaining(a: RemainingFields): number | undefined {
  return remainingDays({ ...a, type: a.activityType, remaining: a.remainingDuration }, a.durationMinutes != null || a.remainingMinutes != null)
}
function remainingDays(a: Pick<AnalyzableActivity, 'type' | 'status' | 'duration' | 'remaining' | 'actualStart' | 'actualFinish'>, precise: boolean): number | undefined {
  if (a.type === 'milestone' || a.status === 'complete' || a.actualFinish || a.remaining == null) return undefined
  const days = precise ? (x: number) => Math.max(0, x) : wholeDays
  const r = Number(a.remaining)
  if (a.status === 'in_progress' || (!a.status && a.actualStart)) return days(r)
  return Number.isFinite(r) && r > 0 && days(r) !== days(a.duration) ? days(r) : undefined
}

/** Normalise constraint strings like "Must Start On" / "CS_MSO" to a ConstraintType. */
export function normalizeConstraintType(t: string | null | undefined): ConstraintType | null {
  if (!t) return null
  const raw = t.toUpperCase().trim()
  // P6 XER codes: CS_MSO / CS_MEO are "Start On" / "Finish On", not the mandatory types.
  if (raw === 'CS_MSO') return 'SO'
  if (raw === 'CS_MEO') return 'FO'
  const u = raw.replace(/^CS_/, '')
  if ((CONSTRAINT_TYPES as readonly string[]).includes(u)) return u as ConstraintType
  const words: Record<string, ConstraintType> = {
    // Primavera P6 XER codes (CS_ prefix stripped)
    MANDSTART: 'MSO', MANDFIN: 'MFO', MANDFINISH: 'MFO', MEOA: 'FNET', MEOB: 'FNLT', MSOA: 'SNET', MSOB: 'SNLT', MEO: 'FO',
    'START ON': 'SO', 'FINISH ON': 'FO', 'MANDATORY START': 'MSO', 'MANDATORY FINISH': 'MFO',
    'START ON OR AFTER': 'SNET', 'START ON OR BEFORE': 'SNLT', 'FINISH ON OR AFTER': 'FNET', 'FINISH ON OR BEFORE': 'FNLT',
    'MUST START ON': 'MSO', 'MUST FINISH ON': 'MFO', 'START NO EARLIER THAN': 'SNET', 'START NO LATER THAN': 'SNLT',
    'FINISH NO EARLIER THAN': 'FNET', 'FINISH NO LATER THAN': 'FNLT',
  }
  return words[u] ?? null
}

/** What P6 calls each constraint. */
export const CONSTRAINT_NAMES: Record<string, string> = {
  SNET: 'Start On or After', SNLT: 'Start On or Before', FNET: 'Finish On or After', FNLT: 'Finish On or Before',
  SO: 'Start On', FO: 'Finish On', MSO: 'Mandatory Start', MFO: 'Mandatory Finish',
} satisfies Record<ConstraintType, string>
/** Constraints that can hold a date against the logic. */
export const HARD_CONSTRAINTS: ReadonlySet<string> = new Set<ConstraintType>(['MSO', 'MFO', 'SO', 'FO', 'SNLT', 'FNLT'])

/* ─── Activities and relationships ────────────────────── */

const constraintOf = (type?: string | null, date?: string | null, at?: string | null) => (type ? { type, date: date ?? null, ...(at ? { at } : {}) } : null)

/** What a calculation reads from a stored or parsed activity. */
export type NetworkActivity = Pick<AnalyzableActivity, 'id' | 'code' | 'name' | 'type' | 'duration' | 'remaining' | 'status' | 'calendarId' | 'earlyFinish' | 'baselineFinish' | 'actualStart' | 'actualFinish'
  | 'milestoneKind' | 'constraint' | 'constraint2' | 'durationMinutes' | 'remainingMinutes' | 'actualStartAt' | 'actualFinishAt' | 'resumeDate' | 'externalEarlyStart' | 'externalLateFinish'>

/** A stored activity's calculation fields. Precise fields are left out when the file did not give them. */
export function networkActivityOf(a: Activity): NetworkActivity {
  const second = constraintOf(a.constraint2Type, a.constraint2Date, a.constraint2At)
  return {
    id: a.id, code: a.activityId, name: a.name, type: a.activityType, duration: a.duration, remaining: a.remainingDuration, status: a.status, calendarId: a.calendarId ?? null,
    earlyFinish: a.earlyFinish, baselineFinish: a.baselineFinish, actualStart: a.actualStart, actualFinish: a.actualFinish, milestoneKind: a.milestoneKind ?? null,
    constraint: constraintOf(a.constraintType, a.constraintDate, a.constraintAt),
    ...(second ? { constraint2: second } : {}),
    ...(a.durationMinutes != null ? { durationMinutes: a.durationMinutes } : {}), ...(a.remainingMinutes != null ? { remainingMinutes: a.remainingMinutes } : {}),
    ...(a.actualStartAt ? { actualStartAt: a.actualStartAt } : {}), ...(a.actualFinishAt ? { actualFinishAt: a.actualFinishAt } : {}),
    ...(a.resumeDate ? { resumeDate: a.resumeDate } : {}),
    ...(a.externalEarlyStart ? { externalEarlyStart: a.externalEarlyStart } : {}), ...(a.externalLateFinish ? { externalLateFinish: a.externalLateFinish } : {}),
  }
}

/** A stored relationship as the CPM reads it. */
export const networkLinkOf = (r: Relationship): CpmLink => ({
  from: r.predecessorId, to: r.successorId, type: r.type, lag: r.lag,
  ...(r.lagMinutes != null ? { lagMinutes: r.lagMinutes } : {}), ...(r.lagCalendar ? { lagCalendar: r.lagCalendar } : {}),
})

const cpmConstraint = (k: NetworkActivity['constraint']): CpmConstraint | undefined => {
  const type = normalizeConstraintType(k?.type)
  return type && k!.date ? { type, date: k!.date, ...(k!.at ? { at: k!.at } : {}) } : undefined
}

/**
 * One activity as the CPM schedules it. `assumeFinish: false` keeps work marked complete without an actual
 * finish as the file has it (exports, which invent no dates).
 */
export function cpmActivityOf(a: NetworkActivity, ctx: { minute: boolean; dataDate: string | null | undefined; assumeFinish?: boolean }): CpmActivity {
  const milestone = a.type === 'milestone', { minute } = ctx
  // A milestone needs only one date: with an actual start it is done then. A task never finishes before it started.
  const given = ctx.assumeFinish !== false && a.status === 'complete' && !a.actualFinish && !(milestone && a.actualStart) ? assumedFinishOf(a, ctx.dataDate) : null
  const began = a.actualStart?.slice(0, 10)
  const assumed = given && began && given < began ? began : given
  const second = cpmConstraint(a.constraint2)
  const remaining = remainingDays(a, minute)
  const open = !milestone && a.status !== 'complete' && !a.actualFinish
  return {
    id: a.id, code: a.code, name: a.name,
    duration: milestone ? 0 : minute ? Math.max(0, Number(a.duration) || 0) : wholeDays(a.duration),
    remaining,
    type: milestone ? 'milestone' : 'task',
    milestoneKind: milestone && a.milestoneKind ? a.milestoneKind : undefined,
    calendarId: a.calendarId || undefined,
    constraint: cpmConstraint(a.constraint),
    ...(second ? { constraint2: second } : {}),
    actualStart: a.actualStart ?? assumed ?? a.actualStart, actualFinish: a.actualFinish ?? assumed ?? a.actualFinish,
    ...(minute && !milestone && a.durationMinutes != null ? { durationMinutes: a.durationMinutes } : {}),
    // A remaining of 0 on work not started means the file gave none (see scheduledRemaining).
    ...(minute && open && a.remainingMinutes != null && (a.remainingMinutes > 0 || a.actualStart) ? { remainingMinutes: a.remainingMinutes } : {}),
    ...(a.actualStartAt ? { actualStartAt: a.actualStartAt } : {}), ...(a.actualFinishAt ? { actualFinishAt: a.actualFinishAt } : {}),
    ...(a.resumeDate ? { resumeDate: a.resumeDate } : {}),
    // Work in another project cannot hold back a start that has happened.
    ...(a.externalEarlyStart && !a.actualStart ? { externalEarlyStart: a.externalEarlyStart } : {}), ...(a.externalLateFinish ? { externalLateFinish: a.externalLateFinish } : {}),
  }
}

/* ─── The network ─────────────────────────────────────── */

/** The exact time a stored day carries, when it is still that day (an edit of the day drops the time). */
const exact = (day: string, at: string | null | undefined) => (at && at.slice(0, 10) === day.slice(0, 10) ? at : day)

interface Basis {
  projectStart: string
  dataDate?: string | null
  mustFinishBy?: string | null
  progressMode?: ProgressMode | null
  options?: ScheduleOptions | null
}
/** The dates and options of a calculation, shared by every builder below. */
function basisOf(b: Basis): Pick<CpmInput, 'projectStart' | 'dataDate' | 'mustFinishBy' | 'progressMode' | 'timeUnit' | 'lagCalendar' | 'criticalRule'> {
  const o = b.options, minute = isMinutePrecise(o)
  return {
    projectStart: minute ? exact(b.projectStart, o!.projectStartAt) : b.projectStart,
    dataDate: b.dataDate ? (minute ? exact(b.dataDate, o!.dataDateAt) : b.dataDate) : undefined,
    mustFinishBy: b.mustFinishBy ? (minute ? exact(b.mustFinishBy, o!.mustFinishByAt) : b.mustFinishBy) : undefined,
    progressMode: b.progressMode ?? 'retained',
    ...(minute ? { timeUnit: 'minute' as const } : {}),
    ...(o?.lagCalendar ? { lagCalendar: o.lagCalendar } : {}),
    ...(o?.criticalRule ? { criticalRule: o.criticalRule } : {}),
  }
}

export interface NetworkSource extends Basis {
  /** Summary and level-of-effort activities are left out, as P6 leaves them out of the network */
  activities: NetworkActivity[]
  links: CpmLink[]
  calendars: WorkCalendar[]
  defaultCalendarId?: string | null
  linkFloat?: boolean
}

/** The calculation of a stored or uploaded schedule. */
export function buildCpmInput(src: NetworkSource): CpmInput {
  const calendars = src.calendars.length ? src.calendars : [defaultCalendar()]
  const work = src.activities.filter(a => a.type !== 'summary' && a.type !== 'loe')
  const ids = new Set(work.map(a => a.id))
  const ctx = { minute: isMinutePrecise(src.options), dataDate: src.dataDate }
  return {
    ...basisOf(src),
    activities: work.map(a => cpmActivityOf(a, ctx)),
    links: src.links.filter(l => ids.has(l.from) && ids.has(l.to)),
    calendars, defaultCalendarId: src.defaultCalendarId || calendars[0].id,
    ...(src.linkFloat ? { linkFloat: true } : {}),
  }
}

/** The calculation of a plan or of an upload in plan form (uploaded.ts): risk analysis and leveling. */
export function generatedCpmInput(g: GeneratedSchedule, over: { activities?: CpmActivity[]; mustFinishBy?: string | null } = {}): CpmInput {
  return {
    ...basisOf({ projectStart: g.projectStart, dataDate: g.dataDate, mustFinishBy: over.mustFinishBy, progressMode: g.progressMode, options: g.options }),
    activities: over.activities ?? g.activities, links: g.links, calendars: g.calendars, defaultCalendarId: g.defaultCalendarId,
  }
}

/* ─── Changing a duration ─────────────────────────────── */

/** The same activity with `days` more work, original and remaining; `perDay` = working minutes one of those days takes. */
export function lengthened<A extends CpmActivity>(a: A, days: number, perDay: number): A {
  const more = Math.round(days * perDay)
  return {
    ...a, duration: a.duration + days, ...(a.remaining == null ? {} : { remaining: a.remaining + days }),
    ...(a.durationMinutes == null ? {} : { durationMinutes: a.durationMinutes + more }), ...(a.remainingMinutes == null ? {} : { remainingMinutes: a.remainingMinutes + more }),
  }
}
