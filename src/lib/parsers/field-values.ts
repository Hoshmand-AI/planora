// Dates, numbers, durations and lags as people type them in spreadsheets and printed schedules. Everything that
// cannot be read from one cell alone (day/month order, decimal comma) is decided once for the whole file here and
// passed on as a parameter, so two uploads read at the same time never affect each other.

import type { Relationship } from '@/lib/db'
import type { WorkCalendar } from '@/lib/planning/types'
import { addCalendarDays, countWorkDaysInclusive, isValidDate, workDaysBetween } from '@/lib/planning/calendar'
import { isoFromUtcDate, round2, serialToIso } from './types'

export type Cell = string | number | boolean | Date | null

export function cellText(v: Cell | undefined): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return isoFromUtcDate(v) ?? ''
  return String(v).trim()
}

/* ─── numbers ───────────────────────────────────────────── */

/** "2,5" is two and a half: one comma followed by one or two digits. */
const DECIMAL_COMMA = /^\s*[+-]?\s*(?:\d+,\d{1,2}|0,\d+)\s*(?:%|[a-z]+\.?)?\s*\??\s*$/i
/** "1,250" is a thousands separator, unless the rest of the file writes decimals with a comma. */
const GROUPED = /^\s*[+-]?\s*[1-9]\d{0,2}(?:,\d{3})+\s*(?:%|[a-z]+\.?)?\s*\??\s*$/i
/** "1.250" is one and a quarter, unless the file has shown that it writes decimals with a comma. */
const POINT_GROUPED = /^\s*[+-]?\s*[1-9]\d{0,2}(?:\.\d{3})+\s*(?:%|[a-z]+\.?)?\s*\??\s*$/i
/** A number with its unit is short. A longer cell is no number, and long runs of spaces or digits would take these patterns minutes. */
const number = (s: string, re: RegExp) => { const t = s.trim(); return t.length <= 60 && re.test(t) }
export const usesDecimalComma = (s: string) => number(s, DECIMAL_COMMA)
export const looksGrouped = (s: string) => number(s, GROUPED)
export const looksPointGrouped = (s: string) => number(s, POINT_GROUPED)

/** How a file writes numbers. */
export interface NumberStyle {
  /** A single comma is the decimal sign, also before three digits */
  decimalComma?: boolean
  /** A point before three digits separates thousands: only when cells of the file prove the decimal comma */
  pointGroups?: boolean
}

/** A written number with its separators resolved; null when it is not a number. */
export function parseNumber(s: string, { decimalComma = false, pointGroups = false }: NumberStyle = {}): number | null {
  let t = s.replace(/[\s\u00a0]/g, '')
  if (t.includes(',') && t.includes('.')) t = t.lastIndexOf(',') > t.lastIndexOf('.') ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '')
  else if (t.includes(',')) t = /^[+-]?[1-9]\d{0,2}(,\d{3})+$/.test(t) && !(decimalComma && /^[^,]*,\d{3}$/.test(t)) ? t.replace(/,/g, '') : t.replace(',', '.')
  // "0.125" is never a grouped number; "1.234.567" can be nothing else.
  else if ((pointGroups && /^[+-]?[1-9]\d{0,2}\.\d{3}$/.test(t)) || (decimalComma && /^[+-]?[1-9]\d{0,2}(\.\d{3}){2,}$/.test(t))) t = t.replace(/\./g, '')
  return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t) ? parseFloat(t) : null
}

/* ─── durations ─────────────────────────────────────────── */

