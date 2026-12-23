// The cumulative finish curve (S-curve) of a schedule risk analysis: the finish date reached at each
// whole percent of confidence, and the two look-ups a scheduler makes on it. Pure; used by the server
// (./sra.ts) and the risk panel.

import { fromDayNumber } from './calendar'

export interface RiskCurve {
  /** finish[k] = the date by which (k+1)% of the simulated runs finish, k = 0..99 */
  finish: string[]
  iterations: number
  /** 95% sampling range of the P80 date for this number of runs: more runs narrow it */
  p80Range: [string, string]
}

/** From simulated finishes as day numbers, ascending. */
export function riskCurve(sorted: number[]): RiskCurve {
  const n = sorted.length
  const at = (rank: number) => fromDayNumber(sorted[Math.min(n - 1, Math.max(0, rank - 1))])
  // Order-statistic interval: the rank of the P80 date varies as a binomial count.
  const spread = 1.96 * Math.sqrt(n * 0.8 * 0.2)
  return {
    finish: Array.from({ length: 100 }, (_, k) => at(Math.ceil(((k + 1) * n) / 100))),
    iterations: n,
    p80Range: [at(Math.floor(0.8 * n - spread)), at(Math.ceil(0.8 * n + spread) + 1)],
  }
}

/** The date reached with `percent` (1 to 100) confidence. */
export const dateAtConfidence = (c: Pick<RiskCurve, 'finish'>, percent: number): string => c.finish[Math.min(99, Math.max(0, Math.round(percent) - 1))]

/** The whole percent of runs that finish on or before `date` (0 to 100). */
export function confidenceOfDate(c: Pick<RiskCurve, 'finish'>, date: string): number {
  let n = 0
  for (const d of c.finish) if (d <= date) n++
  return n
}
