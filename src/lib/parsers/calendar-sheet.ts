// The CALENDARS, PROJECT SETTINGS and PROJWBS sheets of RunF9's own "Excel for import" workbook
// (src/lib/export/xlsx.ts). A spreadsheet has nowhere else to say how many hours a calendar works, its
// holidays, the data date or how out-of-sequence progress is scheduled, so without them the same
// schedule comes back with other dates. P6 and MS Project do not read the first two. Pure.

import { EXACT_SHEET } from './exact-sheet'
import type { ProgressMode, SourceWbs, WbsNode, WorkCalendar, Weekday } from '@/lib/planning/types'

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

export const WBS_SHEET = 'PROJWBS'
export const WBS_COLUMNS = ['WBS Code', 'WBS Name', 'Parent WBS'] as const

export interface WbsSheet extends SourceWbs {
  /** By the code in the activity sheet (project included): the node, null for the project itself, and the WBS as a P6 file gives it ("A.L1 Level 1") */
  byCode: Map<string, { id: string | null; wbs: string }>
}
/**
 * The WBS of the workbook, or null when it has none that can be read. Codes carry the project first ("HTM-U03.A.L1"), as P6
 * writes them; the project is not part of an activity's WBS, so it is taken off again. MS Project codes need not start with
 * the code above them ("HT-A" under "HT", or one typed by hand): such a node keeps its whole code. No nodes: all work is on the project.
 */
export function readWbsSheet(sheets: { name: string; grid: Grid }[]): WbsSheet | null {
  const s = sheets.find(x => x.name.trim().toUpperCase() === WBS_SHEET)
  const at = s ? s.grid.findIndex(r => WBS_COLUMNS.every((c, i) => text(r[i]).toLowerCase() === c.toLowerCase())) : -1
  if (!s || at < 0) return null
  const rows = s.grid.slice(at + 1).map(r => ({ code: text(r[0]), name: text(r[1]), parent: text(r[2]) })).filter(r => r.code)
  const roots = rows.filter(r => !r.parent)
  if (roots.length !== 1) return null
  const root = roots[0], known = new Set(rows.map(r => r.code))
  const nodes: WbsNode[] = [], byCode: WbsSheet['byCode'] = new Map([[root.code, { id: null, wbs: '' }]])
  for (const r of rows) {
    if (r === root || byCode.has(r.code)) continue
    if (!known.has(r.parent) || !r.code.startsWith(`${root.code}.`) || r.code.length === root.code.length + 1) return null
    const path = r.code.slice(root.code.length + 1), extendsParent = r.code.startsWith(`${r.parent}.`) && r.code.length > r.parent.length + 1
    const short = extendsParent ? r.code.slice(r.parent.length + 1) : path
    nodes.push({ id: r.code, parentId: r.parent === root.code ? null : r.parent, code: short, name: r.name || short, seq: nodes.length, ...(extendsParent ? {} : { fullCode: true }) })
    byCode.set(r.code, { id: r.code, wbs: r.name && r.name !== short ? `${path} ${r.name}` : path })
  }
  return { project: { code: root.code, name: root.name || root.code }, nodes, byCode }
}

/** Sheets the importer reads for these purposes (never reported as ignored). */
export const isRunF9InfoSheet = (name: string) => [WBS_SHEET, CALENDAR_SHEET, SETTINGS_SHEET, EXACT_SHEET].includes(name.trim().toUpperCase())
