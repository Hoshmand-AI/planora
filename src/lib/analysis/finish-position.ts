// Where the project stands against its finish, from one source. Every screen, email and report that shows a forecast
// finish, a required date or a number of days takes them from here, so a date from one activity is never printed
// beside a day count from another (the project's last activity beside the lateness of Substantial Completion).
//
// The baseline, the variance and the trend are measured on the contract milestone (finish-milestone.ts, or the one a
// scheduler chose). A required date is measured on what must meet it: the milestone's own date (its constraint, or one
// typed in RunF9) on the milestone, a P6 Must Finish By on the last activity, because in P6 it is the project's late
// finish. When the milestone has its own date and the file's Must Finish By is missed too, `projectMissed` carries that
// second miss, so "ahead" is never said without it. `lead` is the date to show first, the one the days late are counted on; when the milestone and the last
// activity finish on different days, `beside` is the other one, and both are named. Pure.

import type { Activity } from '@/lib/db'
import type { ScheduleAnalysis } from './schedule-analysis'
import { fmtDate } from '@/lib/format'
import { contractTarget, MUST_FINISH } from '@/lib/planning/contract-target'

export interface NamedActivity { code: string; name: string }

export interface FinishDate {
  /** null = no milestone was found: the project finish */
  activity: NamedActivity | null
  date: string
  /** An actual date, not a forecast */
  finished: boolean
  /** It is the last activity's date, not the contract milestone's */
  last: boolean
}

export interface ProjectMissed { date: string; source: string; days: number; finish: FinishDate }

export interface FinishPosition {
  /** The date held against the required date, shown first everywhere; null when nothing was calculated */
  lead: FinishDate | null
  /** The other date, when the milestone and the last activity finish on different days */
  beside: FinishDate | null
  /** The contract milestone: what the baseline, the variance and the trend are measured on; null = the project's last activity */
  measured: (NamedActivity & { id: string; designated: boolean }) | null
  /** Forecast (or actual) finish of `measured` */
  forecast: string | null
  /** The measured milestone has an actual finish */
  finished: boolean
  /** Finish of the last activity in the schedule, and which one it is (unknown for analyses stored before it was kept) */
  projectFinish: string | null
  lastActivity: NamedActivity | null
  /** The last activity finishes on another day than the measured milestone, so the two must be named */
  separate: boolean
  required: { date: string; source: string; /** Typed in RunF9, not read from the file */ entered: boolean; /** What the file says, when a date entered in RunF9 replaced a different one */ file: { date: string; source: string } | null } | null
  /** Calendar days `lead` is after the required date (+ = late) */
  daysLate: number | null
  /**
   * The file's Must Finish By, missed by the project while `required` is the milestone's own date: the days late, and whose
   * finish misses it. Null when it is met, when it is `required` itself, or when a date typed in RunF9 replaced it on the
   * activity that finishes last (`required.file` keeps it).
   */
  projectMissed: ProjectMissed | null
  /** The measured milestone's own baseline finish and the calendar days it moved (+ = later) */
  baseline: { date: string; days: number } | null
}

const DAY = 86_400_000
const day = (d: string | null | undefined) => (d ? d.slice(0, 10) : null)
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to.slice(0, 10) + 'T00:00:00Z') - Date.parse(from.slice(0, 10) + 'T00:00:00Z')) / DAY)

type Input = Pick<ScheduleAnalysis, 'forecastFinish' | 'finishMilestone' | 'mustFinishBy' | 'varianceDays'> & Partial<Pick<ScheduleAnalysis, 'lastActivity' | 'enteredRequired' | 'status'>>

