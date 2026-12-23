// The data date of an upload whose file has none (Excel, CSV, PDF). Work that is under way is scheduled from the data
// date on; without one RunF9 can only continue it from its actual start, which is too early. Pure.

import type { Activity } from '@/lib/db'
import { addDaysIso } from '@/lib/parsers/types'
import { isDay as isCalendarDay } from './calendar'

/** A real calendar day, YYYY-MM-DD, in the years a data date can have (1900 to 2099). */
export const isDay = (v: unknown): v is string => isCalendarDay(v) && /^(19|20)/.test(v)

type Progress = Pick<Activity, 'actualStart' | 'actualFinish' | 'percentComplete'>
/**
 * Work reported without a data date: RunF9 cannot know the day the progress was recorded. The last actual date in the
 * file is the earliest it can be; the next weekday after it is suggested. Null when there is no progress.
 */
export function missingDataDate(dataDate: string | null, activities: Progress[]): { latestActual: string | null; suggested: string | null } | null {
  if (dataDate) return null
  let latest: string | null = null, progress = false, open = false
  for (const a of activities) {
    if (a.percentComplete > 0) progress = true
    if (!a.actualFinish) open = true
    for (const d of [a.actualStart, a.actualFinish]) if (d) { progress = true; const day = d.slice(0, 10); if (!latest || day > latest) latest = day }
  }
  // A finished project has no remaining work to place.
  if (!progress || !open) return null
  let next = latest
  if (next) do next = addDaysIso(next, 1); while ([0, 6].includes(new Date(`${next}T00:00:00Z`).getUTCDay()))
  return { latestActual: latest, suggested: next }
}
export const NO_DATA_DATE_WARNING = 'This file reports progress but has no data date, so RunF9 places the remaining work right after its actual start and the forecast is too early. Set the data date to correct it.'
/** `updates`: the project has an upload with a data date, which stays its newest one until this one has a data date too. */
export const noDataDateWarning = (updates: boolean) => `${NO_DATA_DATE_WARNING}${updates ? ' Until it has a data date, Projects keeps showing the previous update.' : ''}`
