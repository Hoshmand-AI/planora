'use client'

// The open activity: its dates and float, and the logic around it. Under the chart on a wide screen (where P6 keeps its
// details), so the bars keep their full width; a sheet from the bottom on a phone. Every predecessor and successor is a
// button that opens that activity.

import { useState } from 'react'
import { Route, X } from 'lucide-react'
import { fmtDate } from '@/lib/format'
import { finishOf, kindOf, progressOf, startOf, type GanttActivity, type GanttLink } from '@/lib/gantt/model'
import { days2, finishVariance } from '@/lib/gantt/columns'

const SHOWN = 30
const n = (v: number, one: string) => `${days2(v)} ${one}${Math.abs(v) === 1 ? '' : 's'}`

export function ActivityDetail({ a, place, calendar, preds, succs, byId, tracing, headingRef, onTrace, onOpen, onClose }: {
  a: GanttActivity
  /** Where it sits: its WBS path in words */
  place: string
  calendar: string
  preds: GanttLink[]; succs: GanttLink[]
  byId: ReadonlyMap<string, GanttActivity>
  tracing: boolean
  /** Takes the keyboard when a neighbour was opened from this pane */
  headingRef?: React.Ref<HTMLHeadingElement>
  onTrace: () => void
  onOpen: (id: string) => void
  onClose: () => void
}) {
  const prog = progressOf(a), open = prog !== 'complete', kind = kindOf(a)
  const moved = finishVariance(a)
  const rows: [string, string][] = [
    ...(kind ? [['Type', `${kind}, not on the chart`] as [string, string]] : []),
    ['Status', prog === 'complete' ? 'Complete' : prog === 'in_progress' ? `In progress, ${Math.floor(a.percentComplete)}%` : 'Not started'],
    ['Start', `${fmtDate(startOf(a))}${a.actualStart ? ' (actual)' : ''}`],
    ['Finish', `${fmtDate(finishOf(a))}${a.actualFinish ? ' (actual)' : ''}`],
    ...(prog === 'in_progress' && a.remainingStart ? [['Remaining work starts', fmtDate(a.remainingStart)] as [string, string]] : []),
    ...(open && (a.lateStart || a.lateFinish) ? [['Late dates', `${fmtDate(a.lateStart)} to ${fmtDate(a.lateFinish)}`] as [string, string]] : []),
    ['Duration', `${n(a.duration, 'work day')}${prog === 'in_progress' ? `, ${days2(a.remainingDuration)} left` : ''}`],
    ...(open ? [['Total float', a.totalFloat == null ? '—' : n(a.totalFloat, 'work day')], ['Free float', a.freeFloat == null ? '—' : n(a.freeFloat, 'work day')]] as [string, string][] : []),
    ...(calendar ? [['Calendar', calendar] as [string, string]] : []),
    ...(a.baselineFinish ? [['Baseline finish', `${fmtDate(a.baselineFinish)}${moved ? ` (${n(Math.abs(moved), 'day')} ${moved > 0 ? 'later' : 'earlier'} now)` : ''}`] as [string, string]] : []),
    ...(a.constraintType ? [['Constraint', `${a.constraintType}${a.constraintDate ? ` ${fmtDate(a.constraintDate)}` : ''}`] as [string, string]] : []),
    ...(a.constraint2Type ? [['Second constraint', `${a.constraint2Type}${a.constraint2Date ? ` ${fmtDate(a.constraint2Date)}` : ''}`] as [string, string]] : []),
    ...(open && a.resumeDate ? [[a.suspendDate ? 'Suspended until' : 'Resumes', fmtDate(a.resumeDate)] as [string, string]] : []),
  ]
  return (
    <aside aria-label={`Activity ${a.activityId}`}
      className="max-md:rise-in max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:mb-16 max-md:max-h-[50vh] max-md:rounded-t-3xl max-md:shadow-[0_-16px_40px_-20px_rgba(29,33,37,0.35)] flex-shrink-0 overflow-y-auto border-t border-warm-300 bg-white md:max-h-[min(272px,30vh)]">
      <div className="sticky top-0 z-10 flex items-start gap-3 bg-white px-4 pb-2 pt-3 max-md:flex-wrap">
        <div className="min-w-0 flex-1 max-md:basis-[70%]">
          <h2 ref={headingRef} tabIndex={-1} className="text-subhead font-semibold leading-snug text-ink"><span className="tabular-nums text-warm-600">{a.activityId}</span> {a.name}</h2>
          <p className="truncate text-caption text-warm-600" title={place}>{place}{a.isCritical && open ? <>{place ? ' · ' : ''}<span className="font-semibold text-status-at-risk">On the critical path</span></> : ''}</p>
        </div>
        {open && !kind && <button type="button" aria-pressed={tracing} onClick={onTrace} className="pressable max-md:order-last inline-flex min-h-[34px] flex-shrink-0 items-center gap-1.5 rounded-lg border border-warm-300 bg-white px-3 text-body font-semibold text-ink hover:bg-warm-100"><Route size={14} aria-hidden="true" /> {tracing ? 'Show everything' : <>Trace what drives this</>}</button>}
        <button type="button" onClick={onClose} aria-label="Close activity details" className="grid h-9 w-9 flex-shrink-0 place-items-center rounded-lg text-warm-600 hover:bg-warm-100 hover:text-ink"><X size={18} aria-hidden="true" /></button>
      </div>
      <div className="grid gap-x-8 gap-y-4 px-4 pb-4 md:max-lg:grid-cols-2 md:max-lg:[&>dl]:row-span-2 lg:grid-cols-[minmax(240px,0.9fr)_minmax(0,1.2fr)_minmax(0,1.2fr)]">
        <dl className="divide-y divide-warm-200">
          {rows.map(([k, v]) => <div key={k} className="flex justify-between gap-3 py-1 text-body"><dt className="flex-shrink-0 text-warm-600">{k}</dt><dd className="text-right font-medium tabular-nums text-ink">{v}</dd></div>)}
        </dl>
        <Links key={`p-${a.id}`} title="Predecessors" links={preds} end="predecessorId" byId={byId} onOpen={onOpen} />
        <Links key={`s-${a.id}`} title="Successors" links={succs} end="successorId" byId={byId} onOpen={onOpen} />
      </div>
    </aside>
  )
}