const DUR_UNITS: Record<string, number> = {
  '': 1, d: 1, dy: 1, dys: 1, day: 1, days: 1, wd: 1, wds: 1,
  h: 1 / 8, hr: 1 / 8, hrs: 1 / 8, hour: 1 / 8, hours: 1 / 8,
  w: 5, wk: 5, wks: 5, week: 5, weeks: 5,
  mo: 20, mos: 20, mon: 20, mons: 20, month: 20, months: 20,
  m: 1 / 480, min: 1 / 480, mins: 1 / 480, minute: 1 / 480, minutes: 1 / 480,
}
/** Elapsed (wall-clock) units of MS Project, and calendar days, in calendar days. */
const ELAPSED_UNITS: Record<string, number> = {
  ed: 1, eday: 1, edays: 1, cd: 1, cds: 1, em: 1 / 1440, emin: 1 / 1440, emins: 1 / 1440, eh: 1 / 24, ehr: 1 / 24, ehrs: 1 / 24, ehour: 1 / 24, ehours: 1 / 24,
  ew: 7, ewk: 7, ewks: 7, eweek: 7, eweeks: 7, emo: 30, emon: 30, emons: 30, emonth: 30, emonths: 30,
}

/** Calendar days as work days: whole days from one day up (as the MS Project reader does), at the calendar's work days a week. */
export function elapsedToWorkDays(calendarDays: number, workDaysPerWeek = 5): number {
  const exact = (calendarDays * workDaysPerWeek) / 7
  if (Math.abs(calendarDays) < 1) return round2(exact)
  return Math.sign(exact) * Math.max(1, Math.round(Math.abs(exact)))
}

/** Calendar days of a duration as work days: those counted from its start when that is known, else the week's share. */
export function calendarSpanWorkDays(calendarDays: number, start: string | null, cal: WorkCalendar): number {
  if (!isValidDate(start) || !Number.isInteger(calendarDays) || calendarDays < 1 || calendarDays > 20000) return elapsedToWorkDays(calendarDays, cal.workDays.length)
  return Math.max(1, countWorkDaysInclusive(start, addCalendarDays(start, calendarDays - 1), cal))
}

export interface DurationValue {
  days: number
  /** Unit as written, '' when the number stood alone */
  unit: string
  /** Set when the value was in elapsed units: the calendar days it stands for */
  elapsedDays?: number
}

/** Reads "10d", "10", "80h" (8-hour days), "2w", "1,5 days", "10d 4h", "28 edays". null if blank or unreadable. */
export function readDuration(v: Cell | undefined, opts: NumberStyle & { workDaysPerWeek?: number } = {}): DurationValue | null {
  if (v === null || v === undefined || v instanceof Date || typeof v === 'boolean') return null
  if (typeof v === 'number') return isFinite(v) ? { days: v, unit: '' } : null
  const s = v.toLowerCase().replace(/\?/g, '').replace(/[\s\u00a0]+/g, ' ').trim()
  if (!s || s.length > 60) return null
  const two = s.match(/^([+-]?[\d.,]+) ?([a-z]+) (\d[\d.,]*) ?([a-z]+)$/)
  if (two) {
    const a = readDuration(`${two[1]}${two[2]}`, opts), b = readDuration(`${two[3]}${two[4]}`, opts)
    return a && b && !a.elapsedDays && !b.elapsedDays ? { days: round2(a.days + (a.days < 0 ? -b.days : b.days)), unit: a.unit } : null
  }
  const m = s.match(/^([+-]? ?[\d.,][\d.,]*) ?(calendar |cal\.? |work |working )?([a-z]*)\.?$/)
  if (!m) return null
  const n = parseNumber(m[1], opts)
  if (n === null) return null
  const unit = m[3]
  const elapsed = m[2]?.startsWith('cal') && /^(d|days?)$/.test(unit) ? 1 : ELAPSED_UNITS[unit]
  if (elapsed !== undefined) return { days: elapsedToWorkDays(n * elapsed, opts.workDaysPerWeek), unit: unit || 'ed', elapsedDays: n * elapsed }
  const per = DUR_UNITS[unit]
  return per === undefined ? null : { days: round2(n * per), unit }
}

