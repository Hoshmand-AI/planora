'use client'

// How the simulated finish dates spread: one bar per date range. The runs that finish by the required date
// are drawn in green; the figure beside the chart ("chance of meeting …") says the same in a number.
// The line over the bars is the share of runs finished by each date (0 to 100%), and the look-ups under
// it read a date for a confidence level and the other way round. Used by the plan's risk panel and by the risk analysis of an uploaded schedule.

import { fmtDate } from '@/lib/format'
import type { RiskCurve } from '@/lib/planning/risk-curve'
import { RiskLookup } from './RiskCurve'

export function FinishDistribution({ histogram, iterations, required, median, curve, milestone }: {
  histogram: { from: string; to: string; count: number }[]
  iterations?: number
  /** The date to meet, when there is one */
  required?: string | null
  median: string
  curve?: RiskCurve | null
  milestone?: { label: string; curve: RiskCurve; required?: string | null } | null
}) {
  if (!histogram.length) return null
  const max = Math.max(1, ...histogram.map(h => h.count))
  const first = histogram[0], last = histogram[histogram.length - 1]
  // The curve on the bars' own scale: each point sits at the right edge of its day.
  const day = (d: string) => Date.parse(d.slice(0, 10)) / 86_400_000
  const width = (day(first.to) - day(first.from) + 1) * histogram.length
  const points = curve ? ['0,100', ...curve.finish.map((d, k) => `${Math.min(100, ((day(d) - day(first.from) + 1) / width) * 100).toFixed(2)},${99 - k}`)].join(' ') : ''
  return (
    <div>
      <div className="text-caption text-warm-600 mb-1">Finish date distribution{iterations ? ` (${iterations.toLocaleString()} runs)` : ''}{curve && <span className="ml-3 inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-0.5 w-4 bg-ink" />share of runs finished, 0 to 100%</span>}</div>
      <div className="relative flex items-end gap-0.5 h-24" role="img" aria-label={`Histogram of simulated finish dates from ${fmtDate(first.from)} to ${fmtDate(last.to)}; median ${fmtDate(median)}.`}>
        {histogram.map((h, i) => (
          <div key={i} title={`${fmtDate(h.from)}–${fmtDate(h.to)}: ${h.count} runs`} className={`flex-1 rounded-t ${required && h.to <= required ? 'bg-status-on-track/70' : 'bg-accent-500/70'}`} style={{ height: `${Math.max(2, (h.count / max) * 100)}%` }} />
        ))}
        {curve && <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full text-ink"><polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" /></svg>}
      </div>
      <div className="flex justify-between text-caption text-warm-600 mt-1 tabular-nums"><span>{fmtDate(first.from)}</span><span>{fmtDate(last.to)}</span></div>
      {curve && <div className="mt-3"><RiskLookup curve={curve} required={required} milestone={milestone} /></div>}
    </div>
  )
}
