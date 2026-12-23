'use client'

// The activities behind a finding: ID, name, float and finish, with a way to see them on the Gantt chart. For a check on
// relationships it lists the links themselves, because the activities alone hide what is wrong with them.

import { useState } from 'react'
import Link from 'next/link'
import { fmtDate } from '@/lib/format'
import { ganttHref, MAX_LINK_CODES } from '@/lib/gantt/view'

export interface FoundActivity { name: string; float: number | null; finish: string | null }
export interface FoundLink { from: string; to: string; type: string; lag: number }
const SHOWN = 10
const th = 'px-2 py-1.5 text-left text-caption font-semibold text-warm-600 border-b border-warm-300 whitespace-nowrap'
const td = 'px-2 py-1.5 border-b border-warm-200 align-top'

export function ActivityTable({ scheduleId, codes, total = codes.length, details, links, check, label }: {
  /** null when there is no uploaded schedule to open (a plan that is not published) */
  scheduleId: string | null
  codes: string[]
  /** How many there are when the list was cut before it got here */
  total?: number
  details: Record<string, FoundActivity>
  links?: FoundLink[]
  /** DCMA check number: the chart then asks for the check's own list, however long */
  check?: number
  label: string
}) {
  const [all, setAll] = useState(false)
  const n = links ? links.length : codes.length
  const open = (code: string) => (scheduleId && details[code] ? <Link href={ganttHref(scheduleId, { activity: code })} className="font-medium text-accent-600 hover:underline">{code}</Link> : code)
  const name = (code: string) => details[code]?.name ?? ''
  const cut = <T,>(x: T[]) => (all ? x : x.slice(0, SHOWN))
  const href = !scheduleId ? null : check != null ? ganttHref(scheduleId, { check }) : codes.length && codes.length <= MAX_LINK_CODES && codes.some(c => details[c]) ? ganttHref(scheduleId, { codes }) : null
  return (
    <div className="mt-2">
      <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={label}>
        <table className="w-full min-w-[460px] text-body text-warm-700">
          {links ? <>
            <thead><tr><th scope="col" className={th}>Predecessor</th><th scope="col" className={th}>Successor</th><th scope="col" className={th}>Type</th><th scope="col" className={`${th} text-right`}>Lag</th></tr></thead>
            <tbody>{cut(links).map((l, i) => <tr key={i}><td className={td}><span className="tabular-nums">{open(l.from)}</span> {name(l.from)}</td><td className={td}><span className="tabular-nums">{open(l.to)}</span> {name(l.to)}</td><td className={td}>{l.type}</td><td className={`${td} text-right tabular-nums`}>{l.lag ? `${l.lag > 0 ? '+' : ''}${l.lag}d` : '0d'}</td></tr>)}</tbody>
          </> : <>
            <thead><tr><th scope="col" className={th}>ID</th><th scope="col" className={th}>Activity</th><th scope="col" className={`${th} text-right`}>Float</th><th scope="col" className={th}>Finish</th></tr></thead>
            <tbody>{cut(codes).map((c, i) => <tr key={`${c}-${i}`}><td className={`${td} whitespace-nowrap tabular-nums`}>{open(c)}</td><td className={td}>{name(c)}</td><td className={`${td} text-right tabular-nums`}>{details[c]?.float == null ? '' : `${details[c].float}d`}</td><td className={`${td} tabular-nums`}>{details[c]?.finish ? fmtDate(details[c].finish) : ''}</td></tr>)}</tbody>
          </>}
        </table>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-body">
        {n > SHOWN && <button type="button" aria-expanded={all} onClick={() => setAll(v => !v)} className="font-semibold text-accent-600 hover:underline">{all ? 'Show fewer' : `Show all ${n}`}</button>}
        {href && <Link href={href} className="font-semibold text-accent-600 hover:underline">Show these on the Gantt chart</Link>}
        {total > codes.length && !links && <span className="text-warm-600">The first {codes.length} of {total} are listed.</span>}
      </div>
    </div>
  )
}
