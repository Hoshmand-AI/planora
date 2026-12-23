// Working time in minutes on a WorkCalendar: the calendar behind the CPM's minute mode (cpm.ts).
//
// The unit is a minute slot, numbered from 1970-01-01T00:00 UTC (day number × 1440 + minute of day).
// Slot t is the minute from instant t to instant t + 1, exactly as a day in calendar.ts is the slot from
// the start of a day to the start of the next, so CPM code written on instants works on both.
//
// Each weekday has its own working periods and dated exceptions have theirs, in this order: an entry in
// `exceptions`; `extraWorkDays`; `holidays`; the weekday's `dayTimes`; the calendar's `workTimes`; and
// without any periods in the source, hoursPerDay from 08:00 with an hour's lunch at 12:00 when the day is
// longer than 6 hours.
//
// Everything reduces to worked(t), the working minutes before instant t, and its inverse. Both are
// prefix sums over the week plus a binary search over the dated exceptions, so a 200-day duration costs
// the same as a 1-minute one.

import type { WorkCalendar, WorkPeriod } from '@/lib/planning/types'
import { fromDayNumber, toDayNumber, weekdayOfNumber, type CompiledCalendar } from '@/lib/planning/calendar'

export const MINUTES_PER_DAY = 1440

/** Work periods of one day, merged and in order: [from, to) minutes, with the minutes worked before each. */
interface Day { periods: [number, number][]; before: number[]; total: number }

const NO_WORK: Day = { periods: [], before: [], total: 0 }

const hm = (s: string): number => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(s ?? '').trim())
  if (!m) return NaN
  const v = +m[1] * 60 + +m[2]
  return v >= 0 && v <= MINUTES_PER_DAY ? v : NaN
}

function dayFrom(times: readonly WorkPeriod[] | null | undefined): Day {
  const raw: [number, number][] = []
  for (const t of times ?? []) {
    const from = hm(t?.from), to = hm(t?.to)
    if (Number.isNaN(from) || Number.isNaN(to)) continue
    if (to > from) raw.push([from, to])
    // A period that closes at midnight or runs past it: the part after midnight is worked early in the same day.
    else { if (from < MINUTES_PER_DAY) raw.push([from, MINUTES_PER_DAY]); if (to > 0) raw.push([0, to]) }
  }
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const periods: [number, number][] = []
  for (const p of raw) {
    const last = periods[periods.length - 1]
    if (last && p[0] <= last[1]) last[1] = Math.max(last[1], p[1])
    else periods.push([p[0], p[1]])
  }
  if (!periods.length) return NO_WORK
  const before: number[] = []
  let total = 0
  for (const [f, t] of periods) { before.push(total); total += t - f }
  return { periods, before, total }
}

const text = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

/** The periods assumed for a calendar that gives only its hours per day (see the header). */
export function defaultPeriods(hoursPerDay: number): WorkPeriod[] {
  const work = Math.round(Math.min(24, Number(hoursPerDay) > 0 ? Number(hoursPerDay) : 8) * 60)
  const lunch = work > 360 && work + 60 <= MINUTES_PER_DAY ? 60 : 0
  const start = Math.min(480, MINUTES_PER_DAY - work - lunch)
  if (!lunch) return [{ from: text(start), to: text(start + work) }]
  const noon = 720
  return [{ from: text(start), to: text(noon) }, { from: text(noon + lunch), to: text(start + work + lunch) }]
}

export interface MinuteCalendar extends CompiledCalendar {
  /** Working minutes before instant t, from a fixed origin (differences are what matters) */
  worked(t: number): number
  /** Average working minutes of a work day: what one shift really consumes, whatever hoursPerDay says */
  readonly perWorkDay: number
  /** Minutes the calendar shows as one day (hoursPerDay × 60) */
  readonly perShownDay: number
}

const cache = new WeakMap<WorkCalendar, MinuteCalendar>()

