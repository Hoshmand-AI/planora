// The Gantt chart's view as its address: filter, search, window, sort, columns, zoom, the open activity and the trace.
// A link or a reload shows the same thing. Values left at their default are not written. Pure.

import { cleanColumns, COLUMN, type ColumnId, type Sort, type SortKey } from './columns'
import type { Filter, GroupBy, WindowId } from './model'

/** Chart width relative to the panel. */
export const ZOOMS = [1, 1.5, 2, 3, 4, 6, 8]

export interface GanttView {
  filter: Filter
  query: string
  window: WindowId
  from: string; to: string
  group: GroupBy
  /** Open groups down to this level: 0 = all closed, 99 = everything; null = the page's own choice */
  level: number | null
  sort: Sort | null
  /** null = this browser's remembered choice, else the default */
  columns: ColumnId[] | null
  zoom: number
  /** Activity ID (the code in the schedule) of the open detail panel */
  activity: string
  /** Activity ID whose driving chain is shown */
  trace: string
  /** DCMA check number whose activities are shown */
  check: number | null
  /** Activity IDs to show (a link from a finding) */
  codes: string[]
}
export const DEFAULT_VIEW: GanttView = { filter: 'all', query: '', window: 'all', from: '', to: '', group: 'wbs', level: null, sort: null, columns: null, zoom: 1, activity: '', trace: '', check: null, codes: [] }
/** More IDs than this do not go in an address; the link says how many it carries. */
export const MAX_LINK_CODES = 100

const one = <T extends string>(v: string | null, all: readonly T[], or: T): T => (all as readonly string[]).includes(v ?? '') ? v as T : or
const isDate = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : '')
const text = (v: string | null, n = 120) => (v ?? '').slice(0, n)

export function readView(p: { get(name: string): string | null }): GanttView {
  const s = p.get('sort') ?? '', key = s.replace(/^-/, '') as SortKey
  const level = p.get('level'), zoom = Number(p.get('zoom')), check = Number(p.get('check'))
  return {
    filter: one(p.get('f'), ['all', 'critical', 'longest', 'near', 'active', 'changed'] as const, 'all'),
    query: text(p.get('q')),
    window: one(p.get('win'), ['all', '3w', '6w', '3m', 'custom'] as const, 'all'), from: isDate(p.get('from')), to: isDate(p.get('to')),
    group: one(p.get('group'), ['wbs', 'crit', 'none'] as const, 'wbs'),
    level: level && /^\d{1,2}$/.test(level) ? Number(level) : null,
    sort: key === 'id' || key === 'name' || COLUMN.has(key as ColumnId) ? { key, desc: s.startsWith('-') } : null,
    columns: p.get('cols') == null ? null : cleanColumns(p.get('cols')!.split(',')),
    zoom: ZOOMS.includes(zoom) ? zoom : 1,
    activity: text(p.get('a')), trace: text(p.get('trace')),
    check: Number.isInteger(check) && check >= 1 && check <= 14 ? check : null,
    codes: (p.get('codes') ?? '').split(',').map(c => c.trim()).filter(Boolean).slice(0, MAX_LINK_CODES),
  }
}

/** The view's own parameters, in one order; the caller adds the project (?schedule=). */
export function writeView(v: GanttView, into = new URLSearchParams()): URLSearchParams {
  const set = (k: string, val: string, def = '') => { if (val && val !== def) into.set(k, val); else into.delete(k) }
  set('f', v.filter, 'all'); set('q', v.query.trim())
  set('win', v.window, 'all'); set('from', v.window === 'custom' ? v.from : ''); set('to', v.window === 'custom' ? v.to : '')
  set('group', v.group, 'wbs'); set('level', v.level == null ? '' : String(v.level))
  set('sort', v.sort ? `${v.sort.desc ? '-' : ''}${v.sort.key}` : '')
  if (v.columns) into.set('cols', v.columns.join(',')); else into.delete('cols')
  set('zoom', String(v.zoom), '1'); set('a', v.activity); set('trace', v.trace)
  set('check', v.check == null ? '' : String(v.check)); set('codes', v.codes.join(','))
  return into
}

/** A link to the chart showing certain activities of a project. */
export const ganttHref = (scheduleId: string, v: Partial<GanttView>) => `/dashboard/timeline?${writeView({ ...DEFAULT_VIEW, ...v }, new URLSearchParams({ schedule: scheduleId }))}`
