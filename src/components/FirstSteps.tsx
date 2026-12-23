'use client'

// The first-steps card on the Overview of a person's first real project. Each step ticks itself from what RunF9
// already holds (src/lib/server/help.ts); the card leaves when it is put away or everything is done.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { Check, X } from 'lucide-react'
import type { Step, StepId } from '@/lib/help-state'
import { postJson } from '@/components/ui'
import { openHelp } from '@/components/HelpPanel'
import { useApp } from '@/app/dashboard/layout'

const LABEL: Record<StepId, string> = {
  questions: 'Answer the questions about your data',
  checks: 'Look at the failed checks',
  compare: 'Add last month’s update and compare',
  export: 'Export the schedule',
  feedback: 'Tell us what you think',
}

const labelOf = (s: Step) => (s.to ? `Export back to ${s.to}` : LABEL[s.id])

export function FirstSteps() {
  const { selectedSchedule, schedules, openUpload } = useApp()
  const id = selectedSchedule?.id
  const [steps, setSteps] = useState<{ id: string; list: Step[] } | null>(null)
  const load = useCallback(() => {
    if (!id) return
    fetch(`/api/help/steps?schedule=${encodeURIComponent(id)}`).then(r => (r.ok ? r.json() : null)).then(d => setSteps(d?.steps ? { id, list: d.steps } : null)).catch(() => {})
  }, [id])
  // Also when an upload is added: an older one leaves this project open.
  useEffect(() => { load() }, [load, schedules.length])
  useEffect(() => { window.addEventListener('runf9:feedback-sent', load); return () => window.removeEventListener('runf9:feedback-sent', load) }, [load])
  if (!steps || steps.id !== id) return null

  const link = 'text-left font-medium text-accent-600 hover:underline'
  const act = (step: Step) => {
    const { id: s, ready } = step
    if (s === 'compare' && ready) return <Link href={`/dashboard/tools?schedule=${encodeURIComponent(id!)}#compare`} className={link}>Compare your updates</Link>
    if (s === 'compare') return <button type="button" onClick={openUpload} className={link}>{LABEL[s]}</button>
    if (s === 'feedback') return <button type="button" onClick={openHelp} className={link}>{LABEL[s]}</button>
    return <Link href={s === 'export' ? `/dashboard/tools?schedule=${encodeURIComponent(id!)}#export` : `/dashboard/quality?schedule=${encodeURIComponent(id!)}`} className={link}>{labelOf(step)}</Link>
  }
  const done = steps.list.filter(s => s.done).length
  return (
    <section aria-labelledby="first-steps-h" className="rounded-[14px] border border-warm-200 bg-white px-5 py-4">
      <div className="flex items-center gap-3">
        <h2 id="first-steps-h" className="flex-1 text-heading font-semibold text-ink">First steps</h2>
        <span className="text-caption tabular-nums text-warm-600">{done} of {steps.list.length} done</span>
        <button type="button" aria-label="Put the first steps away" onClick={() => { setSteps(null); void postJson('/api/help', { action: 'dismiss_steps' }) }}
          className="-mr-2 grid h-9 w-9 place-items-center rounded-lg text-warm-600 hover:bg-warm-100 hover:text-ink"><X size={16} aria-hidden="true" /></button>
      </div>
      <ul className="mt-1 grid gap-x-8 sm:grid-cols-2">
        {steps.list.map(s => (
          <li key={s.id} className="flex items-center gap-2.5 py-1.5 text-body">
            <span aria-hidden="true" className={`grid h-5 w-5 flex-shrink-0 place-items-center rounded-full border ${s.done ? 'border-status-on-track bg-status-on-track-bg text-status-on-track' : 'border-warm-300'}`}>{s.done && <Check size={12} />}</span>
            {s.done ? <span className="text-warm-600">{labelOf(s)}<span className="sr-only">: done</span></span> : <span className="min-w-0">{act(s)}{s.note && <span className="text-warm-600"> · {s.note}</span>}</span>}
          </li>
        ))}
      </ul>
    </section>
  )
}
