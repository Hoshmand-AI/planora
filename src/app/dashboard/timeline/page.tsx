'use client'

// The Gantt chart. This page loads the schedule, works out what to show from the view in the address, and hands rows to
// the chart; the drawing is in src/components/gantt, the grouping, filtering and sorting in src/lib/gantt.

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '../layout'
import { EmptyState } from '@/components/EmptyState'
import { fmtDate, fmtDates } from '@/lib/format'
import { ActivityDetail } from '@/components/gantt/ActivityDetail'
import { GanttChart, type GanttHandle, type Mark } from '@/components/gantt/GanttChart'
import { GanttToolbar, type Scope } from '@/components/gantt/GanttToolbar'
import { useGanttView } from '@/components/gantt/useGanttView'
import { cleanColumns, comparator, DEFAULT_COLUMNS, type ColumnId, type SortKey } from '@/lib/gantt/columns'
import { activitiesByCode, at, buildGroups, checkCodes, DAY, depthOf, FILTERS, finishOf, flatten, hasRow, inWindow, pathTo, progressOf, searchTest, startOf, wbsPaths, windowOf, type Filter, type GanttActivity, type GanttLink, type Group, type Row, type WbsNode } from '@/lib/gantt/model'
import { drivingChain } from '@/lib/planning/driving'
import { expandSchedule } from '@/lib/schedule-compact'

interface Impact { windowDays: number; changed: { id: string; code: string; name: string; what: string; before: string; after: string }[]; moved: { id: string; finishDays: number; startDays: number }[]; movedCount: number; finishMovedDays: number | null; finishOf?: string | null }
interface Loaded { id: string; activities: GanttActivity[]; links: GanttLink[]; nodes: WbsNode[]; calendars: { id: string; name: string }[] }

/** At or under this many activities every group starts open; a longer schedule starts as its groups. */
const SMALL = 60
const COLUMN_STORE = 'runf9.schedule.columns'

export default function TimelinePage() {
  // The address holds the view, and reading it on the client needs a boundary.
  return <Suspense fallback={null}><Timeline /></Suspense>
}

