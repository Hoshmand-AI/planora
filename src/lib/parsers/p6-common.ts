// What the P6 XER and P6 XML parsers (and, for calendars and dates, the MS Project one) share, so one
// project gives the same schedule whichever way it was exported.

import type { Activity } from '@/lib/db'
import type { ConstraintType, CriticalRule, LagCalendar, LinkType, Weekday, WbsNode, WorkCalendar, WorkPeriod } from '@/lib/planning/types'
import { CALENDAR_24H, compileMinuteCalendar, instantText, timedInstant } from '@/lib/planning/minute-calendar'
import type { ExceptionCollector } from './exceptions'
import { constraintFromLabel, isoDatePrefix, MAX_DURATION_DAYS, round2, type FileTimes } from './types'

/* ─── dates and hours ───────────────────────────────────── */

/** "2026-03-02 08:00" → "2026-03-02T08:00"; null when the value has no readable date or no time of day. */
export function isoAt(s: string | null | undefined): string | null {
  const day = isoDatePrefix(s)
  const m = day ? /^\S+?[T ]+(\d{1,2}):(\d{2})/.exec(s!.trim()) : null
  return m && +m[1] < 24 && +m[2] < 60 ? `${day}T${m[1].padStart(2, '0')}:${m[2]}` : null
}
/** The date with its time where the file gives one, else the date alone. */
export const isoAtOrDay = (s: string | null | undefined): string | null => isoAt(s) ?? isoDatePrefix(s)

const MAX_MINUTES = MAX_DURATION_DAYS * 1440
/** Hours as whole working minutes, within what a schedule can hold. */
export const minutesOf = (hours: number | null | undefined): number | null =>
  (hours == null || !Number.isFinite(hours) ? null : Math.max(-MAX_MINUTES, Math.min(MAX_MINUTES, Math.round(hours * 60))))

/* ─── calendars ─────────────────────────────────────────── */

/** A working period in minutes from midnight; 1440 = the end of the day. */
export type Span = [number, number]
const DAY = 1440
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

/** A period as spans of its own day: one that closes at midnight ends at 24:00, one that runs past it is worked early the same day too. */
export const spansOf = (from: number, to: number): Span[] => (to > from ? [[from, Math.min(to, DAY)]] : [[from, DAY], ...(to > 0 ? [[0, to] as Span] : [])])
export const periodsText = (spans: Span[]): WorkPeriod[] => [...spans].sort((a, b) => a[0] - b[0]).map(([f, t]) => ({ from: hm(f), to: hm(t) }))
export const spanHours = (spans: Span[]): number => spans.reduce((n, [f, t]) => n + t - f, 0) / 60
const same = (a: Span[], b: Span[]) => JSON.stringify(periodsText(a)) === JSON.stringify(periodsText(b))

export interface CalendarSource {
  id: string
  name: string
  /** The file's "hours per day" setting: what one day means on screen, not what a shift works */
  hoursPerDay?: number | null
  /** Working periods per weekday (0 = Sunday); null = the file gives no work week (Monday to Friday assumed) */
  week: (Span[] | undefined)[] | null
  /** Dated exceptions with their working periods; none = no work */
  dated: Map<string, Span[]>
}

/**
 * A calendar with everything the calculation needs: the periods of each weekday where they differ, and
 * exceptions with their own hours. `hoursPerDay` stays the file's setting.
 */
export function calendarFrom(src: CalendarSource): WorkCalendar {
  const week = Array.from({ length: 7 }, (_, d) => src.week?.[d] ?? [])
  const workDays = (src.week ? [0, 1, 2, 3, 4, 5, 6].filter(d => week[d].length) : [1, 2, 3, 4, 5]) as Weekday[]
  // The periods of the longest work day stand for "a work day" (hours per day comes from it when the file gives none).
  let typical: Span[] = []
  for (const d of workDays) if (spanHours(week[d]) > spanHours(typical)) typical = week[d]
  const derived = round2(spanHours(typical))
  const holidays: string[] = [], extraWorkDays: string[] = [], exceptions: NonNullable<WorkCalendar['exceptions']> = []
  for (const [date, spans] of [...src.dated].sort(([a], [b]) => a.localeCompare(b))) {
    const wd = new Date(date + 'T00:00:00Z').getUTCDay() as Weekday
    const works = workDays.includes(wd)
    if (!spans.length) { if (works) holidays.push(date); continue }
    if (!works) extraWorkDays.push(date)
    if (!same(spans, works && week[wd].length ? week[wd] : typical)) exceptions.push({ date, times: periodsText(spans) })
  }
  const uneven = workDays.some(d => week[d].length && !same(week[d], typical))
  return {
    id: src.id, name: src.name, workDays,
    hoursPerDay: src.hoursPerDay && src.hoursPerDay > 0 ? src.hoursPerDay : derived > 0 ? derived : 8,
    holidays,
    ...(extraWorkDays.length ? { extraWorkDays } : {}),
    ...(typical.length ? { workTimes: periodsText(typical) } : {}),
    ...(uneven ? { dayTimes: week.map(periodsText) } : {}),
    ...(exceptions.length ? { exceptions } : {}),
    sourceName: src.name,
  }
}

