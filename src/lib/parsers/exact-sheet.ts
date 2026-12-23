// The EXACT HOURS sheet of RunF9's own "Excel for import" workbook (src/lib/export/xlsx.ts), written for schedules
// calculated to the minute. The other sheets show work days to two decimals and dates without a time, so a 4x10
// calendar kept at 8 hours a day, or a task of 5.4 hours, came back with other dates. Each row belongs to a value on
// another sheet and is used only while that value is unchanged: what someone edits in Excel wins. Pure.

import type { Activity, Relationship } from '@/lib/db'
import type { GeneratedSchedule, ScheduleOptions, WorkCalendar, WorkPeriod } from '@/lib/planning/types'
import { CONSTRAINT_TYPES, LAG_CALENDARS, type LagCalendar } from '@/lib/planning/types'
import { scheduleOptionsFrom } from '@/lib/planning/cpm-input'

export const EXACT_SHEET = 'EXACT HOURS'
export const EXACT_COLUMNS = ['Kind', 'Item', 'Second Item', 'Values'] as const
/** Characters of changed days per row: an Excel cell holds 32,767, and the row says a little more than its days. */
const PER_CELL = 30_000

const round2 = (n: number) => Math.round(n * 100) / 100
const sameDay = (at: unknown, day: string | null | undefined) => typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at) && !!day && at.slice(0, 10) === day.slice(0, 10)
const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(v)
const minutes = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 60 * 24 * 36_600

/** The changed days in groups that each fit a cell. A day takes 35 characters, or 93 and more with two periods of work. */
function dayGroups(days: NonNullable<WorkCalendar['exceptions']>): (typeof days)[] {
  const out: (typeof days)[] = []
  let size = Infinity
  for (const d of days) {
    const n = JSON.stringify(d).length + 1
    if (size + n > PER_CELL) { out.push([]); size = 0 }
    out[out.length - 1].push(d)
    size += n
  }
  return out
}

export function exactSheetRows(s: GeneratedSchedule): string[][] {
  const code = new Map(s.activities.map(a => [a.id, a.code]))
  const row = (kind: string, a: string, b: string, v: object): string[][] => { const t = JSON.stringify(v); return t === '{}' ? [] : [[kind, a, b, t]] }
  return [
    ...row('Options', '', '', s.options ?? {}),
    ...s.calendars.flatMap(c => [
      ...row('Calendar', c.name, '', { hours: c.hoursPerDay, workTimes: c.workTimes, dayTimes: c.dayTimes }),
      ...dayGroups(c.exceptions ?? []).flatMap(exceptions => row('Calendar', c.name, '', { hours: c.hoursPerDay, exceptions })),
    ]),
    ...s.activities.flatMap(a => row('Activity', a.code, '', {
      minutes: a.durationMinutes ?? undefined, remaining: a.remainingMinutes ?? undefined, startAt: a.actualStartAt ?? undefined, finishAt: a.actualFinishAt ?? undefined,
      constraintAt: a.constraint?.at ?? undefined, constraint2: a.constraint2, resume: a.resumeDate ?? undefined, suspend: a.suspendDate ?? undefined, externalStart: a.externalEarlyStart ?? undefined, externalFinish: a.externalLateFinish ?? undefined,
    })),
    ...s.links.flatMap(l => row('Link', code.get(l.from) ?? '', code.get(l.to) ?? '', l.lag || l.lagMinutes ? { type: l.type, lag: l.lag, minutes: l.lagMinutes ?? undefined, calendar: l.lagCalendar } : {})),
  ]
}

const periods = (v: unknown): WorkPeriod[] | null =>
  Array.isArray(v) && v.every(p => [p?.from, p?.to].every(t => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t))) ? v.map(p => ({ from: p.from, to: p.to })) : null

