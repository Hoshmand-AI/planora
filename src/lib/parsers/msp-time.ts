// The parts of an MS Project schedule that its durations and links do not carry by themselves: work split into
// parts with gaps between them, and lags written as elapsed time or as a percentage of the predecessor.

import type { Activity, Relationship } from '@/lib/db'
import type { WorkCalendar } from '@/lib/planning/types'
import { addCalendarDays, countWorkDaysInclusive, isWorkDay, weekdayOf } from '@/lib/planning/calendar'
import { elapsedLagDays } from './field-values'
import { isoDatePrefix, round2 } from './types'

/* ─── splits ────────────────────────────────────────────── */

const blocks = (xml: string, tag: string) => Array.from(xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g')), m => m[1])
const text = (xml: string, tag: string) => new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`).exec(xml)?.[1].trim() ?? ''
const minutes = (t: string) => { const m = /(\d{1,2}):(\d{2})/.exec(t); return m ? +m[1] * 60 + +m[2] : null }

/** Working minutes of each weekday (0 = Sunday) as [from, to] periods; null for a day the calendar leaves to its default. */
type WeekPeriods = ([number, number][] | null)[]
const STANDARD_DAY: [number, number][] = [[480, 720], [780, 1020]]

/** The working periods of every calendar in the file, day by day (a Friday can be shorter than the other days). */
export function weekPeriods(xml: string): Map<string, WeekPeriods> {
  const raw = new Map(blocks(/<Calendars(?:\s[^>]*)?>([\s\S]*?)<\/Calendars>/.exec(xml)?.[1] ?? '', 'Calendar').map(b => {
    const week: WeekPeriods = Array(7).fill(null)
    const named = b.split(/<Exceptions[\s>]/)[0]
    for (const wd of blocks(/<WeekDays(?:\s[^>]*)?>([\s\S]*?)<\/WeekDays>/.exec(named)?.[1] ?? '', 'WeekDay')) {
      const day = parseInt(text(wd, 'DayType'), 10)
      if (!(day >= 1 && day <= 7)) continue
      const periods = blocks(wd, 'WorkingTime').flatMap((w): [number, number][] => {
        const f = minutes(text(w, 'FromTime')), t = minutes(text(w, 'ToTime'))
        return f === null || t === null ? [] : [[f, t <= f ? 1440 : t]]
      })
      week[day - 1] = text(wd, 'DayWorking') === '1' ? (periods.length ? periods : STANDARD_DAY) : []
    }
    const uid = text(b, 'UID')
    return [uid, { week, base: text(named.replace(/<WeekDays[\s\S]*?<\/WeekDays>/, ''), 'BaseCalendarUID') }] as const
  }))
  const out = new Map<string, WeekPeriods>()
  for (const uid of raw.keys()) {
    const week: WeekPeriods = Array(7).fill(null)
    let at = raw.get(uid)
    for (let depth = 0; at && depth < 10; depth++) { at.week.forEach((p, i) => { week[i] ??= p }); at = at.base && at.base !== '-1' ? raw.get(at.base) : undefined }
    out.set(uid, week)
  }
  return out
}

/** Calendars of the resources assigned to each task (task UID → calendar UIDs). */
export function resourceCalendars(xml: string): Map<string, string[]> {
  const calOf = new Map(blocks(/<Resources(?:\s[^>]*)?>([\s\S]*?)<\/Resources>/.exec(xml)?.[1] ?? '', 'Resource').map(b => [text(b, 'UID'), text(b, 'CalendarUID')]))
  const out = new Map<string, string[]>()
  for (const b of blocks(/<Assignments(?:\s[^>]*)?>([\s\S]*?)<\/Assignments>/.exec(xml)?.[1] ?? '', 'Assignment')) {
    const cal = calOf.get(text(b, 'ResourceUID'))
    if (cal && cal !== '-1') out.set(text(b, 'TaskUID'), [...(out.get(text(b, 'TaskUID')) ?? []), cal])
  }
  return out
}

/**
 * Work days from start to finish of a task that spans clearly more working time than its duration (MS Project
 * splits a task by leaving gaps in it); null when it does not. Time off of the assigned resources is not a gap.
 * `clear` is false for a difference under two days and a fifth of the duration, which can also be rounding or a day
 * off the calendar in the file does not show.
 */
export function splitSpanDays(start: string, finish: string, durationHours: number, cals: { cal: WorkCalendar; week: WeekPeriods | undefined }[]): { days: number; clear: boolean } | null {
  const s = isoDatePrefix(start), f = isoDatePrefix(finish)
  if (!s || !f || f <= s || !cals.length) return null
  if (Date.parse(f) - Date.parse(s) > 20 * 366 * 86_400_000) return null
  const from = minutes(start.split('T')[1] ?? '') ?? 0, to = minutes(finish.split('T')[1] ?? '') ?? 1440
  let span = 0
  for (let d = s; d <= f; d = addCalendarDays(d, 1)) {
    let day = Infinity
    for (const { cal, week } of cals) {
      if (!isWorkDay(d, cal)) { day = 0; break }
      const usual = week?.[weekdayOf(d)]
      const periods = usual?.length ? usual : cal.workTimes?.map((p): [number, number] => [minutes(p.from) ?? 0, minutes(p.to) || 1440]) ?? STANDARD_DAY
      day = Math.min(day, periods.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, d === f ? to : 1440) - Math.max(a, d === s ? from : 0)), 0))
    }
    span += day
  }
  const extra = (span / 60 - durationHours) / cals[0].cal.hoursPerDay
  if (extra < 0.9) return null
  return { days: countWorkDaysInclusive(s, f, cals[0].cal), clear: extra >= 2 || extra >= (0.2 * durationHours) / cals[0].cal.hoursPerDay }
}

/* ─── lags ──────────────────────────────────────────────── */

/** LagFormat of a percentage lag: plain (19, and 51 with "?") or elapsed (20, 52). LinkLag is then the plain percent. */
const PERCENT = new Set(['19', '51']), ELAPSED_PERCENT = new Set(['20', '52'])

export interface ConvertedLag { lag: number; kind: 'percent' | 'elapsed'; shown: string }

/**
 * A percentage or elapsed lag as work days on the predecessor's calendar, which is the calendar the engine applies
 * lags on. `workDuration` is the predecessor's duration in work days as MS Project has it.
 */
export function convertLag(raw: number, format: string, elapsed: boolean, type: Relationship['type'], pred: Activity, workDuration: number, cal: WorkCalendar): ConvertedLag | null {
  let calendarDays: number, shown: string
  if (PERCENT.has(format)) {
    const lag = round2((raw / 100) * workDuration)
    return { lag, kind: 'percent', shown: `${raw}% = ${lag} work days` }
  } else if (ELAPSED_PERCENT.has(format)) {
    // An elapsed percent takes the predecessor's working hours as clock time.
    calendarDays = ((raw / 100) * workDuration * cal.hoursPerDay) / 24
    shown = `${raw}e%`
  } else if (elapsed) {
    calendarDays = raw / 600 / 24
    shown = `${round2(calendarDays)} elapsed days`
  } else return null
  const lag = elapsedLagDays(calendarDays, type, { start: pred.actualStart ?? pred.earlyStart, finish: pred.actualFinish ?? pred.earlyFinish, startMilestone: pred.milestoneKind === 'start' }, cal)
  return { lag, kind: 'elapsed', shown: `${shown} = ${lag} work days` }
}