export function compileMinuteCalendar(cal: WorkCalendar): MinuteCalendar {
  const hit = cache.get(cal)
  if (hit) return hit
  const warnings: string[] = []

  const usual = dayFrom(cal.workTimes)
  const typical = usual.total ? usual : dayFrom(defaultPeriods(cal.hoursPerDay))
  const mask = [false, false, false, false, false, false, false]
  for (const d of cal.workDays ?? []) if (Number.isInteger(d) && d >= 0 && d <= 6) mask[d] = true
  if (!mask.includes(true)) {
    mask.fill(true)
    warnings.push(`Calendar '${cal.name || cal.id}' has no work days defined; treated as a 7-day calendar.`)
  }
  const week: Day[] = mask.map((on, d) => {
    if (!on) return NO_WORK
    const own = dayFrom(cal.dayTimes?.[d])
    return own.total ? own : typical
  })
  const weekBefore: number[] = []
  let weekTotal = 0
  for (const d of week) { weekBefore.push(weekTotal); weekTotal += d.total }

  // Dated exceptions, later entries of this list winning over earlier ones.
  const dated = new Map<number, Day>()
  const put = (date: string, day: (n: number) => Day) => { const n = toDayNumber(date); if (!Number.isNaN(n)) dated.set(n, day(n)) }
  for (const h of cal.holidays ?? []) put(h, () => NO_WORK)
  for (const x of cal.extraWorkDays ?? []) put(x, (n) => (week[weekdayOfNumber(n)].total ? week[weekdayOfNumber(n)] : typical))
  for (const x of cal.exceptions ?? []) if (x?.date) put(x.date, () => dayFrom(x.times))
  const exDays = [...dated.keys()].sort((a, b) => a - b)
  const ex = exDays.map((n) => dated.get(n)!)

  /** Weekly-pattern minutes before day n (1970-01-01 was a Thursday, so day n + 4 counts from a Sunday). */
  const patternBefore = (n: number) => Math.floor((n + 4) / 7) * weekTotal + weekBefore[weekdayOfNumber(n)]
  // shift[i]: what the first i exceptions add to the pattern; startAt[i]: worked minutes before exception day i.
  const shift = [0]
  const startAt: number[] = []
  exDays.forEach((n, i) => {
    startAt.push(patternBefore(n) + shift[i])
    shift.push(shift[i] + ex[i].total - week[weekdayOfNumber(n)].total)
  })
  /** How many exception days are before day n. */
  const exBefore = (n: number) => {
    let lo = 0, hi = exDays.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (exDays[mid] < n) lo = mid + 1; else hi = mid }
    return lo
  }
  const dayOf = (n: number, i: number) => (exDays[i] === n ? ex[i] : week[weekdayOfNumber(n)])

  const isWork = (t: number): boolean => {
    const n = Math.floor(t / MINUTES_PER_DAY), m = t - n * MINUTES_PER_DAY
    for (const [f, e] of dayOf(n, exBefore(n)).periods) if (m >= f && m < e) return true
    return false
  }
  const worked = (t: number): number => {
    const n = Math.floor(t / MINUTES_PER_DAY), m = t - n * MINUTES_PER_DAY
    const i = exBefore(n)
    const day = dayOf(n, i)
    let w = patternBefore(n) + shift[i]
    for (let k = day.periods.length - 1; k >= 0; k--) {
      const [f, e] = day.periods[k]
      if (m > f) { w += day.before[k] + Math.min(m, e) - f; break }
    }
    return w
  }
  const inDay = (n: number, day: Day, w: number): number => {
    let k = day.periods.length - 1
    while (day.before[k] > w) k--
    return n * MINUTES_PER_DAY + day.periods[k][0] + w - day.before[k]
  }
  /** The working slot with exactly w worked minutes before it: the inverse of worked(). */
  const slotAt = (w: number): number => {
    let lo = 0, hi = startAt.length // the last exception day that starts at or before w
    while (lo < hi) { const mid = (lo + hi) >> 1; if (startAt[mid] <= w) lo = mid + 1; else hi = mid }
    const i = lo - 1
    if (i >= 0 && w < startAt[i] + ex[i].total) return inDay(exDays[i], ex[i], w - startAt[i])
    const p = w - shift[lo]
    const weeks = Math.floor(p / weekTotal)
    const rest = p - weeks * weekTotal
    let d = 6
    while (weekBefore[d] > rest || !week[d].total) d--
    return inDay(weeks * 7 + d - 4, week[d], rest - weekBefore[d])
  }

  const compiled: MinuteCalendar = {
    cal, mask, warnings, isWork, worked,
    next: (t) => slotAt(worked(t)),
    prev: (t) => slotAt(worked(t + 1) - 1),
    add: (t, k) => (k > 0 ? slotAt(worked(t + 1) + k - 1) : k < 0 ? slotAt(worked(t) + k) : t),
    countInclusive: (a, b) => (b < a ? 0 : worked(b + 1) - worked(a)),
    perWorkDay: weekTotal / week.filter((d) => d.total).length,
    perShownDay: Number(cal.hoursPerDay) > 0 ? Number(cal.hoursPerDay) * 60 : weekTotal / week.filter((d) => d.total).length,
  }
  cache.set(cal, compiled)
  return compiled
}

/**
 * Where a date given without a time falls: for a start, when that day's work begins (or 00:00 when nothing is
 * worked); for a finish, when it ends, which is the next day's 00:00 for work up to midnight or a day off.
 * The calculation and the exports both use it, so a date written with its time means the same instant.
 */
export function dayEdge(day: number, c: CompiledCalendar, edge: 'start' | 'finish'): number {
  const from = day * MINUTES_PER_DAY, to = from + MINUTES_PER_DAY
  if (edge === 'start') { const first = c.next(from); return first < to ? first : from }
  const last = c.prev(to - 1) + 1
  return last > from ? last : to
}

/** Average working minutes of a work day on this calendar: one shift. */
export const workMinutesPerDay = (cal: WorkCalendar): number => compileMinuteCalendar(cal).perWorkDay

/** The calendar elapsed time is counted on: every minute of every day. */
export const CALENDAR_24H: WorkCalendar = {
  id: 'runf9-24h', name: '24-hour', workDays: [0, 1, 2, 3, 4, 5, 6], hoursPerDay: 24, holidays: [], workTimes: [{ from: '00:00', to: '24:00' }],
}

/** An ISO date with a time (yyyy-mm-ddTHH:MM or with a space) → its minute instant; null without a (valid) time. */
export function timedInstant(v: string | null | undefined): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})/.exec(v ?? '')
  if (!m) return null
  const day = toDayNumber(m[1]), min = +m[2] * 60 + +m[3]
  return Number.isNaN(day) || min > MINUTES_PER_DAY ? null : day * MINUTES_PER_DAY + min
}

/** Minute instant → yyyy-mm-ddTHH:MM. */
export function instantText(t: number): string {
  const n = Math.floor(t / MINUTES_PER_DAY)
  return `${fromDayNumber(n)}T${text(t - n * MINUTES_PER_DAY)}`
}