/** Puts the exact values back on what was read from the other sheets; null when there is no such sheet, or it says nothing about the calculation. */
export function applyExactSheet(sheets: { name: string; grid: readonly (readonly unknown[])[] }[], p: { activities: Activity[]; relationships: Relationship[]; calendars: WorkCalendar[]; dataDate: string | null; projectStart: string | null; mustFinishBy: string | null }): ScheduleOptions | null {
  const s = sheets.find(x => x.name.trim().toUpperCase() === EXACT_SHEET)
  const at = s ? s.grid.findIndex(r => EXACT_COLUMNS.every((c, i) => String(r[i] ?? '').trim() === c)) : -1
  if (!s || at < 0) return null
  const rows = s.grid.slice(at + 1).flatMap(r => {
    try { const v = JSON.parse(String(r[3] ?? '')); return v && typeof v === 'object' ? [{ kind: String(r[0] ?? ''), a: String(r[1] ?? '').trim(), b: String(r[2] ?? '').trim(), v: v as Record<string, unknown> }] : [] } catch { return [] }
  })
  const options = scheduleOptionsFrom(rows.find(r => r.kind === 'Options')?.v)
  if (options?.timeUnit !== 'minute') return null
  if (!sameDay(options.dataDateAt, p.dataDate)) delete options.dataDateAt
  if (!sameDay(options.projectStartAt, p.projectStart)) delete options.projectStartAt
  if (!sameDay(options.mustFinishByAt, p.mustFinishBy)) delete options.mustFinishByAt

  const calendars = new Map(p.calendars.map(c => [c.name, c])), byCode = new Map(p.activities.map(a => [a.activityId, a]))
  const calOf = new Map(p.calendars.map(c => [c.id, c]))
  const links = new Map<string, Relationship[]>()
  for (const r of p.relationships) { const k = `${r.predecessorId}>${r.successorId}>${r.type}`; links.set(k, [...(links.get(k) ?? []), r]) }
  for (const { kind, a: item, b, v } of rows) {
    if (kind === 'Calendar') {
      const c = calendars.get(item)
      // Hours, work days, holidays and extra work days edited on the CALENDARS sheet win.
      if (!c || v.hours !== c.hoursPerDay) continue
      const usual = periods(v.workTimes), week = Array.isArray(v.dayTimes) && v.dayTimes.length === 7 ? v.dayTimes.map(periods) : null
      if (usual) c.workTimes = usual
      if (week?.every(d => d !== null) && week.every((d, i) => !d!.length || c.workDays.includes(i as never))) c.dayTimes = week as WorkPeriod[][]
      const listed = (date: string, works: boolean) => works !== c.holidays.includes(date) && (!works || c.workDays.includes(new Date(`${date}T00:00:00Z`).getUTCDay() as never) || !!c.extraWorkDays?.includes(date))
      if (Array.isArray(v.exceptions)) c.exceptions = [...(c.exceptions ?? []), ...v.exceptions.flatMap(x => { const times = periods(x?.times); return times && isDay(x.date) && listed(x.date, times.length > 0) ? [{ date: x.date as string, times }] : [] })]
    } else if (kind === 'Activity') {
      const x = byCode.get(item)
      if (!x) continue
      const perDay = (calOf.get(x.calendarId ?? '')?.hoursPerDay ?? 8) * 60
      const shows = (m: unknown, days: number): m is number => minutes(m) && m >= 0 && Math.abs(round2(m / perDay) - days) < 0.011
      if (shows(v.minutes, x.duration)) {
        x.durationMinutes = v.minutes
        // Two minutes of work read 0.00 days, which the other sheet takes for a milestone.
        if (v.minutes > 0 && x.activityType === 'milestone') { x.activityType = 'task'; x.milestoneKind = undefined }
      }
      if (shows(v.remaining, x.remainingDuration)) x.remainingMinutes = v.remaining
      if (sameDay(v.startAt, x.actualStart)) x.actualStartAt = v.startAt as string
      if (sameDay(v.finishAt, x.actualFinish)) x.actualFinishAt = v.finishAt as string
      if (sameDay(v.constraintAt, x.constraintDate)) x.constraintAt = v.constraintAt as string
      const k = v.constraint2 as { type?: string; date?: string; at?: string } | undefined
      if (k && (CONSTRAINT_TYPES as readonly string[]).includes(k.type ?? '') && isDay(k.date)) { x.constraint2Type = k.type; x.constraint2Date = k.date; x.constraint2At = sameDay(k.at, k.date) ? k.at! : null }
      if (isDay(v.resume)) x.resumeDate = v.resume
      if (isDay(v.suspend)) x.suspendDate = v.suspend
      if (isDay(v.externalStart)) x.externalEarlyStart = v.externalStart
      if (isDay(v.externalFinish)) x.externalLateFinish = v.externalFinish
    } else if (kind === 'Link') {
      const r = links.get(`${byCode.get(item)?.id}>${byCode.get(b)?.id}>${v.type}`)?.find(l => l.lagMinutes == null && round2(l.lag) === round2(Number(v.lag)))
      if (!r) continue
      if (minutes(v.minutes)) r.lagMinutes = v.minutes
      if ((LAG_CALENDARS as readonly unknown[]).includes(v.calendar)) r.lagCalendar = v.calendar as LagCalendar
    }
  }
  return options
}
