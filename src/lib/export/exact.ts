// Exact hours and times of day for the P6 XER and MS Project XML exports of a schedule calculated to the
// minute: the calendars' own working periods, durations and float in minutes, dates with their time.

import type { CpmTimes, GeneratedSchedule, LagCalendar, PlanActivity, PlanLink, WorkCalendar, WorkPeriod } from '@/lib/planning/types'
import { CALENDAR_24H, compileMinuteCalendar, dayEdge, defaultPeriods, instantText, MINUTES_PER_DAY, timedInstant } from '@/lib/planning/minute-calendar'
import { toDayNumber } from '@/lib/planning/calendar'

/** The working periods of each weekday (index 0 = Sunday), as the calculation reads them. */
export function weekPeriods(c: WorkCalendar): WorkPeriod[][] {
  const usual = c.workTimes?.length ? c.workTimes : defaultPeriods(c.hoursPerDay)
  return [0, 1, 2, 3, 4, 5, 6].map(d => (!c.workDays.length || c.workDays.includes(d as 0) ? (c.dayTimes?.[d]?.length ? c.dayTimes[d] : usual) : []))
}
/** Dated exceptions with their periods (none = no work), in date order: holidays, extra work days and changed days. */
export function datedPeriods(c: WorkCalendar): [string, WorkPeriod[]][] {
  const week = weekPeriods(c), usual = c.workTimes?.length ? c.workTimes : defaultPeriods(c.hoursPerDay)
  const out = new Map<string, WorkPeriod[]>()
  for (const d of c.holidays ?? []) out.set(d, [])
  for (const d of c.extraWorkDays ?? []) { const w = week[new Date(d + 'T00:00:00Z').getUTCDay()]; out.set(d, w.length ? w : usual) }
  for (const e of c.exceptions ?? []) out.set(e.date, e.times)
  return [...out].sort(([a], [b]) => a.localeCompare(b))
}

/** A date with its time of day (yyyy-mm-ddTHH:MM): `at` while it is still that day, else when that day's work starts or ends. */
export function stamp(day: string | null | undefined, at: string | null | undefined, c: WorkCalendar, edge: 'start' | 'finish'): string | null {
  if (!day) return null
  const iso = day.slice(0, 10)
  if (at && at.length >= 16 && at.slice(0, 10) === iso) return at.slice(0, 16)
  const m = compileMinuteCalendar(c), n = toDayNumber(iso) * MINUTES_PER_DAY
  if (edge === 'start') { const t = m.next(n); return t < n + MINUTES_PER_DAY ? instantText(t) : `${iso}T08:00` }
  const t = m.prev(n + MINUTES_PER_DAY - 1) + 1
  return t <= n ? `${iso}T17:00` : t >= n + MINUTES_PER_DAY ? `${iso}T23:59` : instantText(t)
}

/** A date given without a time, at the instant the calculation takes it for (dayEdge): work that ends at midnight is the next day's 00:00. */
export const edgeStamp = (day: string, c: WorkCalendar, edge: 'start' | 'finish'): string => instantText(dayEdge(toDayNumber(day.slice(0, 10)), compileMinuteCalendar(c), edge))

/** The day a finish is shown on: work that ends at midnight ended that day, not the next. */
export const dayOfFinish = (at: string): string => instantText(timedInstant(at)! - 1).slice(0, 10)

/** Hours of a number of minutes, to P6's four decimals. */
export const hoursText = (minutes: number): number => Math.round((minutes / 60) * 10_000) / 10_000

export interface ExactTimes { es: string; ef: string; ls: string; lf: string; resume: string | null; totalFloat: number; freeFloat: number }
/** The calculated times of an activity, when it was calculated to the minute. */
export function exactTimes(t: CpmTimes | undefined): ExactTimes | null {
  if (!t?.earlyStartAt || !t.earlyFinishAt || !t.lateStartAt || !t.lateFinishAt) return null
  return { es: t.earlyStartAt, ef: t.earlyFinishAt, ls: t.lateStartAt, lf: t.lateFinishAt, resume: t.remainingStart ?? null, totalFloat: t.totalFloatMinutes ?? 0, freeFloat: Math.min(t.freeFloatMinutes ?? 0, Math.max(0, t.totalFloatMinutes ?? 0)) }
}