function Links({ title, links, end, byId, onOpen }: { title: string; links: GanttLink[]; end: 'predecessorId' | 'successorId'; byId: ReadonlyMap<string, GanttActivity>; onOpen: (id: string) => void }) {
  const [all, setAll] = useState(false)
  return (
    <section aria-label={title} className="min-w-0">
      <h3 className="text-body font-semibold text-ink">{title} <span className="font-normal text-warm-600">{links.length || 'none'}</span></h3>
      <ul className="mt-1 divide-y divide-warm-200">
        {(all ? links : links.slice(0, SHOWN)).map((l, i) => {
          const x = byId.get(l[end])
          if (!x) return <li key={i} className="py-1.5 text-body text-warm-600">An activity that is not in this file</li>
          const done = progressOf(x) === 'complete'
          return (
            <li key={i}>
              <button type="button" data-compact onClick={() => onOpen(x.id)} className="flex min-h-[34px] w-full items-baseline gap-2 rounded px-1 py-1 text-left text-body hover:bg-warm-50">
                <span className="min-w-[68px] flex-shrink-0 whitespace-nowrap tabular-nums text-warm-600">{l.type}{l.lag ? ` ${l.lag > 0 ? '+' : ''}${days2(l.lag)}${l.lagCalendar === '24h' ? 'ed' : 'd'}` : ''}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ink"><span className="tabular-nums text-warm-600">{x.activityId}</span> {x.name}</span>
                  <span className="block text-caption tabular-nums text-warm-600">{kindOf(x) ? `${kindOf(x)}, ` : ''}{fmtDate(startOf(x))} to {fmtDate(finishOf(x))}{done ? ', done' : x.totalFloat != null ? <>, <span className="whitespace-nowrap">float {days2(x.totalFloat)}d</span></> : ''}{!l.driving && l.gap ? <>, <span className="whitespace-nowrap">{days2(l.gap)}d before it drives</span></> : ''}</span>
                </span>
                {l.driving && <span className="flex-shrink-0 rounded-full bg-status-at-risk-bg px-2 py-0.5 text-caption font-semibold text-status-at-risk">Driving</span>}
              </button>
            </li>
          )
        })}
      </ul>
      {links.length > SHOWN && !all && <button type="button" onClick={() => setAll(true)} className="mt-1 text-body font-semibold text-accent-600 hover:underline">Show all {links.length}</button>}
    </section>
  )
}
