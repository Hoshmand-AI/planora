// The CALENDARS and PROJECT SETTINGS sheets of RunF9's own "Excel for import" workbook
// (src/lib/export/xlsx.ts). A spreadsheet has nowhere else to say how many hours a calendar works, its
// holidays, the data date or how out-of-sequence progress is scheduled, so without them the same
// schedule comes back with other dates. P6 and MS Project do not read these sheets. Pure.

import { EXACT_SHEET } from './exact-sheet'
import type { ProgressMode, WorkCalendar, Weekday } from '@/lib/planning/types'

export const CALENDAR_SHEET = 'CALENDARS'
export const SETTINGS_SHEET = 'PROJECT SETTINGS'
export const CALENDAR_COLUMNS = ['Calendar', 'Work Days', 'Hours per Day', 'Holidays', 'Extra Work Days'] as const
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
/** Dates per cell: an Excel cell holds 32,767 characters, so a long list continues on another row. */
const PER_ROW = 1500

type Grid = readonly (readonly unknown[])[]
const text = (v: unknown) => (v == null ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).trim())
const isoList = (v: unknown) => text(v).split(/[,;\s]+/).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x))

/** Rows of the CALENDARS sheet (ISO dates, which Excel leaves as text inside a list). */
export function calendarSheetRows(calendars: WorkCalendar[]): (string | number)[][] {
  return calendars.flatMap(c => {
    const extra = c.extraWorkDays ?? []
    const n = Math.max(1, Math.ceil(c.holidays.length / PER_ROW), Math.ceil(extra.length / PER_ROW))
    return Array.from({ length: n }, (_, i) => [c.name, [...c.workDays].sort((a, b) => a - b).map(d => DAYS[d]).join(', '), c.hoursPerDay,
      c.holidays.slice(i * PER_ROW, (i + 1) * PER_ROW).join(', '), extra.slice(i * PER_ROW, (i + 1) * PER_ROW).join(', ')])
  })
}

export interface ProjectSettings { projectStart?: string | null; dataDate?: string | null; progressMode?: ProgressMode | null; mustFinishBy?: string | null; defaultCalendar?: string | null }
export function settingsSheetRows(s: ProjectSettings): [string, string][] {
  return [['Project Start', s.projectStart ?? ''], ['Data Date', s.dataDate ?? ''], ['Out-of-sequence Progress', s.progressMode === 'override' ? 'Progress override' : 'Retained logic'], ['Must Finish By', s.mustFinishBy ?? ''], ['Default Calendar', s.defaultCalendar ?? '']]
}

/** The calendars by name, or null when the workbook has no readable CALENDARS sheet. */
export function readCalendarSheet(sheets: { name: string; grid: Grid }[]): Map<string, WorkCalendar> | null {
  const s = sheets.find(x => x.name.trim().toUpperCase() === CALENDAR_SHEET)
  const at = s ? s.grid.findIndex(r => CALENDAR_COLUMNS.every((c, i) => text(r[i]).toLowerCase() === c.toLowerCase())) : -1
  if (!s || at < 0) return null
  const out = new Map<string, WorkCalendar>()
  for (const r of s.grid.slice(at + 1)) {
    const name = text(r[0])
    const workDays = text(r[1]).split(/[,;\s]+/).map(d => DAYS.findIndex(x => x.toLowerCase() === d.slice(0, 3).toLowerCase())).filter(d => d >= 0) as Weekday[]
    const hoursPerDay = Number(text(r[2]))
    if (!name || !workDays.length || !(hoursPerDay > 0 && hoursPerDay <= 24)) continue
    const had = out.get(name)
    const holidays = [...(had?.holidays ?? []), ...isoList(r[3])], extra = [...(had?.extraWorkDays ?? []), ...isoList(r[4])]
    out.set(name, { id: name, name, workDays: [...new Set(workDays)], hoursPerDay, holidays, sourceName: name, ...(extra.length ? { extraWorkDays: extra } : {}) })
  }
  return out.size ? out : null
}

export function readSettingsSheet(sheets: { name: string; grid: Grid }[]): ProjectSettings | null {
  const s = sheets.find(x => x.name.trim().toUpperCase() === SETTINGS_SHEET)
  if (!s) return null
  const rows = new Map(s.grid.map(r => [text(r[0]).toLowerCase(), text(r[1])]))
  const date = (k: string) => { const v = rows.get(k) ?? ''; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null }
  if (!rows.has('data date')) return null
  return { projectStart: date('project start'), dataDate: date('data date'), mustFinishBy: date('must finish by'), defaultCalendar: rows.get('default calendar') || null, progressMode: /override/i.test(rows.get('out-of-sequence progress') ?? '') ? 'override' : 'retained' }
}

/** Sheets the importer reads for these purposes (never reported as ignored). */
export const isRunF9InfoSheet = (name: string) => [CALENDAR_SHEET, SETTINGS_SHEET, EXACT_SHEET].includes(name.trim().toUpperCase())
