'use client'

// Two look-ups on the simulated finish: the date for a level of confidence, and the confidence of a
// date, for the project or its contract milestone. The curve itself is drawn over the histogram
// (FinishDistribution.tsx).

import { useId, useState } from 'react'
import { fmtDate } from '@/lib/format'
import { confidenceOfDate, dateAtConfidence, type RiskCurve } from '@/lib/planning/risk-curve'
import { inputClass } from './ui'

export function RiskLookup({ curve, required, milestone }: { curve: RiskCurve; required?: string | null; milestone?: { label: string; curve: RiskCurve; required?: string | null } | null }) {
  const [on, setOn] = useState<'project' | 'milestone'>('project')
  const active = on === 'milestone' && milestone ? milestone.curve : curve
  const [level, setLevel] = useState(85)
  const [date, setDate] = useState(required ?? milestone?.required ?? dateAtConfidence(curve, 50))
  const id = useId()
  const chance = date ? confidenceOfDate(active, date) : null
  return (
    <div className="space-y-2">
      {milestone && (
        <label htmlFor={`${id}-m`} className="block text-caption text-warm-600">Finish of
          <select id={`${id}-m`} value={on} onChange={e => setOn(e.target.value as 'project' | 'milestone')} className={`${inputClass} mt-0.5 block`}>
            <option value="project">The whole project</option>
            <option value="milestone">{milestone.label}</option>
          </select>
        </label>
      )}
      <div className="grid sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor={`${id}-p`} className="block text-caption text-warm-600">Confidence</label>
          <select id={`${id}-p`} value={level} onChange={e => setLevel(Number(e.target.value))} className={`${inputClass} mt-0.5`}>
            {Array.from({ length: 19 }, (_, i) => (i + 1) * 5).map(p => <option key={p} value={p}>P{p}</option>)}
          </select>
          <p className="mt-1 text-body text-warm-700" aria-live="polite">{level}% of runs finish by <span className="font-semibold text-ink tabular-nums">{fmtDate(dateAtConfidence(active, level))}</span>.</p>
        </div>
        <div>
          <label htmlFor={`${id}-d`} className="block text-caption text-warm-600">Date</label>
          <input id={`${id}-d`} type="date" value={date} onChange={e => setDate(e.target.value)} className={`${inputClass} mt-0.5`} />
          <p className="mt-1 text-body text-warm-700" aria-live="polite">{chance == null ? 'Pick a date.' : <><span className="font-semibold text-ink tabular-nums">{chance === 0 ? 'Under 1%' : chance === 100 ? 'All' : `${chance}%`}</span> of runs finish by {fmtDate(date)}.</>}</p>
        </div>
      </div>
      <p className="text-caption text-warm-600">{active.iterations.toLocaleString('en-US')} runs. {active.p80Range[0] === active.p80Range[1] ? 'More runs would not move the P80 date.' : `Another set of runs would put P80 between ${fmtDate(active.p80Range[0])} and ${fmtDate(active.p80Range[1])}, 95 times in 100.`}</p>
    </div>
  )
}