/** "10d" / "10" / "80h" (8h days) / "2w" / "1.5 days" / "-3d" → work days. null if unparseable/blank. */
export function parseDurationDays(v: Cell | undefined, opts: NumberStyle & { workDaysPerWeek?: number } = {}): number | null {
  return readDuration(v, opts)?.days ?? null
}

/**
 * An elapsed lag in work days of the predecessor's calendar (the calendar the engine applies lags on). With the
 * predecessor's date in the file the work days are counted; without it, the calendar's share of the week is used.
 */
export function elapsedLagDays(calendarDays: number, type: Relationship['type'], pred: { start: string | null; finish: string | null; startMilestone?: boolean }, cal: WorkCalendar): number {
  const fromFinish = (type === 'FS' || type === 'FF') && !pred.startMilestone
  const at = fromFinish ? pred.finish : pred.start ?? (pred.startMilestone ? pred.finish : null)
  if (!isValidDate(at) || !Number.isInteger(calendarDays) || Math.abs(calendarDays) > 20000) return elapsedToWorkDays(calendarDays, cal.workDays.length || 7)
  // From a finish the clock starts at the end of that day; from a start, at its beginning.
  const from = fromFinish ? at : addCalendarDays(at, -1)
  return workDaysBetween(from, addCalendarDays(from, calendarDays), cal)
}

/* ─── dates ─────────────────────────────────────────────── */

export type DateOrder = 'mdy' | 'dmy'
/** How the file writes all-number dates: with slashes or dashes, and with dots. */
export interface DateStyle { order: DateOrder; dots: DateOrder }
export const US_DATES: DateStyle = { order: 'mdy', dots: 'dmy' }

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }

function ymd(y: number, m: number, d: number): string | null {
  if (y < 100) y += y < 70 ? 2000 : 1900
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return isoFromUtcDate(dt)
}

/** P6 marks actual dates with "A" and constrained ones with "*"; MS Project prints the weekday first. A date is short: of a longer cell (a date and a remark) only the start is read. */
const bareDateText = (s: string) => s.trim().slice(0, 60).replace(/\s+A$/, '').replace(/\*+$/, '').trim().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i, '')

/** The parts of an all-number date whose day/month order the text alone does not settle. */
function numericDate(s: string): { first: number; second: number; year: number; dots: boolean } | null {
  const t = bareDateText(s)
  let m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/) ?? t.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\b/)
  if (m) return { first: +m[1], second: +m[2], year: +m[3], dots: false }
  m = t.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})\b/)
  return m ? { first: +m[1], second: +m[2], year: +m[3], dots: true } : null
}

/**
 * Excel Date cells, serial numbers, ISO, all-number dates in the file's order (m/d/yyyy unless `style` says
 * otherwise; dd.mm.yyyy), "01-Mar-26" (P6), "Mon 3/2/26" (MSP), "March 2, 2026".
 */
export function parseDateCell(v: Cell | undefined, style: DateStyle = US_DATES): string | null {
  if (v === null || v === undefined || typeof v === 'boolean') return null
  if (v instanceof Date) return isoFromUtcDate(v)
  if (typeof v === 'number') return v > 20000 && v < 80000 ? serialToIso(v) : null
  const s = bareDateText(v)
  if (!s || isBlankDate(s)) return null
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) return ymd(+m[1], +m[2], +m[3])
  const n = numericDate(s)
  if (n) return (n.dots ? style.dots : style.order) === 'dmy' ? ymd(n.year, n.second, n.first) : ymd(n.year, n.first, n.second)
  m = s.match(/^(\d{1,2})[-\s]([a-z]{3})[a-z]*\.?[-\s,]+(\d{2,4})\b/i)
  if (m && MONTHS[m[2].toLowerCase()]) return ymd(+m[3], MONTHS[m[2].toLowerCase()], +m[1])
  m = s.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{2,4})\b/i)
  if (m && MONTHS[m[1].toLowerCase()]) return ymd(+m[3], MONTHS[m[1].toLowerCase()], +m[2])
  if (/^\d{5}(\.\d+)?$/.test(s)) return parseDateCell(parseFloat(s))
  return null
}

