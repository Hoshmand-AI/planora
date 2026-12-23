// Where the project stands against its finish, from one source. Every screen, email and report that shows a forecast
// finish, a required date or a number of days takes them from here, so a date from one activity is never printed
// beside a day count from another (the project's last activity beside the lateness of Substantial Completion).
//
// The headline is measured on the contract milestone (finish-milestone.ts, or the one a scheduler chose). When the
// last activity finishes on another day, that date is given separately and named. Pure.

import type { ScheduleAnalysis } from './schedule-analysis'
import { fmtDate } from '@/lib/format'
import { contractTarget } from '@/lib/planning/contract-target'

export interface NamedActivity { code: string; name: string }

export interface FinishPosition {
  /** The activity the forecast, the required date and the baseline are measured on; null = the project's last activity */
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
  /** Calendar days the forecast is after the required date (+ = late) */
  daysLate: number | null
  /**
   * Calendar days the last activity is after the P6 Must Finish By. That date is the project's, closeout included, so it
   * is said even when the contract milestone meets it. null when the required date is the milestone's own.
   */
  lastAfterRequired: number | null
  /** The measured milestone's own baseline finish and the calendar days it moved (+ = later) */
  baseline: { date: string; days: number } | null
}

const DAY = 86_400_000
const day = (d: string | null | undefined) => (d ? d.slice(0, 10) : null)
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to.slice(0, 10) + 'T00:00:00Z') - Date.parse(from.slice(0, 10) + 'T00:00:00Z')) / DAY)

type Input = Pick<ScheduleAnalysis, 'forecastFinish' | 'finishMilestone' | 'mustFinishBy' | 'varianceDays'> & Partial<Pick<ScheduleAnalysis, 'lastActivity' | 'enteredRequired'>>

export function finishPosition(a: Input): FinishPosition {
  const fm = a.finishMilestone
  const forecast = day(fm?.forecastFinish) ?? day(a.forecastFinish)
  const projectFinish = day(a.forecastFinish)
  const on = !!fm && !!day(fm.forecastFinish)
  const t = contractTarget(a)
  const required: FinishPosition['required'] = t?.date ? { date: t.date.slice(0, 10), source: t.dateSource ?? 'Required date', entered: !!t.entered, file: t.file ?? null } : null
  // Must Finish By is a project date in P6: it sets the late finish of the whole network, closeout work included.
  const mustFinish = !required?.entered && required?.source === 'Must Finish By' ? required.date : null
  const past = mustFinish && projectFinish && projectFinish !== forecast ? daysBetween(mustFinish, projectFinish) : null
  // The baseline is shown only when its days were measured on the same activity as the forecast shown.
  const bl = day(fm?.baselineFinish)
  const last = a.lastActivity ?? null
  return {
    measured: on ? { id: fm!.id, code: fm!.code, name: fm!.name, designated: !!fm!.designated } : null,
    forecast, finished: !!fm?.finished, projectFinish,
    lastActivity: last ? { code: last.code, name: last.name } : null,
    separate: on && !!projectFinish && projectFinish !== forecast,
    required, daysLate: required && forecast ? daysBetween(required.date, forecast) : null,
    lastAfterRequired: past != null && past > 0 ? past : null,
    baseline: on && bl && forecast && fm!.varianceDays != null && a.varianceDays != null ? { date: bl, days: daysBetween(bl, forecast) }
      : !on && a.varianceDays != null && forecast ? { date: new Date(Date.parse(forecast + 'T00:00:00Z') - a.varianceDays * DAY).toISOString().slice(0, 10), days: a.varianceDays } : null,
  }
}

/**
 * Days late on a given day. A forecast that has already passed with the work unfinished is not a forecast, so the days
 * are then counted to that day (`overdue`).
 */
export function lateOn(p: Pick<FinishPosition, 'required' | 'forecast' | 'finished' | 'daysLate'>, today: string): { days: number | null; overdue: boolean } {
  if (!p.required || !p.forecast) return { days: null, overdue: false }
  if (p.finished || p.forecast >= today) return { days: p.daysLate, overdue: false }
  const days = daysBetween(p.required.date, today)
  return { days, overdue: days > 0 && p.forecast <= p.required.date }
}

/** "Substantial Completion (A2090)": how the measured milestone is named beside a date. */
export const measuredName = (m: NamedActivity | null | undefined) => (m ? `${m.name} (${m.code})` : 'the project finish')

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
  return [`${p.finished ? 'Actual finish' : 'Forecast finish (recalculated)'}: ${p.forecast ?? 'none'}${p.measured ? ` for ${measuredName(p.measured)}` : ''}`,
    ...(p.separate ? [`last activity${p.lastActivity ? ` ${measuredName(p.lastActivity)}` : ''}: ${p.projectFinish}`] : []),
    `Required: ${p.required ? `${p.required.date} (${p.required.source}), ${p.finished ? 'finish' : 'forecast'} minus required ${p.daysLate} calendar days` : 'none'}`].join(' | ')
}