export function finishPosition(a: Input): FinishPosition {
  const fm = a.finishMilestone
  const forecast = day(fm?.forecastFinish) ?? day(a.forecastFinish)
  const projectFinish = day(a.forecastFinish)
  const on = !!fm && !!day(fm.forecastFinish)
  const t = contractTarget(a)
  const required: FinishPosition['required'] = t?.date ? { date: t.date.slice(0, 10), source: t.dateSource ?? 'Required date', entered: !!t.entered, file: t.file ?? null } : null
  // The baseline is shown only when its days were measured on the same activity as the forecast shown.
  const bl = day(fm?.baselineFinish)
  const last = a.lastActivity ? { code: a.lastActivity.code, name: a.lastActivity.name } : null
  const separate = on && !!projectFinish && projectFinish !== forecast
  const milestone: FinishDate | null = forecast ? { activity: on ? { code: fm!.code, name: fm!.name } : null, date: forecast, finished: on ? !!fm!.finished : a.status === 'complete', last: false } : null
  const end: FinishDate | null = separate ? { activity: last, date: projectFinish!, finished: a.status === 'complete', last: true } : null
  const lead = t?.project && end ? end : milestone
  const must = day(a.mustFinishBy), whole = end ?? milestone
  const missed = !!must && !!whole && !!required && whole.date > must && required.source !== MUST_FINISH && (separate || !required.entered)
  return {
    lead, beside: end && (lead === end ? milestone : end),
    measured: on ? { id: fm!.id, code: fm!.code, name: fm!.name, designated: !!fm!.designated } : null,
    forecast, finished: !!fm?.finished, projectFinish,
    lastActivity: last, separate,
    required, daysLate: required && lead ? daysBetween(required.date, lead.date) : null,
    projectMissed: missed ? { date: must!, source: MUST_FINISH, days: daysBetween(must!, whole!.date), finish: whole! } : null,
    baseline: on && bl && forecast && fm!.varianceDays != null && a.varianceDays != null ? { date: bl, days: daysBetween(bl, forecast) }
      : !on && a.varianceDays != null && forecast ? { date: new Date(Date.parse(forecast + 'T00:00:00Z') - a.varianceDays * DAY).toISOString().slice(0, 10), days: a.varianceDays } : null,
  }
}

export interface FinishMove {
  from: string
  to: string
  /** Calendar days, + = later */
  days: number
  /** Whose finish it is; null when the schedule has one finish and nothing needs naming */
  who: string | null
}

/**
 * How far the edits made in RunF9 move the finish. Both dates are of one thing: what the schedule as submitted is held
 * against, its last activity or its milestone. An edit can change which of them leads (a finish constraint gives the
 * milestone its own date) or which milestone is measured; subtracting the two leads would then report a move when no
 * date moves. `activities` are the edited schedule's.
 */
export function finishMove(submitted: Input, edited: Input & Pick<ScheduleAnalysis, 'logicDates'>, activities: Pick<Activity, 'id' | 'activityId' | 'actualFinish' | 'earlyFinish'>[]): FinishMove | null {
  const was = finishPosition(submitted), now = finishPosition(edited), m = was.measured
  if (!was.lead) return null
  const last = was.lead.last || !m || was.required?.source === MUST_FINISH
  const a = last || m!.id === now.measured?.id ? null : activities.find(x => x.id === m!.id) ?? activities.find(x => x.activityId === m!.code)
  const from = last ? was.projectFinish : was.forecast
  const to = last ? now.projectFinish : a ? day(a.actualFinish ?? edited.logicDates?.[a.id]?.finish ?? a.earlyFinish) : now.forecast
  if (!from || !to) return null
  const named = was.separate || now.separate || (!!m && m.id !== now.measured?.id)
  return { from, to, days: daysBetween(from, to), who: !named ? null : last ? finishWho({ activity: now.lastActivity, date: to, finished: false, last: true }) : measuredName(m) }
}

/**
 * Days late on a given day. A forecast that has already passed with the work unfinished is not a forecast, so the days
 * are then counted to that day (`overdue`).
 */
export function lateOn(p: Pick<FinishPosition, 'required' | 'lead' | 'daysLate'>, today: string): { days: number | null; overdue: boolean } {
  if (!p.required || !p.lead) return { days: null, overdue: false }
  if (p.lead.finished || p.lead.date >= today) return { days: p.daysLate, overdue: false }
  const days = daysBetween(p.required.date, today)
  return { days, overdue: days > 0 && p.lead.date <= p.required.date }
}

