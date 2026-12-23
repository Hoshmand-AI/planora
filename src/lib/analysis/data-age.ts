// How old a schedule's data date is, and what that allows RunF9 to say about today. Work between two monthly updates is
// counted to today; a file older than that is not evidence that its work is late, so it is counted to its own data date
// and every screen says how old it is. Pure.

import { fmtDate } from '@/lib/format'

/** An uploaded schedule whose data date is older than this needs a status update. */
export const STALE_DATA_DATE_DAYS = 45

export const dataAge = (dataDate: string | null | undefined, today: string): number | null =>
  (dataDate ? Math.max(0, Math.round((Date.parse(today.slice(0, 10) + 'T00:00:00Z') - Date.parse(dataDate.slice(0, 10) + 'T00:00:00Z')) / 86_400_000)) : null)

export const isStale = (dataDate: string | null | undefined, today: string) => (dataAge(dataDate, today) ?? 0) > STALE_DATA_DATE_DAYS

/** The day late work is counted to: today, or the data date of a schedule too old to say what is late today. */
export const countedTo = (dataDate: string | null | undefined, today: string): string => (dataDate && isStale(dataDate, today) ? dataDate.slice(0, 10) : today)

export const staleNote = (dataDate: string, today: string): string =>
  `The schedule is statused to ${fmtDate(dataDate)}, ${dataAge(dataDate, today)} days ago. Upload the latest update to see what is late today.`
