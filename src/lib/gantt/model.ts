// The Gantt chart's data, without any drawing: what is shown (filter, search, window, trace), how it is grouped (the
// file's WBS tree, criticality or a flat list), how it is sorted, and the list of rows that results. Pure.

import { PHASE_LABELS } from '@/lib/export/wbs'
import type { FlaggedLink } from '@/lib/planning/driving'

export interface GanttActivity {
  id: string; name: string; activityId: string; duration: number; remainingDuration: number
  totalFloat: number | null; freeFloat?: number | null; percentComplete: number
  earlyStart: string | null; earlyFinish: string | null; lateStart?: string | null; lateFinish?: string | null
  isCritical: boolean; status: string; activityType: string; wbs: string
  /** The WBS node the activity sits in (schedules read with their WBS tree) */
  wbsId?: string | null
  calendarId?: string | null
  actualStart?: string | null; actualFinish?: string | null
  baselineStart?: string | null; baselineFinish?: string | null
  constraintType?: string | null; constraintDate?: string | null
  constraint2Type?: string | null; constraint2Date?: string | null
  /** Work was suspended, and its remaining part resumes on this date */
  suspendDate?: string | null; resumeDate?: string | null
  /** Work in progress: when its remaining part starts, which logic can hold past the data date */
  remainingStart?: string | null
  /** On any driving chain to the last finish (P6's longest path), whatever its float */
  onLongestPath?: boolean
}
export type GanttLink = FlaggedLink
/** One node of the file's WBS. `seq` is its place among its siblings in the file. */
export interface WbsNode { id: string; code: string; name: string; parentId: string | null; seq?: number | null }

export type Progress = 'not_started' | 'in_progress' | 'complete'
/** Progress comes from recorded actuals only, never from planned dates relative to today. */
export const progressOf = (a: Pick<GanttActivity, 'actualStart' | 'actualFinish'> & { status?: string }): Progress => (a.actualFinish || a.status === 'complete' ? 'complete' : a.actualStart ? 'in_progress' : 'not_started')
export const startOf = (a: GanttActivity) => a.actualStart || a.earlyStart
export const finishOf = (a: GanttActivity) => a.actualFinish || a.earlyFinish || a.actualStart || a.earlyStart
export const isMilestone = (a: GanttActivity) => a.activityType === 'milestone' || a.duration === 0
/** Tasks and milestones have a row. Level of effort and WBS summary activities take their dates from the work, so they are opened from the logic only. */
export const hasRow = (a: Pick<GanttActivity, 'activityType'>) => a.activityType === 'task' || a.activityType === 'milestone'
/** What an activity without a row is, in words. */
export const kindOf = (a: Pick<GanttActivity, 'activityType'>) => (hasRow(a) ? null : a.activityType === 'loe' ? 'Level of effort' : 'WBS summary')
/** Every activity by its ID as typed in the address, whatever its type: a link to one always opens it. */
export const activitiesByCode = <T extends Pick<GanttActivity, 'activityId' | 'activityType'>>(all: readonly T[]): Map<string, T> => {
  const out = new Map<string, T>()
  for (const a of all) { const k = a.activityId.toLowerCase(); if (hasRow(a) || !out.has(k)) out.set(k, a) }
  return out
}
export const DAY = 86_400_000
export const at = (iso: string) => Date.parse(iso.slice(0, 10) + 'T00:00:00Z')
export const isoOf = (t: number) => new Date(t).toISOString().slice(0, 10)

/* ─── Bars ────────────────────────────────────── */

/**
 * Where a bar changes, as instants: work done ends at `cut`, what remains starts at `rest`, and nothing is planned between
 * them. As the actual bar in P6, work done never passes the data date; without a data date none is drawn on open work.
 */
export function barParts(a: GanttActivity, dataDate: string | null): { start: number; cut: number; rest: number; end: number } | null {
  const s = startOf(a), f = finishOf(a)
  if (!s || !f) return null
  const start = at(s), end = Math.max(start, at(f)) + DAY, p = progressOf(a)
  if (p === 'complete') return { start, cut: end, rest: end, end }
  if (p === 'not_started' || !dataDate) return { start, cut: start, rest: start, end }
  const cut = Math.min(end, Math.max(start, at(dataDate)))
  return { start, cut, rest: a.remainingStart && cut < end ? Math.min(end - DAY, Math.max(cut, at(a.remainingStart))) : cut, end }
}
/** Where work done ends on a group's bar: its finish when all of it is done, else the data date once any has started. */
export function groupCut(g: Pick<Group, 'start' | 'finish' | 'started' | 'allDone'>, dataDate: string | null): number | null {
  if (!g.start || !g.finish || !g.started) return null
  const end = at(g.finish) + DAY
  return g.allDone ? end : dataDate ? Math.min(end, Math.max(at(g.start), at(dataDate))) : null
}