/** Text that means "no date" rather than a date that could not be read. */
export function isBlankDate(v: Cell | undefined): boolean {
  if (v === 0) return true
  const s = cellText(v)
  return !s || /^(n\/?a|[-\u2013\u2014]+|none|nil|null)$/i.test(s)
}

/** One row's dates, for deciding the file's day/month order. `days` is the duration in work days, its unit applied. */
export interface DateSample { texts: (Cell | undefined)[]; start?: Cell; finish?: Cell; days?: number | null; /** The date stands above the table, not in a row of it */ title?: boolean }

export interface DateReading {
  style: DateStyle
  /** What the user must be told about how the dates were read; null when the text settled it as US dates (or there were none) */
  note: string | null
}

/** Mon–Fri days from a to b, both counted; 0 when b is before a. */
export function weekdaysInclusive(a: string, b: string): number {
  if (!isValidDate(a) || !isValidDate(b) || b < a) return 0
  const s = Date.parse(a + 'T00:00:00Z'), days = Math.round((Date.parse(b + 'T00:00:00Z') - s) / 86_400_000) + 1
  const full = Math.floor(days / 7)
  let n = full * 5
  for (let i = full * 7; i < days; i++) { const wd = new Date(s + i * 86_400_000).getUTCDay(); if (wd !== 0 && wd !== 6) n++ }
  return n
}

/**
 * Decides, once for the file, whether all-number dates are month/day or day/month: a first number above 12 can
 * only be a day. When every date could be either, month/day is kept unless the rows clearly read better as day/month
 * (finishes after starts, spans that match the durations) and the durations then agree with the dates.
 */
export function readDateStyle(samples: DateSample[]): DateReading {
  let firstBig = '', secondBig = '', any = '', anyTitle = '', dotAny = '', dotFirstBig = false, dotSecondBig = false
  for (const s of samples) {
    for (const v of s.texts) {
      if (typeof v !== 'string') continue
      const n = numericDate(v)
      if (!n || (n.first > 12 && n.second > 12)) continue
      if (n.dots) { dotAny ||= v.trim(); dotFirstBig ||= n.first > 12; dotSecondBig ||= n.second > 12; continue }
      if (s.title) anyTitle ||= v.trim()
      else any ||= v.trim()
      if (n.first > 12) firstBig ||= v.trim()
      if (n.second > 12) secondBig ||= v.trim()
    }
  }
  const dots: DateOrder = dotSecondBig && !dotFirstBig ? 'mdy' : 'dmy'
  const notes: string[] = []
  let order: DateOrder = 'mdy'
  const shown = (text: string, style: DateStyle) => { const iso = parseDateCell(text, style); return iso ? `${text} = ${longDate(iso)}` : text }
  /** One mistyped date must not turn a whole file round: the other rows' durations decide against it when they clearly can. */
  const typo = !!firstBig !== !!secondBig && outvoted(samples, { order: firstBig ? 'dmy' : 'mdy', dots }, { order: firstBig ? 'mdy' : 'dmy', dots })
  if (typo) {
    order = firstBig ? 'mdy' : 'dmy'
    const [us, eu] = ['month/day/year', 'day/month/year'], odd = firstBig || secondBig
    notes.push(`Dates were read as ${firstBig ? us : eu}, because that order fits the durations. ${odd} can only be ${firstBig ? eu : us}, so it was left blank; correct it in the file and upload it again.`)
  } else if (firstBig && !secondBig) {
    order = 'dmy'
    notes.push(`Dates were read as day/month/year, because some can only be that (${shown(firstBig, { order, dots })}).`)
  } else if (firstBig && secondBig) {
    notes.push(`This file mixes day/month and month/day dates (${firstBig} and ${secondBig}). They were read as month/day/year; check every date, and save them as real dates or yyyy-mm-dd.`)
  } else if (any && !secondBig) {
    const fits = samples.map(s => [fit(s, { order: 'mdy', dots }), fit(s, { order: 'dmy', dots })]).filter((f): f is [number, number] => f[0] !== null && f[1] !== null)
    const us = fits.filter(([m, d]) => m > d).length, eu = fits.filter(([m, d]) => d > m).length
    if (eu >= Math.max(1, fits.length * 0.1) && eu >= us * 2 && !durationsDisagree(samples, { order: 'dmy', dots })) order = 'dmy'
    const why = us === eu ? 'nothing in the file shows which it is' : order === 'dmy' || us > eu ? 'that order fits the durations and finish dates' : 'the durations and finish dates do not clearly show another order'
    notes.push(`Every date could be month/day or day/month; they were read as ${order === 'dmy' ? 'day/month/year' : 'month/day/year'} (${shown(any, { order, dots })}), because ${why}. Check a date you know.`)
  }
  else if (anyTitle && !secondBig) {
    const iso = parseDateCell(anyTitle, { order, dots }), other = parseDateCell(anyTitle, { order: 'dmy', dots })
    if (iso !== other) notes.push(`The date above the table, ${shown(anyTitle, { order, dots })}, was read as month/day/year. Check it.`)
  }
  if (dotAny) notes.push(`Dates with dots were read as ${dots === 'dmy' ? 'day.month.year' : 'month.day.year'} (${shown(dotAny, { order, dots })}).`)
  return { style: { order, dots }, note: notes.length ? notes.join(' ') : null }
}