/** Hours of the calendar's longest work day when they differ from its hours-per-day setting, else null. */
export function shiftHoursIfDifferent(cal: WorkCalendar): number | null {
  const h = (cal.workTimes ?? []).reduce((n, p) => n + (toMin(p.to) - toMin(p.from)) / 60, 0)
  return h > 0 && Math.abs(h - cal.hoursPerDay) > 0.01 ? round2(h) : null
}
const toMin = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3, 5)
export const SHIFT_HOURS_NOTE = 'The calendar works other hours than its "hours per day" setting. Dates follow the hours it works; days of duration and float are shown in its setting, as P6 shows them'

/* ─── scheduling options ────────────────────────────────── */

/** P6 "Calendar for scheduling relationship lag" (XER rcal_…, P6 XML in words); null when not recognized. */
export function lagCalendarFrom(v: string | null | undefined): LagCalendar | null {
  const t = (v ?? '').toLowerCase()
  if (/24/.test(t)) return '24h'
  if (/succ/.test(t)) return 'successor'
  if (/pred/.test(t)) return 'predecessor'
  return /proj|default/.test(t) ? 'project' : null
}
/** The calendar lags of a relationship are counted on, among the parsed calendars. */
export function lagCalendarOf(option: LagCalendar, pred: WorkCalendar | undefined, succ: WorkCalendar | undefined, project: WorkCalendar | undefined): WorkCalendar | undefined {
  return option === '24h' ? CALENDAR_24H : option === 'successor' ? succ : option === 'project' ? project : pred
}

/** P6's critical definition: longest path, or total float at or below a number of hours. Undefined = the usual 0. */
export function criticalRuleFrom(pathType: string | null | undefined, floatHours: number | null | undefined): CriticalRule | undefined {
  if (/driv|longest/i.test(pathType ?? '')) return { kind: 'longest_path' }
  return floatHours && floatHours > 0 ? { kind: 'float', maxHours: floatHours } : undefined
}

/* ─── other projects ────────────────────────────────────── */

/**
 * The earliest start a relationship from another project allows, worked out from that activity's dates in
 * the file (yyyy-mm-ddTHH:MM); null when the date it needs is not there.
 */
export function externalStartFrom(i: { type: LinkType; lagMinutes: number; start: string | null; finish: string | null; lagCalendar: WorkCalendar; calendar: WorkCalendar; minutes: number }): string | null {
  const from = timedInstant(i.type === 'SS' || i.type === 'SF' ? i.start : i.finish)
  if (from === null) return null
  const lc = compileMinuteCalendar(i.lagCalendar), c = compileMinuteCalendar(i.calendar), lag = i.lagMinutes
  let t = lag > 0 ? lc.add(lc.next(from), lag - 1) + 1 : lag < 0 ? lc.add(lc.prev(from - 1), lag + 1) : from
  if ((i.type === 'FF' || i.type === 'SF') && i.minutes > 0) t = c.add(c.prev(t - 1), 1 - i.minutes)
  return instantText(t)
}

export interface OutsideLink {
  /** "A900 → A100", for messages */
  id: string
  type: LinkType
  lagHours: number
  successor: Activity
  /** The predecessor's dates and calendar when its project is in the file too */
  other: { calendarId: string | null; start: string | null; finish: string | null } | null
}
/**
 * Relationships from work outside the imported project. P6 holds the successor at the date that work gives
 * (External Early Start once the link is lost); without that date it is worked out from the other project's
 * activity when it is in the file, else the file's own early start stands for it. Sets `externalEarlyStart`.
 */
