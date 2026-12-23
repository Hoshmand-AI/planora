// One way to compare a pair of updates, used by the Compare page and by every written report that
// prints a comparison, so the causes of a finish movement never differ between them: both take them
// from the windows attribution of that same pair.

import type { ScheduleComparison } from '@/lib/analysis/compare'
import { compareSchedules, type CompareSide } from '@/lib/analysis/compare'
import { analyzeWindow, type WindowRow, type WindowUpdate } from '@/lib/analysis/windows'
import { finishPosition } from '@/lib/analysis/finish-position'
import type { loadScheduleData } from './service'

export type LoadedUpdate = NonNullable<Awaited<ReturnType<typeof loadScheduleData>>>

/** One update as the compare engine reads it. */
export const compareSide = (d: LoadedUpdate): CompareSide => ({
  schedule: { id: d.schedule.id, name: d.schedule.name, version: d.schedule.version, dataDate: d.schedule.dataDate, forecastFinish: d.analysis.forecastFinish, projectKey: d.schedule.projectKey ?? null },
  // File to file: the activities as the file gave them, not measured against the project's baseline.
  activities: d.fileActivities, relationships: d.relationships, longestPath: d.analysis.longestPathSet ?? d.analysis.longestPath,
  finishMilestone: d.analysis.finishMilestone ? { code: d.analysis.finishMilestone.code, forecastFinish: d.analysis.finishMilestone.forecastFinish } : null,
  finish: finishPosition(d.analysis),
  calendars: d.schedule.calendars, defaultCalendarId: d.schedule.defaultCalendarId, violations: d.analysis.violations ?? [],
  logicLongestPath: d.cpm?.logicLongestPath ?? [], logicFinish: d.cpm?.logicFinish ?? null, options: d.schedule.options ?? null,
  p6: d.schedule.sourceType === 'p6_xer' || d.schedule.sourceType === 'p6_xml' ? { baselineFinishes: d.schedule.baselineMeta?.embedded?.finishes ?? null } : null,
})
const windowUpdate = (d: LoadedUpdate): WindowUpdate => ({ schedule: d.schedule, activities: d.activities, relationships: d.relationships, analysis: d.analysis })

/** Compare an earlier with a later update, with the windows attribution of the pair as the finish causes. */
export function comparePair(before: LoadedUpdate, after: LoadedUpdate): ScheduleComparison {
  let window: WindowRow | null = null
  try { window = analyzeWindow(windowUpdate(before), windowUpdate(after)) } catch { window = null }
  return compareSchedules(compareSide(before), compareSide(after), { window })
}