const longDate = (iso: string) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/** How well an order explains one row: a finish on or after its start, and a span close to the duration. Null without text dates. */
function fit(s: DateSample, style: DateStyle): number | null {
  if (typeof s.start !== 'string' && typeof s.finish !== 'string') return null
  const a = parseDateCell(s.start, style), b = parseDateCell(s.finish, style)
  if (!a || !b) return null
  if (b < a) return -2
  if (s.days == null || !(s.days >= 0)) return 1
  const { work, all } = spanOf(a, b)
  return Math.min(Math.abs(work - s.days), Math.abs(all - s.days)) <= Math.max(2, s.days * 0.25) ? 4 : 1
}

const spanOf = (a: string, b: string) => ({ work: weekdaysInclusive(a, b), all: Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1 })

/** A duration far from the days between its dates (wrong unit, or dates in the wrong order). */
export const farFromSpan = (days: number, work: number, all: number) => Math.min(Math.abs(work - days), Math.abs(all - days)) > Math.max(2, 0.5 * Math.min(work, days))
/** Enough rows are off to doubt how the file was read. */
export const manyOff = (off: number, of: number) => off >= 2 && off >= of / 3

/** The check the reader makes after reading (durations against the file's own dates), made before choosing an order. */
function durationsDisagree(samples: DateSample[], style: DateStyle): boolean {
  let off = 0, of = 0
  for (const s of samples) {
    const a = parseDateCell(s.start, style), b = parseDateCell(s.finish, style)
    if (!s.days || !a || !b || b < a) continue
    const { work, all } = spanOf(a, b)
    of++
    if (farFromSpan(s.days, work, all)) off++
  }
  return manyOff(off, of)
}

/**
 * True when the order one or a few dates force (`forced`) contradicts the file's durations while the other order fits
 * them: at least two rows fit the other order, more than the dates it cannot read, and none of the evidence is reversed.
 */
function outvoted(samples: DateSample[], forced: DateStyle, other: DateStyle): boolean {
  const unreadable = samples.filter(s => !s.title && s.texts.some(v => typeof v === 'string' && parseDateCell(v, forced) && !parseDateCell(v, other))).length
  const fits = (style: DateStyle, than: DateStyle) => samples.filter(s => !!s.days && fit(s, style) === 4 && fit(s, than) !== 4).length
  const better = fits(other, forced)
  return better >= 2 && better > unreadable && fits(forced, other) <= unreadable && better >= 2 * fits(forced, other) && durationsDisagree(samples, forced) && !durationsDisagree(samples, other)
}

