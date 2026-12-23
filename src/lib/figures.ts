// How days, lags and the critical definition are written in every report and export, so no two of them
// differ: at most two decimals, and a lag that runs on a 24-hour calendar is never shown as work days. Pure.

import type { LagCalendar, ScheduleOptions } from '@/lib/planning/types'
import { criticalRuleText } from '@/lib/planning/cpm-input'

/** At most two decimals: 8.91 - 12.79 prints -3.88, not -3.879999999999999. */
export const num2 = (n: number): number => Math.round(n * 100) / 100 || 0

type Options = Pick<ScheduleOptions, 'lagCalendar' | 'criticalRule'> | null | undefined
/** The lag counts elapsed days: by the relationship's own setting (MS Project), else the schedule's (P6). */
export const lagIsElapsed = (l: { lagCalendar?: LagCalendar | null }, options: Options): boolean => (l.lagCalendar ?? options?.lagCalendar) === '24h'
/** "+2d", "-1.5d", "+7ed" (elapsed days); empty for no lag. */
export const lagText = (lag: number, elapsed = false): string => { const n = num2(lag); return n ? `${n > 0 ? '+' : ''}${n}${elapsed ? 'ed' : 'd'}` : '' }
/** Said once beside a table that shows such a lag. */
export const ELAPSED_NOTE = 'ed = elapsed days: this lag runs around the clock, so it is not counted in work days.'

/** Open work is critical by the schedule's own rule; without one, at a total float of 0 or less. */
export const isCriticalBy = (a: { isCritical: boolean; totalFloat: number }, options: Options): boolean => (options?.criticalRule ? a.isCritical : a.totalFloat <= 0)
export const criticalText = (options: Options): string => criticalRuleText(options?.criticalRule)
