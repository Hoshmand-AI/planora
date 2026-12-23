'use client'

// Everything that changes what the Gantt chart shows: filters and search in the open, the date window beside them, and
// grouping, levels and columns behind one "View" button.

import { Check, Minus, Plus, Search, X } from 'lucide-react'
import { COLUMNS, DEFAULT_COLUMNS, type ColumnId } from '@/lib/gantt/columns'
import { WINDOWS, type Filter, type GroupBy, type WindowId } from '@/lib/gantt/model'
import { ZOOMS, type GanttView } from '@/lib/gantt/view'
import { Popover } from '@/components/Popover'

const chip = (on: boolean) => `pressable inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-body font-semibold ${on ? 'border-accent-500 bg-accent-100 text-accent-700' : 'border-warm-300 bg-white text-ink hover:border-navy-900'}`
const select = 'h-9 rounded-lg border border-warm-300 bg-white px-2.5 text-body font-semibold text-ink'
const day = 'h-9 rounded-lg border border-warm-300 bg-white px-2 text-body text-warm-700'

export interface Scope { label: string; count: number; onClear: () => void }

export function GanttToolbar({ searchRef, view, set, filters, counts, levels, columns, dropped, onColumns, scope, lookahead, chart }: {
  searchRef: React.Ref<HTMLInputElement>
  view: GanttView
  set: (v: Partial<GanttView>) => void
  filters: { id: Filter; label: string }[]
  counts: Partial<Record<Filter, number>>
  /** Levels in the WBS shown now (0 = nothing to expand) */
  levels: number
  columns: ColumnId[]
  /** Chosen columns this screen has no room for */
  dropped: ColumnId[]
  onColumns: (c: ColumnId[]) => void
  /** What a link or the trace limits the chart to */
  scope: Scope | null
  /** The look-ahead Excel file, offered with the 3-week window it matches */
  lookahead: string | null
  /** False on a phone, where the chart is a list */
  chart: boolean
}) {
  const zi = ZOOMS.indexOf(view.zoom)
  return (
    <div className="mb-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Show" className="flex gap-1.5 max-md:w-full max-md:overflow-x-auto max-md:whitespace-nowrap [&>button]:flex-shrink-0 md:flex-wrap max-md:[mask-image:linear-gradient(to_right,#000_calc(100%-32px),transparent)]">
          {filters.map(f => (
            <button key={f.id} type="button" aria-pressed={view.filter === f.id} onClick={() => set({ filter: f.id })} className={chip(view.filter === f.id)}>
              {/* A filter chip, not a tab: the one that is on carries a check. */}
              {view.filter === f.id && <Check size={14} aria-hidden="true" />}{f.label} <span className={`tabular-nums font-medium ${view.filter === f.id ? 'text-accent-700' : 'text-warm-600'}`}>{(counts[f.id] ?? 0).toLocaleString()}</span>
            </button>
          ))}
        </div>
        {/* The controls wrap as one, so a narrow window has two tidy rows and not one stray button. */}
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full md:ml-auto">
        <label className="relative w-full sm:w-60 md:max-lg:w-[272px]">
          <span className="sr-only">Find an activity or WBS</span>
          <Search size={15} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-warm-500" />
          <input ref={searchRef} value={view.query} onChange={e => set({ query: e.target.value })} onKeyDown={e => { if (e.key === 'Escape' && view.query) { e.preventDefault(); set({ query: '' }) } }} placeholder="Find an activity or WBS"
            className="h-9 w-full rounded-lg border border-warm-300 bg-white pl-9 pr-9 text-body text-warm-700 placeholder:text-warm-500" />
          {view.query && <button type="button" data-compact onClick={() => set({ query: '' })} aria-label="Clear the search" className="absolute right-1.5 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-warm-600 hover:text-ink"><X size={14} aria-hidden="true" /></button>}
        </label>
        <label className="inline-flex items-center">
          <span className="sr-only">Dates shown</span>
          <select value={view.window} onChange={e => set({ window: e.target.value as WindowId, zoom: 1 })} className={select}>
            {WINDOWS.map(w => <option key={w.id} value={w.id}>{w.label}</option>)}
          </select>
        </label>
        <Popover label="View" panelLabel="Grouping and columns">
          <div className="space-y-4">
            <label className="block text-body font-medium text-warm-700">Group by
              <select value={view.group} onChange={e => set({ group: e.target.value as GroupBy, level: null })} className={`${select} mt-1 block w-full`}>
                <option value="wbs">WBS</option><option value="crit">Critical, near-critical, other</option><option value="none">No groups</option>
              </select>
            </label>
            {view.group !== 'none' && levels > 0 && (
              <label className="block text-body font-medium text-warm-700">Open groups
                <select value={view.level ?? ''} onChange={e => set({ level: e.target.value === '' ? null : Number(e.target.value) })} className={`${select} mt-1 block w-full`}>
                  <option value="">As needed</option><option value={0}>Collapse all</option>
                  {Array.from({ length: levels - 1 }, (_, i) => <option key={i} value={i + 1}>To level {i + 2}</option>)}
                  <option value={99}>Expand all</option>
                </select>
              </label>
            )}
            {chart && (
              <fieldset>
                <legend className="text-body font-medium text-warm-700">Columns</legend>
                <ul className="mt-1">
                  {COLUMNS.map(c => (
                    <li key={c.id}>
                      <label className="flex min-h-[32px] items-center gap-2 text-body text-ink">
                        <input type="checkbox" checked={columns.includes(c.id)} onChange={e => onColumns(COLUMNS.map(x => x.id).filter(x => (x === c.id ? e.target.checked : columns.includes(x))))} />
                        <span className="flex-1">{c.full.replace(/ \(.*\)$/, '')}</span>
                        {dropped.includes(c.id) && <span className="text-caption text-warm-600">no room</span>}
                      </label>
                    </li>
                  ))}
                </ul>
                {dropped.length > 0 && <p className="mt-1 text-caption text-warm-600">Columns marked “no room” appear on a wider window, or when others are cleared or the sidebar is collapsed.</p>}
                {columns.join() !== DEFAULT_COLUMNS.join() && <button type="button" onClick={() => onColumns(DEFAULT_COLUMNS)} className="mt-2 text-body font-semibold text-accent-600 hover:underline">Put the columns back</button>}
              </fieldset>
            )}
          </div>
        </Popover>
        {chart && (
          <div role="group" aria-label="Zoom the timeline" className="flex items-center rounded-lg border border-warm-300 bg-white">
            <button type="button" onClick={() => set({ zoom: ZOOMS[zi - 1] })} disabled={zi <= 0} aria-label="Zoom out"
              className="pressable grid h-[34px] w-9 place-items-center rounded-l-lg text-ink hover:bg-warm-100 disabled:text-warm-300 disabled:hover:bg-transparent"><Minus size={15} aria-hidden="true" /></button>
            <button type="button" onClick={() => set({ zoom: 1 })} disabled={view.zoom === 1} title="Fit the dates shown"
              className="h-[34px] border-x border-warm-200 px-2 text-caption font-semibold tabular-nums text-warm-700 hover:text-ink disabled:hover:text-warm-700">{view.zoom === 1 ? <><span className="sr-only">All dates shown, zoom </span>1×</> : <><span className="sr-only">Zoomed {view.zoom}×. </span>Fit</>}</button>
            <button type="button" onClick={() => set({ zoom: ZOOMS[zi + 1] })} disabled={zi >= ZOOMS.length - 1} aria-label="Zoom in"
              className="pressable grid h-[34px] w-9 place-items-center rounded-r-lg text-ink hover:bg-warm-100 disabled:text-warm-300 disabled:hover:bg-transparent"><Plus size={15} aria-hidden="true" /></button>
          </div>
        )}
        </div>
      </div>
      {view.window === 'custom' && (
        <div className="flex flex-wrap items-center gap-2 text-body text-warm-700">
          <label className="inline-flex items-center gap-1.5">From <input type="date" value={view.from} onChange={e => set({ from: e.target.value })} className={day} /></label>
          <label className="inline-flex items-center gap-1.5">to <input type="date" value={view.to} onChange={e => set({ to: e.target.value })} className={day} /></label>
          {view.from && view.to && view.from > view.to && <span role="alert" className="text-status-at-risk">The first date is after the last.</span>}
        </div>
      )}
      {lookahead && <p className="text-body text-warm-600">Work under way or starting in the three weeks from the data date. <a href={lookahead} className="font-semibold text-accent-600 hover:underline">Download this look-ahead (Excel)</a></p>}
      {scope && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-body text-warm-700">
          <span className="inline-flex min-h-[36px] items-center gap-2 rounded-lg border border-accent-500 bg-accent-100 py-1 pl-3 pr-1 font-semibold text-accent-700">
            <span>{scope.label} <span className="font-medium tabular-nums">{scope.count.toLocaleString()}</span></span>
            <button type="button" data-compact onClick={scope.onClear} aria-label={`Clear: ${scope.label}`} className="grid h-7 w-7 place-items-center rounded-lg hover:bg-white"><X size={14} aria-hidden="true" /></button>
          </span>
        </div>
      )}
    </div>
  )
}
