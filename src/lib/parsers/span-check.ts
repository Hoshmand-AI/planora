// Durations against the file's own dates: a duration far from the days between start and finish points at a wrong unit
// (weeks or hours read as days) or at a number read from the wrong column.

import { farFromSpan, manyOff } from './field-values'
import type { ExceptionCollector } from './exceptions'

export interface Span { id: string; days: number; /** Work days from start to finish */ work: number; /** Calendar days */ all: number }

const HOW = {
  sheet: 'RunF9 calculates from the durations, so check their unit.',
  print: 'RunF9 calculates from the durations, so check them against the print.',
}

/** What to tell the user when many durations do not fit the dates; null when they do. */
export function spanCheck(spans: Span[], source: keyof typeof HOW): { text: string; record: Parameters<ExceptionCollector['add']>[0] } | null {
  const off = spans.filter(s => farFromSpan(s.days, s.work, s.all))
  if (!manyOff(off.length, spans.length)) return null
  const ratios = off.map(s => s.work / s.days).sort((a, b) => a - b)
  const mid = ratios[Math.floor(ratios.length / 2)]
  const hint = mid > 3.5 && mid < 7 ? ' The numbers look like weeks.' : mid > 15 && mid < 30 ? ' The numbers look like months.' : mid > 0.08 && mid < 0.16 ? ' The numbers look like hours.' : ''
  return {
    text: `${off.length.toLocaleString('en-US')} of ${spans.length.toLocaleString('en-US')} duration${spans.length === 1 ? '' : 's'} do not fit the file's own dates (${off.slice(0, 2).map(s => `${s.id}: ${s.days} days, but ${s.work} work days from start to finish`).join('; ')}).${hint} ${HOW[source]}`,
    record: { severity: 'warning', entity: 'activity', lead: true, field: 'Duration against dates', disposition: 'converted', count: off.length, examples: off.map(s => `${s.id} (${s.days} d against ${s.work} d)`), message: `Durations differ widely from the work days between Start and Finish; the durations were used.${hint}` },
  }
}