/* ─── data date ─────────────────────────────────────────── */

const DATA_DATE_LABEL = /\b(data\s*date|status\s*date|progress\s*date|cut-?\s*off\s*date|(?:updated?|progress|status|schedule)?\s*as\s+of(?:\s+date)?)\b\s*[:=\u2013-]?\s*/gi
/** Another date than this update's: "Previous Data Date", "Baseline Data Date", "Contract as of". */
const OTHER_DATE = /\b(?:previous|prev\.?|prior|last|baseline|bl\d*|original|contract|next|old)(?:\s+(?:period|month|updated?|schedule|project|revision|contract))*$/i
const DATE_TEXT = /^(?:[a-z]{3,9}\.?,?\s+)?(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[-\s][a-z]{3,9}\.?[-\s,]+\d{2,4}|[a-z]{3,9}\.?\s+\d{1,2},?\s+\d{2,4})(?!\d)/i

export interface StatedDate { label: string; value: Cell }

/**
 * Every date labelled as the data date in the title rows ("Data Date: 16-Mar-26", or the label with the date in a cell
 * to its right). "As of" counts only on its own or after a word for the schedule or its update, and only when no
 * data date is named.
 */
export function findDataDates(rows: (Cell | undefined)[][]): StatedDate[] {
  const named: StatedDate[] = [], asOf: StatedDate[] = []
  for (const row of rows) {
    for (let c = 0; c < row.length; c++) {
      const t = cellText(row[c])
      if (!t || t.length > 200 || row[c] instanceof Date) continue
      const labels = [...t.matchAll(DATA_DATE_LABEL)]
      labels.forEach((m, i) => {
        const before = t.slice(i ? labels[i - 1].index + labels[i - 1][0].length : 0, m.index).trim()
        const weak = /as\s+of(?:\s+date)?$/i.test(m[1])
        if (weak) {
          const words = `${before} ${m[1].replace(/as\s+of.*$/i, '')}`.replace(/\blast(?=\s+(?:up)?dated?\b)/i, '').trim()
          if (OTHER_DATE.test(words.trim()) || (/[a-z]/i.test(words) && !/\b(schedules?|updated?|status|progress)\b/i.test(words))) return
        } else if (OTHER_DATE.test(before)) return
        const rest = t.slice(m.index + m[0].length, labels[i + 1]?.index).trim()
        let value: Cell = rest ? DATE_TEXT.exec(rest)?.[0] ?? rest : null
        for (let k = c + 1; !rest && value === null && k < Math.min(row.length, c + 6); k++) {
          const next = cellText(row[k])
          if (!next || next === t) continue
          if (!(row[k] instanceof Date) && next.search(DATA_DATE_LABEL) >= 0) break
          value = row[k] ?? null
        }
        if (value === null || (weak && !/\d/.test(cellText(value)))) return
        ;(weak ? asOf : named).push({ label: m[1].replace(/\s+/g, ' ').trim(), value })
      })
    }
  }
  return named.length ? named : asOf
}

/** The data date among those stated: the one they agree on, or none with the dates that differ. */
export function agreedDataDate(found: StatedDate[], read: (v: Cell) => string | null): { date: string | null; from: StatedDate | null; differ: string[] } {
  const dated = found.map(from => ({ from, date: read(from.value) })).filter((d): d is { from: StatedDate; date: string } => !!d.date)
  const distinct = [...new Set(dated.map(d => d.date))]
  return distinct.length === 1 ? { date: distinct[0], from: dated[0].from, differ: [] } : { date: null, from: null, differ: distinct }
}