export function outsideLinks(ctx: { ignored: boolean; lagCalendar: LagCalendar; notes: ImportNotes; fileTimes: Record<string, FileTimes>; calendarOf: (id: string | null | undefined) => WorkCalendar | undefined }): (l: OutsideLink) => void {
  const { notes, calendarOf } = ctx
  /** Activities whose external date is the file's own, not worked out here */
  const given = new Map<Activity, boolean>()
  return ({ id, type, lagHours, successor: succ, other }) => {
    if (ctx.ignored) { notes.add('content', 'outside-ignored', id, (n, eg) => `${plural(n, 'relationship')} from other projects ${n === 1 ? 'is' : 'are'} left out, as the file's scheduling options say (${eg}).`); return }
    const say = (how: string, text: string) => notes.add('dates', `outside-${how}`, id, (n, eg) => `${plural(n, 'relationship comes', 'relationships come')} from work in other projects (${eg}). ${text}`)
    if (!given.has(succ)) given.set(succ, !!succ.externalEarlyStart)
    if (given.get(succ)) return say('file', 'The work after them is held at the external early start in the file.')
    if (succ.status !== 'not_started') return say('started', 'The work after them has started, so they no longer hold it.')
    const calendar = calendarOf(succ.calendarId), lagCal = lagCalendarOf(ctx.lagCalendar, calendarOf(other?.calendarId), calendar, calendarOf(null))
    const from = other && calendar && lagCal
      ? externalStartFrom({ type, lagMinutes: minutesOf(lagHours) ?? 0, lagCalendar: lagCal, calendar, minutes: succ.durationMinutes ?? 0, start: other.start, finish: other.finish }) : null
    const date = from ?? ctx.fileTimes[succ.id]?.earlyStart ?? succ.earlyStart
    if (date && (!succ.externalEarlyStart || date > succ.externalEarlyStart)) succ.externalEarlyStart = date
    if (from) say('project', 'The work after them is held at the dates of those projects in this file.')
    else if (date) say('own', 'Those projects are not in this file, so the work after them does not start before the early start P6 gave it.')
    else say('unknown', 'Nothing in the file says when that work ends, so the work after them may show too early.')
  }
}
/**
 * Relationships to work outside the imported project: they are not followed. The external late finish the file
 * gives still limits float before them; without one float may be larger than in P6, and the upload says so.
 */
export function outgoingLinks(ctx: { ignored: boolean; notes: ImportNotes; ex: ExceptionCollector; field: string; disposition: 'dropped' | 'preserved_in_raw' }): (links: { from: Activity; to: string }[]) => void {
  const { notes, ex, ignored } = ctx
  return links => {
    if (!links.length) return
    ex.add({ severity: 'warning', entity: 'relationship', field: ctx.field, disposition: ctx.disposition, count: links.length, examples: links.map(l => `${l.from.activityId} -> ${l.to}`),
      message: ignored ? "Relationships to other projects are left out, as the file's scheduling options say" : 'Relationships to work in other projects are not followed; the activity\'s external late finish is used when the file gives one' })
    for (const { from, to } of links) {
      // Finished work has no float to overstate.
      if (from.status === 'complete') continue
      const id = `${from.activityId} → ${to}`
      if (ignored) notes.add('content', 'outgoing-ignored', id, (n, eg) => `${plural(n, 'relationship')} to other projects ${n === 1 ? 'is' : 'are'} left out, as the file's scheduling options say (${eg}).`)
      else if (from.externalLateFinish) notes.add('dates', 'outgoing-file', id, (n, eg) => `${plural(n, 'relationship leads', 'relationships lead')} to work in other projects (${eg}). The work before them is limited by the external late finish in the file.`)
      else notes.add('dates', 'outgoing-open', id, (n, eg) => `${plural(n, 'relationship leads', 'relationships lead')} to work in other projects (${eg}). ${n === 1 ? 'It is' : 'They are'} not followed and the file gives no external late finish, so float before ${n === 1 ? 'it' : 'them'} can be larger than in P6.`)
    }
  }
}
export const outsideLinkNote = (ignored: boolean) => (ignored ? "Relationships from other projects are left out, as the file's scheduling options say" : 'Relationship from an activity outside the imported project; the date it gives is used instead of the link')

/* ─── constraints ───────────────────────────────────────── */