/** Original and remaining duration in working minutes. */
export function exactDurations(a: PlanActivity, c: WorkCalendar): { original: number; remaining: number } {
  const perDay = compileMinuteCalendar(c).perShownDay
  if (a.type === 'milestone') return { original: 0, remaining: 0 }
  const original = a.durationMinutes ?? Math.round(a.duration * perDay)
  return { original, remaining: a.actualFinish || a.status === 'complete' ? 0 : a.remainingMinutes ?? (a.remaining != null ? Math.round(a.remaining * perDay) : original) }
}

/** The calendar a relationship's lag is counted on, by the schedule's option or the relationship's own. */
export function lagCalendarFor(option: LagCalendar, pred: WorkCalendar, succ: WorkCalendar, project: WorkCalendar): WorkCalendar {
  return option === '24h' ? CALENDAR_24H : option === 'successor' ? succ : option === 'project' ? project : pred
}

/**
 * A relationship's lag as minutes on the calendar `to` that the target format counts on. On another
 * calendar than the lag's own it is worked out from where the lag lands now, so the dates stay the same.
 */
export function lagMinutesOn(l: PlanLink, own: WorkCalendar, to: WorkCalendar, pred: CpmTimes | undefined): number {
  const lag = l.lagMinutes ?? Math.round(l.lag * compileMinuteCalendar(own).perShownDay)
  if (!lag || own.id === to.id) return lag
  const at = landing(l, lag, own, pred)
  if (!at) return lag
  const t = compileMinuteCalendar(to)
  return t.worked(at.end) - t.worked(at.from)
}

/** From where a relationship's lag is counted, and where it lands. */
function landing(l: PlanLink, lag: number, own: WorkCalendar, pred: CpmTimes | undefined): { from: number; end: number } | null {
  const c = compileMinuteCalendar(own)
  const from = timedInstant(l.type === 'SS' || l.type === 'SF' ? pred?.earlyStartAt : pred?.earlyFinishAt)
  if (from === null) return null
  let end = lag > 0 ? c.add(c.next(from), lag - 1) + 1 : c.add(c.prev(from - 1), lag + 1)
  // A lead on a finish lands where work ended (the Friday, not the Monday), as in the calculation.
  if (lag < 0 && l.type === 'FF' && !c.isWork(end - 1)) end = c.prev(end - 1) + 1
  return { from, end }
}

/**
 * The clock minutes of an FF lag whose working hours on the successor's calendar would hold the finish to the other side
 * of a night: the evening before instead of the start of the next work, or the reverse. Null when working hours do, or
 * when the relationship does not set the finish.
 */
export function elapsedLagInto(l: PlanLink, own: WorkCalendar, succCal: WorkCalendar, pred: CpmTimes | undefined, succ: CpmTimes | undefined): number | null {
  const c = compileMinuteCalendar(own), s = compileMinuteCalendar(succCal), lag = l.lagMinutes ?? Math.round(l.lag * c.perShownDay)
  if (l.type !== 'FF' || !lag || own.id === succCal.id) return null
  const at = landing(l, lag, own, pred)
  if (!at) return null
  const held = (t: number) => (s.isWork(t - 1) ? t : s.next(t))
  const hours = s.worked(at.end) - s.worked(at.from), on = hours ? landing(l, hours, succCal, pred)!.end : at.from
  return held(at.end) !== held(on) && held(at.end) === timedInstant(succ?.earlyFinishAt) ? at.end - at.from : null
}
export const lagOptionOf = (s: GeneratedSchedule, l: PlanLink): LagCalendar => l.lagCalendar ?? s.options?.lagCalendar ?? 'predecessor'