function Timeline() {
  const { selectedSchedule, openUpload, can } = useApp()
  const sid = selectedSchedule?.id ?? null
  const [view, set] = useGanttView(sid)
  const [data, setData] = useState<Loaded | null>(null)
  const [loadError, setLoadError] = useState(false)
  // Groups opened or closed by hand; the level setting and the page's own choice stand for the rest.
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const chart = useRef<GanttHandle>(null)

  useEffect(() => {
    setData(null); setOpen({}); setLoadError(false)
    if (!selectedSchedule) return
    let live = true
    const id = selectedSchedule.id
    fetch(`/api/schedules?id=${id}&compact=1`)
      .then(r => (r.ok ? r.json().then(expandSchedule) : Promise.reject(new Error('load'))))
      .then(d => {
        const driving = new Set<string>(d.analysis?.longestPathSet ?? d.analysis?.longestPath ?? [])
        if (live) setData({ id, activities: (d.activities ?? []).map((a: GanttActivity) => (driving.has(a.id) ? { ...a, onLongestPath: true } : a)), links: d.relationships ?? [], nodes: d.wbsNodes ?? d.schedule?.wbsNodes ?? [], calendars: d.schedule?.calendars ?? [] })
      })
      // A failed load is not an empty schedule: say so instead of "No activities".
      .catch(() => { if (live) setLoadError(true) })
    return () => { live = false }
  }, [selectedSchedule])

  // Recent changes made in RunF9 and what they moved: highlighted for 7 days so they are easy to follow.
  const [impact, setImpact] = useState<Impact | null>(null)
  useEffect(() => {
    setImpact(null)
    if (!sid) return
    let live = true
    fetch(`/api/schedules/${sid}/changes`).then(r => (r.ok ? r.json() : null)).then(d => { if (live) setImpact(d) }).catch(() => {})
    return () => { live = false }
  }, [sid, selectedSchedule])
  const marks = useMemo(() => {
    const m = new Map<string, Mark>()
    for (const c of impact?.changed ?? []) m.set(c.id, { changed: true })
    for (const x of impact?.moved ?? []) m.set(x.id, { ...m.get(x.id), days: x.finishDays || x.startDays })
    return m
  }, [impact])

  // The activities of a DCMA check, when a link from Health asks for them. undefined while they load.
  const [check, setCheck] = useState<{ id: number; name: string; codes: string[] } | null | undefined>(null)
  useEffect(() => {
    if (!sid || view.check == null) { setCheck(null); return }
    let live = true
    setCheck(undefined)
    fetch(`/api/schedules/${sid}/quality`).then(r => (r.ok ? r.json() : null)).then(d => {
      const c = d?.dcma?.checks?.find((x: { id: number }) => x.id === view.check)
      if (live) setCheck(c ? { id: c.id, name: c.name, codes: checkCodes(c.offenders, d.offendingLinks?.[c.id]) } : null)
    }).catch(() => { if (live) setCheck(null) })
    return () => { live = false }
  }, [sid, view.check])

  // Columns: the address, else what this browser remembers, else the default.
  const [stored, setStored] = useState<ColumnId[] | null>(null)
  useEffect(() => { try { const v = localStorage.getItem(COLUMN_STORE); if (v != null) setStored(cleanColumns(JSON.parse(v))) } catch { /* private window */ } }, [])
  const columns = view.columns ?? stored ?? DEFAULT_COLUMNS
  const setColumns = (c: ColumnId[]) => { set({ columns: c }); setStored(c); try { localStorage.setItem(COLUMN_STORE, JSON.stringify(c)) } catch { /* private window */ } }
  const [dropped, setDropped] = useState<ColumnId[]>([])
  const [phone, setPhone] = useState(false)
  useEffect(() => { const mq = window.matchMedia('(max-width: 767px)'); const on = () => setPhone(mq.matches); on(); mq.addEventListener('change', on); return () => mq.removeEventListener('change', on) }, [])

  /* ── The schedule, indexed once ── */
  const work = useMemo(() => (data?.activities ?? []).filter(hasRow), [data])
  const byId = useMemo(() => new Map((data?.activities ?? []).map(a => [a.id, a])), [data])
  const byCode = useMemo(() => activitiesByCode(data?.activities ?? []), [data])
  const paths = useMemo(() => wbsPaths(data?.nodes ?? []), [data])
  const [into, from] = useMemo(() => {
    const p = new Map<string, GanttLink[]>(), s = new Map<string, GanttLink[]>()
    const add = (m: Map<string, GanttLink[]>, k: string, l: GanttLink) => { const x = m.get(k); if (x) x.push(l); else m.set(k, [l]) }
    for (const l of data?.links ?? []) { add(p, l.successorId, l); add(s, l.predecessorId, l) }
    return [p, s]
  }, [data])
  const calendars = useMemo(() => new Map((data?.calendars ?? []).map(c => [c.id, c.name])), [data])
  const calendar = useCallback((id: string | null | undefined) => (id ? calendars.get(id) ?? '' : ''), [calendars])
  const counts = useMemo(() => ({ ...Object.fromEntries(FILTERS.map(f => [f.id, work.filter(f.test).length])), changed: marks.size }) as Record<Filter, number>, [work, marks])

  const current = view.activity ? byCode.get(view.activity.toLowerCase()) ?? null : null
  const target = view.trace ? byCode.get(view.trace.toLowerCase()) : undefined
  const traced = target && hasRow(target) ? target : null
  const chain = useMemo(() => (traced && data ? drivingChain(data.links, traced.id) : null), [traced, data])

  /* ── What is shown ── */
  const dataDate = selectedSchedule?.dataDate?.slice(0, 10) ?? null
  const windowDates = useMemo(() => windowOf(view.window, dataDate ?? new Date().toISOString().slice(0, 10), { from: view.from, to: view.to }), [view.window, view.from, view.to, dataDate])
  const only = useMemo(() => {
    const codes = [...(check?.codes ?? []), ...view.codes]
    return codes.length ? new Set(codes.map(c => c.toLowerCase())) : null
  }, [check, view.codes])
  const keep = useMemo(() => {
    const test = FILTERS.find(f => f.id === view.filter)?.test
    const search = searchTest(view.query, paths)
    return (a: GanttActivity) => (view.filter === 'changed' ? marks.has(a.id) : test!(a)) && (!chain || chain.ids.has(a.id)) && (!only || only.has(a.activityId.toLowerCase()))
      && (!windowDates || inWindow(a, windowDates)) && (!search || search(a))
  }, [view.filter, view.query, paths, marks, chain, only, windowDates])
  const compare = useMemo(() => comparator(chain ? null : view.sort), [view.sort, chain])
  // A trace reads from its start to the activity it drives, so it is one list by date, whatever the grouping.
  const group = chain ? 'none' : view.group
  const groups = useMemo(() => buildGroups(work, { by: group, nodes: data?.nodes ?? [], keep, compare }), [work, group, data, keep, compare])
  const narrowed = view.filter !== 'all' || !!view.query.trim() || !!only || !!chain || !!windowDates
  const isOpen = useCallback((g: Group) => open[g.key] ?? (view.level != null ? g.depth < view.level
    // Finished work starts folded, and a long schedule opens as its phases; anything narrowed opens to show the matches.
    : narrowed || (!g.allDone && (work.length <= SMALL || (g.children.length > 0 && g.depth === 0)))), [open, view.level, narrowed, work.length])
  const rows = useMemo<Row[]>(() => (group === 'none' ? work.filter(keep).sort(compare).map(a => ({ kind: 'act', key: a.id, a, depth: 0 })) : flatten(groups, isOpen)), [group, work, keep, compare, groups, isOpen])
  const matches = useMemo(() => (group === 'none' ? rows.length : groups.reduce((s, g) => s + g.shown, 0)), [group, rows, groups])

  // The dates drawn: the window, else every dated activity, so a filter never rescales the bars.
  const span = useMemo(() => {
    if (windowDates) return { lo: at(windowDates.from), hi: at(windowDates.to) + DAY }
    let lo = Infinity, hi = -Infinity
    for (const a of work) for (const d of [startOf(a), finishOf(a)]) if (d) { const t = at(d); if (t < lo) lo = t; if (t > hi) hi = t }
    // Room at both ends, so the first and the last milestone sit inside the chart and are not cut by its edge.
    return hi >= lo ? { lo: lo - (hi - lo) * 0.02, hi: hi + DAY + (hi - lo) * 0.04 } : null
  }, [work, windowDates])
  const drawn = useMemo(() => (chain ? chain.links as GanttLink[] : current ? [...(into.get(current.id) ?? []), ...(from.get(current.id) ?? [])] : []), [chain, current, into, from])

  /* ── Opening an activity from anywhere: clear what hides it, open its groups, bring it into view ── */
  const pending = useRef<{ id: string; focus: boolean } | null>(null)
  const [asked, setAsked] = useState(0)
  const search = useRef<HTMLInputElement>(null)
  const seek = useCallback((id: string, focus = false) => { pending.current = { id, focus }; setAsked(n => n + 1) }, [])
  // A neighbour opened from the pane replaces the pane, and with it the button that had the keyboard: it goes to the new heading.
  const heading = useRef<HTMLHeadingElement>(null), toHeading = useRef(false)
  const goTo = useCallback((id: string) => {
    const a = byId.get(id)
    if (!a) return
    seek(id)
    // One without a row (level of effort) is read in the details alone: nothing hides it, so the view stays as it is.
    set({ activity: a.activityId, ...(!hasRow(a) || keep(a) ? {} : { filter: 'all', query: '', window: 'all', from: '', to: '', check: null, codes: [], trace: '' }) })
  }, [byId, keep, set, seek])
  useEffect(() => {
    const p = pending.current
    if (!p || !data) return
    if (!rows.some(r => r.key === p.id)) {
      const path = pathTo(groups, p.id)
      if (path) { if (path.some(k => open[k] !== true)) setOpen(o => ({ ...o, ...Object.fromEntries(path.map(k => [k, true])) })); return }
      // Filtered out, or an activity without a row. The request ends here: kept, it would take the keyboard when a later search
      // brings the row back. A keyboard that was to go there goes to the row it was last on or the first in view, or to the search when there is none.
      pending.current = null
      if (p.focus) requestAnimationFrame(() => { if (!chart.current?.focus()) search.current?.focus() })
      return
    }
    pending.current = null
    requestAnimationFrame(() => chart.current?.show(p.id, p.focus))
    // `asked` is not read: it says that something asked for a row, even one already in the list.
  }, [rows, groups, data, open, asked])
  // An activity named in the address is brought into view once, when the schedule arrives. The window, filter and search in
  // the address stay as they are, so a link and a reload show what was on screen: the details open even when they hide its row.
  const arrived = useRef<string | null>(null)
  useEffect(() => {
    if (!data || arrived.current === data.id) return
    arrived.current = data.id
    if (current) seek(current.id)
  }, [data, current, seek])
  const close = useCallback(() => {
    if (current) seek(current.id, true)
    set({ activity: '' })
  }, [current, set, seek])
  const narrowId = current?.id
  useEffect(() => { if (toHeading.current && narrowId) { toHeading.current = false; heading.current?.focus({ preventScroll: true }) } }, [narrowId])
  /** On a phone the details are a sheet over the list, so it closes and the chain it asked for is what is seen. */
  const trace = useCallback(() => {
    if (!current) return
    const off = traced?.id === current.id
    seek(current.id, phone && !off)
    set(off ? { trace: '' } : { trace: current.activityId, filter: 'all', query: '', window: 'all', check: null, codes: [], ...(phone ? { activity: '' } : {}) })
  }, [current, traced, phone, seek, set])
  useEffect(() => {
    // Escape closes the details and returns to the row, from anywhere on the page but an open menu or a field in use.
    if (!narrowId) return
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[role="dialog"]')) { e.preventDefault(); close() } }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [narrowId, close])

  if (!selectedSchedule) {
    return (
      <EmptyState title="Upload a schedule to see the Gantt chart" action={{ label: can('schedule.write') ? 'Upload a schedule' : 'Build a schedule', onClick: openUpload }}>
        See every activity with its dates, float and logic.
      </EmptyState>
    )
  }

  const scope: Scope | null = traced ? { label: `What drives ${traced.activityId} ${traced.name}`, count: matches, onClear: () => { seek(traced.id); set({ trace: '' }) } }
    : view.trace && data ? { label: `No activity ${view.trace} in this schedule`, count: 0, onClear: () => set({ trace: '' }) }
    : view.check != null && check !== null ? { label: check ? `Check ${check.id}: ${check.name}` : 'Loading the check…', count: matches, onClear: () => set({ check: null }) }
    : view.codes.length ? { label: 'Activities from a finding', count: matches, onClear: () => set({ codes: [] }) } : null
  const filters = [...FILTERS.map(f => ({ id: f.id, label: f.label })), { id: 'changed' as Filter, label: 'Changed' }].filter(f => f.id === 'all' || f.id === view.filter || (counts[f.id] ?? 0) > 0)
  const place = (a: GanttActivity) => (a.wbsId && paths.get(a.wbsId) ? paths.get(a.wbsId)!.map(n => n.name || n.code).join(' › ') : a.wbs ?? '')
  const sortBy = (key: SortKey) => set({ sort: view.sort?.key !== key ? { key, desc: false } : view.sort.desc ? null : { key, desc: true } })
  // Where the traced chain begins, and why logic goes no further back.
  const first = chain ? work.filter(a => chain.ids.has(a.id) && !chain.links.some(l => l.successorId === a.id)).sort(comparator(null))[0] : undefined
  const why = !first ? '' : progressOf(first) === 'in_progress' ? 'It is under way, so its remaining work runs from the data date.'
    : first.constraintType && first.constraintDate ? `Its ${first.constraintType} constraint ${fmtDate(first.constraintDate)} sets its date.`
      : (into.get(first.id) ?? []).some(l => l.freeFloat != null) ? 'None of its predecessors sets its date: the data date or a constraint does.' : 'It has no unfinished predecessor.'

  return (
    <div className="px-5 md:px-8 py-5 md:py-6">
      {impact && impact.changed.length > 0 && (
        <div role="status" className="mb-4 rounded-[14px] border border-accent-500 bg-accent-100 px-4 py-3 text-body text-warm-700">
          <p><strong className="text-ink">{impact.changed.length} {impact.changed.length === 1 ? 'activity was' : 'activities were'} changed in RunF9 in the last {impact.windowDays} days.</strong>{' '}
            {impact.movedCount > 0 ? `${impact.movedCount} open ${impact.movedCount === 1 ? 'activity moves' : 'activities move'} because of it` : 'No other activity moves because of it'}
            {impact.finishMovedDays ? `, and ${impact.finishOf ? `${impact.finishOf} finishes` : 'the finish is'} ${Math.abs(impact.finishMovedDays)} day${Math.abs(impact.finishMovedDays) === 1 ? '' : 's'} ${impact.finishMovedDays > 0 ? 'later' : 'earlier'}` : impact.finishMovedDays === 0 ? `, and ${impact.finishOf ?? 'the finish'} does not move` : ''}.
            {' '}{impact.changed.length + impact.movedCount === 1 ? 'It is marked below until the change is' : 'They are marked below until the changes are'} {impact.windowDays} days old. The bars show the schedule as submitted; a mark such as +5d is the move with the edits.</p>
          <ul className="mt-1.5 space-y-0.5 text-caption">{impact.changed.slice(0, 4).map(c => <li key={c.id}>{fmtDates(c.what)}: {fmtDates(c.before)} → {fmtDates(c.after)}</li>)}</ul>
          <button type="button" aria-pressed={view.filter === 'changed'} onClick={() => set({ filter: view.filter === 'changed' ? 'all' : 'changed' })} className="mt-2 pressable rounded-lg border border-navy-900 bg-white px-3 py-1 text-caption font-semibold text-ink">{view.filter === 'changed' ? 'Show all activities' : 'Show only changed and moved'}</button>
        </div>
      )}
      <GanttToolbar searchRef={search} view={view} set={v => { if ('level' in v || 'group' in v) setOpen({}); set(v) }} filters={filters} counts={counts} levels={depthOf(groups)} columns={columns} dropped={dropped} onColumns={setColumns} scope={scope} chart={!phone}
        lookahead={view.window === '3w' && dataDate && selectedSchedule.sourceType !== 'generated' ? `/api/schedules/${selectedSchedule.id}/export?format=lookahead-xlsx` : null} />
      {first && traced && <p className="mb-3 text-body text-warm-600">{chain!.ids.size === 1 ? <>Nothing in the logic drives {traced.activityId}.</> : <>The chain starts at <span className="font-semibold text-ink">{first.activityId} {first.name}</span>.</>} {why}</p>}

      {/* The key sits above the chart, where it is read before the bars, not below a long scroll. */}
      <div className="mb-3 flex flex-wrap gap-x-5 gap-y-1 text-caption text-warm-700 [print-color-adjust:exact] [-webkit-print-color-adjust:exact]">
        {/* Three colours, as in Primavera P6: work done, work remaining, the critical path. */}
        <Legend className="bg-bar-done" label="Completed" />
        <Legend className="bg-bar-todo" label="Remaining" />
        <Legend className="bg-bar-critical" label="Critical" />
        {/* The chart-only entries are dropped on a phone, where the schedule is a list. */}
        <span className="hidden md:contents">
          {work.some(a => a.baselineStart && a.baselineFinish) && <span className="flex items-center gap-1.5"><span className="inline-block h-[3px] w-3 rounded-full bg-warm-400" /> Baseline</span>}
          {dataDate && <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-0.5 bg-accent-600" /> Data date</span>}
          {drawn.length > 0 && <><span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4 bg-bar-critical" /> Driving link</span>{drawn.some(l => !l.driving) && <span className="flex items-center gap-1.5"><span className="inline-block w-4 border-t border-dashed border-warm-400" /> Other link</span>}</>}
        </span>
      </div>

      {loadError ? (
        <p role="alert" className="rounded-md border border-status-at-risk bg-status-at-risk-bg px-3 py-2 text-body text-status-at-risk">The schedule could not be loaded. Check your connection and reload the page.</p>
      ) : !data ? (
        <div className="space-y-2" aria-busy="true">{[0, 1, 2, 3].map(i => <div key={i} className="skeleton h-12 rounded-xl" />)}</div>
      ) : (
        <GanttChart ref={chart} rows={rows} span={span} dataDate={dataDate} zoom={view.zoom} columns={columns} onDropped={setDropped} sort={chain ? null : view.sort} onSort={sortBy}
          selected={current?.id ?? null} onSelect={id => { const a = byId.get(id); if (!a) return; if (current?.id === id) set({ activity: '' }); else { seek(id); set({ activity: a.activityId }) } }}
          onToggle={key => setOpen(o => { const g = find(groups, key); return g ? { ...o, [key]: !isOpen(g) } : o })}
          marks={marks} links={drawn} calendar={calendar} heading={narrowed ? `${matches.toLocaleString()} ${matches === 1 ? 'activity' : 'activities'}` : 'Activity'}
          empty={narrowed ? 'No activities match.' : 'No activities with dates in this schedule.'}
          detail={current && <ActivityDetail key={current.id} a={current} place={place(current)} calendar={calendar(current.calendarId)} preds={into.get(current.id) ?? []} succs={from.get(current.id) ?? []} byId={byId}
            tracing={traced?.id === current.id} headingRef={heading} onTrace={trace} onOpen={id => { toHeading.current = id !== current.id; goTo(id) }} onClose={close} />} />
      )}
    </div>
  )
}

const find = (groups: readonly Group[], key: string): Group | null => { for (const g of groups) { if (g.key === key) return g; const x = find(g.children, key); if (x) return x } return null }

function Legend({ className, label }: { className: string; label: string }) {
  return <span className="flex items-center gap-1.5"><span className={`w-3 h-2 rounded-sm inline-block ${className}`} /> {label}</span>
}