/** A P6 constraint with its date and time; null (and reported) when RunF9 cannot use it. `fields` name the type and date for the report. */
export function p6Constraint(label: string, dateText: string, code: string, fields: { type: string; date: string }, notes: ImportNotes, ex: ExceptionCollector): { type: ConstraintType; date: string; at: string | null } | null {
  if (!label || /^\s*<?none>?\s*$/i.test(label)) return null
  const mapped = constraintFromLabel(label)
  if (mapped === 'ALAP') {
    notes.add('dates', 'alap', code, (n, eg) => `As Late As Possible is not modeled; ${plural(n, 'activity is', 'activities are')} scheduled as soon as possible (${eg}).`)
    ex.add({ severity: 'loss', entity: 'constraint', field: `${fields.type}=${label}`, disposition: 'dropped', example: code, message: 'As Late As Possible is not modeled; the activity is scheduled as soon as possible' })
    return null
  }
  const date = isoDatePrefix(dateText)
  if (mapped && date) return { type: mapped, date, at: isoAt(dateText) }
  if (mapped) {
    notes.add('dates', 'constraint-date', code, (n, eg) => `${plural(n, 'constraint has', 'constraints have')} no date and ${n === 1 ? 'was' : 'were'} ignored (${eg}).`)
    ex.add({ severity: 'loss', entity: 'constraint', field: fields.date, disposition: 'dropped', example: code, message: 'Constraint without a date was ignored' })
  } else {
    notes.add('dates', 'constraint-type', `${code}: ${label}`, (n, eg) => `${plural(n, 'constraint is', 'constraints are')} of a type RunF9 does not know and ${n === 1 ? 'was' : 'were'} ignored (${eg}).`)
    ex.add({ severity: 'loss', entity: 'constraint', field: fields.type, disposition: 'dropped', example: `${code} (${label})`, message: 'Unrecognized constraint type was ignored' })
  }
  return null
}

/* ─── work breakdown structure ──────────────────────────── */

/** The nodes in the source's order, parents before their children; `seq` is the position. A parent not in the list (or a loop) makes a top node. */
export function orderWbs(nodes: { id: string; parentId: string | null; code: string; name: string; seq?: number | null }[]): WbsNode[] {
  const byId = new Map(nodes.map(n => [n.id, n]))
  const under = new Map<string | null, typeof nodes>()
  for (const n of nodes) {
    const parent = n.parentId && n.parentId !== n.id && byId.has(n.parentId) ? n.parentId : null
    under.set(parent, [...(under.get(parent) ?? []), n])
  }
  const out: WbsNode[] = [], seen = new Set<string>()
  const walk = (parentId: string | null, list: typeof nodes) => {
    const stack = [...list].sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || 0).reverse().map(n => ({ n, parentId }))
    while (stack.length) {
      const { n, parentId: p } = stack.pop()!
      if (seen.has(n.id)) continue
      seen.add(n.id)
      out.push({ id: n.id, parentId: p, code: n.code, name: n.name, seq: out.length })
      const kids = [...(under.get(n.id) ?? [])].sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || 0)
      for (const k of kids.reverse()) stack.push({ n: k, parentId: n.id })
    }
  }
  walk(null, under.get(null) ?? [])
  // Nodes that only reach each other (a loop in a damaged file): kept, from the first one on.
  for (const n of nodes) if (!seen.has(n.id)) walk(null, [n])
  return out
}

/* ─── import messages ───────────────────────────────────── */

/** Order of the messages after an upload: what can move dates first, what is only good to know last. */
export type NoteRank = 'dates' | 'content' | 'info'
const RANKS: NoteRank[] = ['dates', 'content', 'info']
/** Import messages, one line per subject with a count and a few examples instead of a line per activity. */
export class ImportNotes {
  private readonly groups = new Map<string, { rank: NoteRank; ids: string[]; text: (n: number, examples: string) => string }>()
  add(rank: NoteRank, key: string, id: string | null, text: (n: number, examples: string) => string): void {
    const g = this.groups.get(key) ?? { rank, ids: [], text }
    g.ids.push(id ?? '')
    this.groups.set(key, g)
  }
  line(rank: NoteRank, text: string): void { this.add(rank, `line:${text}`, null, () => text) }
  lines(): string[] {
    return RANKS.flatMap(r => [...this.groups.values()].filter(g => g.rank === r).map(g => {
      const named = g.ids.filter(Boolean)
      return g.text(g.ids.length, `${named.slice(0, 5).join(', ')}${named.length > 5 ? ` and ${named.length - 5} more` : ''}`)
    }))
  }
}
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