/** Near-critical: open work with this many work days of float or fewer. */
export const NEAR_FLOAT = 10
const isNear = (a: GanttActivity) => !a.isCritical && progressOf(a) !== 'complete' && a.totalFloat != null && a.totalFloat <= NEAR_FLOAT
export type Filter = 'all' | 'critical' | 'longest' | 'near' | 'active' | 'changed'
export const FILTERS: { id: Filter; label: string; test: (a: GanttActivity) => boolean }[] = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'critical', label: 'Critical', test: a => a.isCritical && progressOf(a) !== 'complete' },
  { id: 'longest', label: 'Longest path', test: a => !!a.onLongestPath && progressOf(a) !== 'complete' },
  { id: 'near', label: 'Near-critical', test: isNear },
  { id: 'active', label: 'In progress', test: a => progressOf(a) === 'in_progress' },
]

/**
 * The activities a DCMA check shows: those it names, and for the checks on relationships (leads, lags, types) both ends of
 * every link found, or the link could not be seen. The list of links is cut in very long schedules; the check's own is not.
 */
export const checkCodes = (offenders: readonly string[], links?: readonly { from: string; to: string }[]): string[] =>
  [...new Set([...offenders, ...(links ?? []).flatMap(l => [l.from, l.to])])]

/* ─── Date window ─────────────────────────────── */

export type WindowId = 'all' | '3w' | '6w' | '3m' | 'custom'
export const WINDOWS: { id: WindowId; label: string }[] = [{ id: 'all', label: 'Whole project' }, { id: '3w', label: '3 weeks' }, { id: '6w', label: '6 weeks' }, { id: '3m', label: '3 months' }, { id: 'custom', label: 'Custom dates' }]
export interface DateWindow { from: string; to: string }

/** The first and last day of a look-ahead, both included, counted from the data date (the same days as the look-ahead Excel file). */
export function windowOf(id: WindowId, dataDate: string, custom?: Partial<DateWindow>): DateWindow | null {
  const from = dataDate.slice(0, 10)
  if (id === '3w') return { from, to: isoOf(at(from) + 21 * DAY) }
  if (id === '6w') return { from, to: isoOf(at(from) + 42 * DAY) }
  if (id === '3m') {
    // The same day three months on, or the month's last day when it is shorter (11/30 + 3 months is 02/28).
    const d = new Date(at(from)), last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 4, 0)).getUTCDate()
    return { from, to: isoOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, Math.min(d.getUTCDate(), last))) }
  }
  if (id === 'custom' && custom?.from && custom.to && custom.from <= custom.to) return { from: custom.from, to: custom.to }
  return null
}
/** Starts, finishes or runs inside the window. */
export function inWindow(a: GanttActivity, w: DateWindow): boolean {
  const s = startOf(a), f = finishOf(a)
  return !!s && !!f && s.slice(0, 10) <= w.to && f.slice(0, 10) >= w.from
}

/* ─── Search ──────────────────────────────────── */

/** Full WBS path of every node, names and codes, so a search for "Building A" finds what is inside it. */
export function wbsPaths(nodes: readonly WbsNode[]): Map<string, WbsNode[]> {
  const byId = new Map(nodes.map(n => [n.id, n])), out = new Map<string, WbsNode[]>()
  const path = (n: WbsNode, seen: number): WbsNode[] => {
    const have = out.get(n.id)
    if (have) return have
    const parent = n.parentId && n.parentId !== n.id && seen < 60 ? byId.get(n.parentId) : undefined
    const p = parent ? [...path(parent, seen + 1), n] : [n]
    out.set(n.id, p)
    return p
  }
  for (const n of nodes) path(n, 0)
  return out
}

/**
 * A test for the search field: the text as typed anywhere in the activity's ID, name or WBS path, or else every word of it
 * at the start of a word there (a single letter must be a whole word, so "Building A" does not find Building B's activities).
 */
