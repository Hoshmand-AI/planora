// From a parsed file to the rows and facts RunF9 stores: the same steps for a new upload and for one that is read again
// from its kept original (reread.ts), so both give the same numbers.

import { assessFileTargets, type BaselineMeta } from '@/lib/analysis/baseline'
import { shiftHoursIfDifferent } from '@/lib/parsers/p6-common'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { completeSchedule, type CompletionResult } from '@/lib/planning/complete-schedule'
import { scheduleOptionsFrom } from '@/lib/planning/cpm-input'
import type { ProgressMode, ScheduleOptions } from '@/lib/planning/types'
import { resolveProgressMode } from '@/lib/planning/upload-rules'
import { classifySchedule, normalizeCalendar } from '@/lib/semantic/taxonomy'

export interface ScheduleReading {
  /** Import notes, the calculation's first */
  warnings: string[]
  /** Activities whose category was recognized */
  classified: number
  progressMode: ProgressMode
  baselineMeta: BaselineMeta
  options: ScheduleOptions | null
  /** The finish in the file's own header */
  reportedFinish: string | null
  completed: CompletionResult
}

/** Reads and calculates a parsed file. Changes `parsed`: its activities get categories and calculated dates, its calendars their canonical name. */
export function readParsed(parsed: ParsedSchedule, o: { projectType?: string | null; progressMode?: ProgressMode | null }): ScheduleReading {
  // Semantic normalization: firms label activities and calendars differently; map them to shared meaning.
  // Highway, bridge and airfield uploads are read with the road vocabulary (paving, signals, seeding, cure).
  let classified = 0
  const { results: classes } = classifySchedule(parsed.activities, o.projectType)
  parsed.activities.forEach((a, i) => {
    a.category = classes[i].category
    if (classes[i].category !== 'other') classified++
  })
  const warnings = [...parsed.warnings]
  for (const cal of parsed.calendars) {
    // Named by the shift it works: its hours-per-day setting is only how days are shown.
    const n = normalizeCalendar({ name: cal.name, workDays: cal.workDays, hoursPerDay: (parsed.options && shiftHoursIfDifferent(cal)) || cal.hoursPerDay })
    cal.sourceName = cal.sourceName || cal.name
    cal.canonical = n.canonical
    if (n.conflict) warnings.push(`Calendar "${cal.name}": ${n.conflict}`)
  }

  // Progress mode: the scheduler's choice, else the file's own P6 setting (SCHEDOPTIONS).
  const { mode: progressMode, warning: modeWarning } = resolveProgressMode(o.progressMode, parsed.progressMode ?? null)
  if (modeWarning) warnings.push(modeWarning)

  // Baseline facts judged on the file's own dates, before RunF9 recalculates them: the P6 project
  // baseline exported with the file, and whether its target dates are a baseline or just the planned
  // dates of not-started work (src/lib/analysis/baseline.ts).
  const baselineMeta: BaselineMeta = { embedded: parsed.embeddedBaseline ?? null, fileTargets: assessFileTargets(parsed.activities, null, parsed.sourceType) }

  const options = scheduleOptionsFrom(parsed.options)
  // Recalculate the network (never trust header dates or stored float).
  const reportedFinish = parsed.projectFinish
  const completed = completeSchedule({
    activities: parsed.activities, relationships: parsed.relationships, calendars: parsed.calendars, defaultCalendarId: parsed.defaultCalendarId,
    projectStart: parsed.projectStart, projectFinish: parsed.projectFinish ?? parsed.mustFinishBy ?? null, dataDate: parsed.dataDate,
    mustFinishBy: parsed.mustFinishBy ?? null, progressMode, options, fileTimes: parsed.fileTimes ?? null,
  })
  parsed.activities = completed.activities
  parsed.projectStart = completed.projectStart
  if (completed.note) warnings.unshift(completed.note)
  return { warnings, classified, progressMode, baselineMeta, options, reportedFinish, completed }
}