/** "Substantial Completion (A2090)": how the measured milestone is named beside a date. */
export const measuredName = (m: NamedActivity | null | undefined) => (m ? `${m.name} (${m.code})` : 'the project finish')
/** Whose date it is, for a sentence: "the last activity (MS-99 Final Completion)" or "Substantial Completion (A2090)". */
export const finishWho = (f: FinishDate) => (f.last ? `the last activity${f.activity ? ` (${f.activity.code} ${f.activity.name})` : ''}` : measuredName(f.activity))
/** The label of a date in a table of facts. A date is never called just "Forecast finish" when its activity is known. */
export const finishLabel = (f: FinishDate) => (f.last ? `Last activity${f.activity ? `: ${measuredName(f.activity)}` : ''}` : `${f.finished ? 'Finished' : 'Forecast finish'}${f.activity ? `: ${measuredName(f.activity)}` : ''}`)
/** The dates as rows of a table: the date held against the required date, the other date, the required date and how far apart. */
export function finishRows(p: FinishPosition): [string, string][] {
  const against = againstRequired(p)
  return [...[p.lead, p.beside].filter((f): f is FinishDate => !!f).map((f): [string, string] => [finishLabel(f), fmtDate(f.date)]),
    ...(p.required && p.lead && against ? [[`Required finish (${p.required.source})`, fmtDate(p.required.date)], ['Against the required finish', `${upper(finishWho(p.lead))} ${p.lead.finished ? 'finished' : 'is forecast'} ${against}`]] as [string, string][] : []),
    ...(p.projectMissed ? [[`Required finish of the project (${p.projectMissed.source})`, fmtDate(p.projectMissed.date)], ['Against the project\'s required finish', projectMissedLine(p.projectMissed)]] as [string, string][] : [])]
}
/** "4 calendar days after the Must Finish By 07/30/2027", said beside the date that misses it. */
export const missedBy = (m: ProjectMissed) => `${m.days} calendar ${m.days === 1 ? 'day' : 'days'} after the ${m.source} ${fmtDate(m.date)}`
export const projectMissedLine = (m: ProjectMissed) => `${upper(finishWho(m.finish))} ${m.finish.finished ? 'finished' : 'is forecast'} ${fmtDate(m.finish.date)}, ${missedBy(m)}`
const upper = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)
/** "24 calendar days after the required 11/26/2027 (Must Finish By)", for the date in `lead`. */
export function againstRequired(p: Pick<FinishPosition, 'required' | 'daysLate'>): string | null {
  if (!p.required || p.daysLate == null) return null
  const n = Math.abs(p.daysLate), on = `the required ${fmtDate(p.required.date)} (${p.required.source})`
  return n === 0 ? `on ${on}` : `${n} calendar ${n === 1 ? 'day' : 'days'} ${p.daysLate > 0 ? 'after' : 'before'} ${on}`
}

/**
 * RunF9's date beside the one in the file's header, when they differ. The header's date is the project's, so when the
 * milestone finishes on another day this names the last activity: an unnamed second "forecast finish" contradicts the first.
 */
export function headerFinishNote(p: Pick<FinishPosition, 'separate' | 'projectFinish' | 'lastActivity'>, reported: string | null, basis = ''): string | null {
  const own = p.projectFinish, file = day(reported)
  if (!own || !file || own === file) return null
  return `${p.separate ? `RunF9 calculates the last activity${p.lastActivity ? ` (${p.lastActivity.code})` : ''} finishing ${fmtDate(own)}` : `RunF9's recalculated forecast finish is ${fmtDate(own)}`}${basis}; the file's header says ${fmtDate(file)}.`
}

/** That note as an import warning, and how a stored one is recognised (its first wording too), to say the current finish when it is read. */
export const headerFinishWarning = (note: string): string => `${note} RunF9 reports its own dates.`
export const HEADER_NOTE = /; the file's header says [^;]*\. RunF9 reports its own dates\.$|^The file's header finish is [^;]*; RunF9's recalculated forecast finish is [^;]*\. RunF9 reports its own forecast\.$/

/** The position in one line for a model's context: every date with the activity it belongs to. */
export function finishFacts(p: FinishPosition): string {
  const one = (f: FinishDate) => `${f.finished ? 'Actual finish' : 'Forecast finish (recalculated)'}: ${f.date}${f.last || f.activity ? ` for ${finishWho(f)}` : ''}`
  return [p.lead ? one(p.lead) : 'Forecast finish (recalculated): none', ...(p.beside ? [one(p.beside)] : []),
    `Required: ${p.required ? `${p.required.date} (${p.required.source})${p.lead ? `, ${finishWho(p.lead)} minus required ${p.daysLate} calendar days` : ''}` : 'none'}`,
    ...(p.projectMissed ? [`Also required of the project: ${p.projectMissed.date} (${p.projectMissed.source}), ${finishWho(p.projectMissed.finish)} minus it ${p.projectMissed.days} calendar days`] : [])].join(' | ')
}