export function searchTest(query: string, paths: Map<string, WbsNode[]>): ((a: GanttActivity) => boolean) | null {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ')
  if (!phrase) return null
  const words = phrase.split(' ').map(w => new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${w.length === 1 ? '($|[^\\p{L}\\p{N}])' : ''}`, 'u'))
  const cache = new Map<string, string>()
  const place = (a: GanttActivity) => {
    const k = a.wbsId ?? `:${a.wbs}`
    let t = cache.get(k)
    if (t === undefined) {
      t = [...(a.wbsId ? paths.get(a.wbsId) ?? [] : []).map(n => `${n.code} ${n.name}`), a.wbs ?? '', PHASE_LABELS[a.wbs?.trim()] ?? ''].join(' ').toLowerCase()
      cache.set(k, t)
    }
    return t
  }
  return a => { const own = `${a.activityId} ${a.name}`.toLowerCase(), where = place(a); return own.includes(phrase) || where.includes(phrase) || words.every(w => w.test(own) || w.test(where)) }
}

/* ─── Groups ──────────────────────────────────── */

export type GroupBy = 'wbs' | 'crit' | 'none'
export interface Group {
  key: string; name: string; code: string; depth: number
  /** Activities directly in this group that pass the filter, sorted */
  acts: GanttActivity[]
  children: Group[]
  /** Rolled up over every activity beneath, whatever the filter: a phase does not get shorter because it is filtered */
  start: string | null; finish: string | null; pct: number; critical: number; total: number; allDone: boolean
  /** Some of it has an actual date */
  started: boolean
  /** Activities beneath that pass the filter */
  shown: number
}
type Compare = (a: GanttActivity, b: GanttActivity) => number
interface Roll { start: string | null; finish: string | null; dur: number; done: number; critical: number; total: number; open: number; started: boolean }
const roll0 = (): Roll => ({ start: null, finish: null, dur: 0, done: 0, critical: 0, total: 0, open: 0, started: false })
const min = (a: string | null, b: string | null) => (!a ? b : !b ? a : a < b ? a : b)
const max = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b)
function rollAct(r: Roll, a: GanttActivity) {
  const p = progressOf(a)
  r.start = min(r.start, startOf(a)?.slice(0, 10) ?? null); r.finish = max(r.finish, finishOf(a)?.slice(0, 10) ?? null)
  r.dur += a.duration; r.done += a.duration * (p === 'complete' ? 100 : a.percentComplete) / 100
  if (p !== 'not_started') r.started = true
  r.total++; if (p !== 'complete') { r.open++; if (a.isCritical) r.critical++ }
}
function rollUp(r: Roll, c: Roll) { r.start = min(r.start, c.start); r.finish = max(r.finish, c.finish); r.dur += c.dur; r.done += c.done; r.critical += c.critical; r.total += c.total; r.open += c.open; r.started ||= c.started }
const rolled = (r: Roll) => ({ start: r.start, finish: r.finish, critical: r.critical, total: r.total, started: r.started, allDone: r.total > 0 && r.open === 0, pct: r.dur > 0 ? Math.floor((r.done / r.dur) * 100 + 1e-9) : r.total > 0 && r.open === 0 ? 100 : 0 })

/** True when the schedule carries its WBS as nodes and its activities point at them. */
export const hasTree = (work: readonly GanttActivity[], nodes: readonly WbsNode[]) => {
  if (!nodes.length) return false
  const ids = new Set(nodes.map(n => n.id))
  return work.some(a => !!a.wbsId && ids.has(a.wbsId))
}

export function buildGroups(work: readonly GanttActivity[], o: { by: GroupBy; nodes: readonly WbsNode[]; keep: (a: GanttActivity) => boolean; compare: Compare }): Group[] {
  if (o.by === 'none') return []
  if (o.by === 'wbs' && hasTree(work, o.nodes)) return tree(work, o.nodes, o.keep, o.compare)
  // Without a tree: one level. The WBS text as the file gave it, in the order the work starts; or by how tight the work is.
  const order = ['Critical', 'Near-critical', 'Other open work', 'Completed']
  const keyOf = o.by === 'crit'
    ? (a: GanttActivity) => (progressOf(a) === 'complete' ? order[3] : a.isCritical ? order[0] : isNear(a) ? order[1] : order[2])
    : (a: GanttActivity) => { const raw = a.wbs?.trim() || 'General activities'; return PHASE_LABELS[raw] ?? raw }
  const groups = new Map<string, { roll: Roll; acts: GanttActivity[] }>()
  for (const a of work) {
    const k = keyOf(a)
    let g = groups.get(k)
    if (!g) groups.set(k, g = { roll: roll0(), acts: [] })
    rollAct(g.roll, a)
    if (o.keep(a)) g.acts.push(a)
  }
  return [...groups.entries()].filter(([, g]) => g.acts.length)
    .map(([name, g]): Group => ({ key: `${o.by}:${name}`, name, code: '', depth: 0, acts: g.acts.sort(o.compare), children: [], shown: g.acts.length, ...rolled(g.roll) }))
    .sort((x, y) => (o.by === 'crit' ? order.indexOf(x.name) - order.indexOf(y.name) : (x.start ?? '9').localeCompare(y.start ?? '9')))
}

function tree(work: readonly GanttActivity[], nodes: readonly WbsNode[], keep: (a: GanttActivity) => boolean, compare: Compare): Group[] {
  const byId = new Map(nodes.map(n => [n.id, n]))
  const kids = new Map<string | null, WbsNode[]>()
  // A node whose parent is missing (a partial export) is a top node. A cycle never reaches a top node: wbsPaths' guard is not enough, so it is cut here.
  const topOf = (n: WbsNode) => { const seen = new Set([n.id]); let p = n.parentId ? byId.get(n.parentId) : undefined; while (p) { if (seen.has(p.id)) return false; seen.add(p.id); p = p.parentId ? byId.get(p.parentId) : undefined } return true }
  for (const n of nodes) { const k = n.parentId && byId.has(n.parentId) && topOf(n) ? n.parentId : null; kids.set(k, [...(kids.get(k) ?? []), n]) }
  // File order: the sequence number, and the order of the list where it is missing or repeated.
  const place = new Map(nodes.map((n, i) => [n.id, i]))
  for (const list of kids.values()) list.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || place.get(a.id)! - place.get(b.id)!)
  const acts = new Map<string, GanttActivity[]>(), loose: GanttActivity[] = []
  for (const a of work) { if (a.wbsId && byId.has(a.wbsId)) { const l = acts.get(a.wbsId); if (l) l.push(a); else acts.set(a.wbsId, [a]) } else loose.push(a) }

  const make = (n: { id: string; code: string; name: string }, own: GanttActivity[], children: WbsNode[], depth: number): { g: Group; r: Roll } | null => {
    const r = roll0()
    for (const a of own) rollAct(r, a)
    const subs = children.map(c => make(c, acts.get(c.id) ?? [], kids.get(c.id) ?? [], depth + 1)).filter((x): x is { g: Group; r: Roll } => !!x)
    for (const s of subs) rollUp(r, s.r)
    if (!r.total) return null
    const mine = own.filter(keep).sort(compare)
    return { r, g: { key: `wbs:${n.id}`, name: n.name || n.code, code: n.code, depth, acts: mine, children: subs.map(s => s.g).filter(s => s.shown > 0), shown: mine.length + subs.reduce((k, s) => k + s.g.shown, 0), ...rolled(r) } }
  }
  let roots = kids.get(null) ?? []
  // P6 puts the whole project under one node named after it. That row would say what the page title says, so its children lead.
  while (roots.length === 1 && !(acts.get(roots[0].id)?.length) && (kids.get(roots[0].id)?.length ?? 0) > 0) roots = kids.get(roots[0].id)!
  const out = roots.map(n => make(n, acts.get(n.id) ?? [], kids.get(n.id) ?? [], 0)).filter((x): x is { g: Group; r: Roll } => !!x)
  if (loose.length) { const g = make({ id: '-', code: '', name: 'Not in the WBS' }, loose, [], 0); if (g) out.push(g) }
  return out.map(x => x.g).filter(g => g.shown > 0)
}

/** Levels in the groups shown (1 = a flat list of groups). */
export const depthOf = (groups: readonly Group[]): number => groups.reduce((d, g) => Math.max(d, g.depth + 1, depthOf(g.children)), 0)

/* ─── Rows ────────────────────────────────────── */

export type Row = { kind: 'group'; key: string; group: Group; open: boolean } | { kind: 'act'; key: string; a: GanttActivity; depth: number }

export function flatten(groups: readonly Group[], isOpen: (g: Group) => boolean): Row[] {
  const out: Row[] = []
  const walk = (g: Group) => {
    const open = isOpen(g)
    out.push({ kind: 'group', key: g.key, group: g, open })
    if (!open) return
    for (const a of g.acts) out.push({ kind: 'act', key: a.id, a, depth: g.depth + 1 })
    g.children.forEach(walk)
  }
  groups.forEach(walk)
  return out
}

/** The keys of the groups an activity sits in, outermost first, so it can be brought into view. */
export function pathTo(groups: readonly Group[], id: string): string[] | null {
  for (const g of groups) {
    if (g.acts.some(a => a.id === id)) return [g.key]
    const below = pathTo(g.children, id)
    if (below) return [g.key, ...below]
  }
  return null
}

/* ─── Virtual rows ────────────────────────────── */

/** Top edge of every row, and the total height as the last entry. */
export function offsets(rows: readonly Row[], heights: { group: number; act: number }): Float64Array {
  const out = new Float64Array(rows.length + 1)
  for (let i = 0; i < rows.length; i++) out[i + 1] = out[i] + (rows[i].kind === 'group' ? heights.group : heights.act)
  return out
}
/** The rows between two heights, with a few more on each side; [first, last) */
export function visibleRange(tops: Float64Array, from: number, to: number, over = 8): [number, number] {
  const n = tops.length - 1
  const find = (y: number) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (tops[m + 1] <= y) lo = m + 1; else hi = m } return lo }
  return [Math.max(0, find(from) - over), Math.min(n, find(to) + 1 + over)]
}
