'use client'

// The second, third, fourth and fifth most critical chains into the contract milestone, beside the driving one
// (Analysis tools). Worked out by the server when the card is asked for them.

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ChevronRight, Loader2 } from 'lucide-react'
import { fmtDate } from '@/lib/format'
import { ganttHref, MAX_LINK_CODES } from '@/lib/gantt/view'
import { buttonClass } from './ui'

interface Act { id: string; code: string; name: string; start: string | null; finish: string | null; totalFloat: number | null }
interface Result { basisLabel: string; to: Act; finished: boolean; paths: { path: number; relativeFloat: number; joins: Act | null; activities: Act[] }[] }
const th = 'px-2 py-1.5 border-b border-warm-300 text-left text-caption font-semibold text-warm-600'
const td = 'px-2 py-1.5 border-b border-warm-200 align-top text-body'

export function FloatPaths({ scheduleId, basis, rev }: { scheduleId: string; basis: 'submitted' | 'scenario'; rev: number }) {
  const [data, setData] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  useEffect(() => { setData(null); setErr(''); setOpen(null) }, [scheduleId, basis, rev])
  const run = async () => {
    setBusy(true); setErr('')
    try {
      const r = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}/float-paths${basis === 'scenario' ? '?basis=scenario' : ''}`)
      const d = await r.json()
      if (r.ok) setData(d); else setErr(d.error || 'The float paths could not be worked out.')
    } catch { setErr('Could not reach RunF9. Check your connection and try again.') } finally { setBusy(false) }
  }
  return (
    <div className="space-y-3">
      <p className="text-body text-warm-600">The chains of work closest to moving the contract milestone: path 1 drives it, and each next path shows how many work days it can slip before it does.</p>
      {!data && <button type="button" onClick={run} disabled={busy} className={buttonClass.secondary}>{busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}List float paths 1 to 5</button>}
      {err && <p role="alert" className="text-body text-status-at-risk">{err}</p>}
      {data && (data.paths.length === 0
        ? <p className="text-body text-warm-700">{data.finished ? `${data.to.code} ${data.to.name} is finished, so nothing leads into it now.` : `No unfinished work leads into ${data.to.code} ${data.to.name}.`}</p>
        : <>
          <p className="text-body text-ink">Into <span className="font-semibold">{data.to.code} {data.to.name}</span>, {fmtDate(data.to.finish)}{data.to.totalFloat != null ? `, total float ${data.to.totalFloat}d` : ''} <span className="text-warm-600">({data.basisLabel})</span></p>
          <ul className="divide-y divide-warm-200 border-y border-warm-200">
            {data.paths.map(p => {
              const a = p.activities, first = a[0], last = a[a.length - 1], on = open === p.path
              return (
                <li key={p.path}>
                  <button type="button" aria-expanded={on} onClick={() => setOpen(on ? null : p.path)} className="flex w-full items-start gap-2.5 py-2.5 text-left hover:bg-warm-50">
                    <ChevronRight size={15} aria-hidden="true" className={`mt-1 flex-shrink-0 text-warm-600 transition-transform ${on ? 'rotate-90' : ''}`} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-subhead font-medium text-ink">Path {p.path} <span className="text-body font-normal text-warm-600">{a.length} {a.length === 1 ? 'activity' : 'activities'}, {fmtDate(first.start)} to {fmtDate(last.finish)}</span></span>
                      <span className="block truncate text-body text-warm-600">{first.code} {first.name}{a.length > 1 ? ` to ${last.code} ${last.name}` : ''}{p.joins ? `, then into ${p.joins.code} ${p.joins.name}` : ''}</span>
                    </span>
                    <span className={`flex-shrink-0 text-body tabular-nums ${p.path === 1 ? 'font-semibold text-status-at-risk' : 'text-ink'}`}>{p.path === 1 ? 'Driving' : p.relativeFloat === 0 ? 'Also driving' : `${p.relativeFloat}d to spare`}</span>
                  </button>
                  {on && (
                    <div className="pb-3 pl-[25px]">
                      <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={`Activities on path ${p.path}`}>
                        <table className="w-full min-w-[480px]"><thead><tr><th className={th}>ID</th><th className={th}>Activity</th><th className={th}>Start</th><th className={th}>Finish</th><th className={`${th} text-right`}>Total float</th></tr></thead>
                          <tbody>{a.map(x => <tr key={x.id}><td className={`${td} whitespace-nowrap tabular-nums`}><Link href={ganttHref(scheduleId, { activity: x.code })} className="font-medium text-accent-600 hover:underline">{x.code}</Link></td><td className={td}>{x.name}</td><td className={`${td} tabular-nums`}>{fmtDate(x.start)}</td><td className={`${td} tabular-nums`}>{fmtDate(x.finish)}</td><td className={`${td} text-right tabular-nums`}>{x.totalFloat == null ? '—' : `${x.totalFloat}d`}</td></tr>)}</tbody>
                        </table>
                      </div>
                      {a.length <= MAX_LINK_CODES && <Link href={ganttHref(scheduleId, { codes: a.map(x => x.code), group: 'none' })} className="mt-2 inline-block text-body font-semibold text-accent-600 hover:underline">Show this path on the Gantt chart</Link>}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
          <p className="text-caption text-warm-600">Days are work days on each activity&apos;s own calendar, from the free float of the links between open activities. Total float can differ from them where calendars or constraints differ.</p>
        </>)}
    </div>
  )
}
