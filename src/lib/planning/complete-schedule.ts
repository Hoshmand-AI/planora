// RunF9 recalculates every uploaded schedule that has logic, instead of trusting the dates and
// float written in the file: a reviewer needs to know whether the contractor's float is real, and
// mixing the file's early dates with RunF9's late dates produced inconsistent float. The file's
// own finish and float are kept as a snapshot so the differences can be shown. Files without
// logic keep their listed dates and make no critical-path claims.

import type { Activity, Relationship } from '@/lib/db'
import type { CpmResult, ProgressMode, ScheduleOptions, WorkCalendar } from './types'
import { runCpm } from './cpm'
import { assumedFinishOf, buildCpmInput, isMinutePrecise, networkActivityOf, networkLinkOf, scheduledRemaining } from './cpm-input'
import type { FileTimes } from '@/lib/parsers/types'
import { fmtDate } from '@/lib/format'

export { assumedFinishOf, scheduledRemaining }

export interface CompletionResult {
  activities: Activity[]
  projectStart: string | null
  /** Forecast finish: RunF9's logic-driven finish when it recalculated, else the file's */
  projectFinish: string | null
  /** What RunF9 did, in plain language (shown to the user), or null if nothing was needed */
  note: string | null
  hasLogic: boolean
  cpm: CpmResult | null
  /** The file's own calculated dates and float per activity id, when the file carried calculated values */
  fileValues: Map<string, FileValues> | null
}

/** The file's own calculated values for one activity, before RunF9 recalculated it. */
export interface FileValues {
  earlyStart?: string | null
  earlyFinish: string | null
  lateStart?: string | null
  lateFinish?: string | null
  totalFloat: number | null
  /** The same dates with their time of day, right after an import (they are not stored) */
  at?: FileTimes
}

/** True when the file arrived without usable calculated dates/float. */
export function needsCompletion(activities: Activity[], projectFinish: string | null): boolean {
  const work = activities.filter(a => a.activityType !== 'summary')
  if (!work.length) return false
  // Float of 0 everywhere is a real result when the file gives late dates (one critical chain).
  const noFloat = work.every(a => !a.totalFloat) && !work.some(a => a.lateStart || a.lateFinish)
  const noDates = work.filter(a => a.earlyStart && a.earlyFinish).length < work.length * 0.5
  return noFloat || noDates || !projectFinish
}

export function completeSchedule(input: {
  activities: Activity[]
  relationships: Relationship[]
  calendars: WorkCalendar[]
  defaultCalendarId: string | null
  projectStart: string | null
  projectFinish: string | null
  dataDate: string | null
  /** Required finish from the file (P6 Must Finish By); float is measured against it */
  mustFinishBy?: string | null
  progressMode?: ProgressMode
  /** The schedule's calculation options (time unit, lag calendar, critical definition); none = whole days */
  options?: ScheduleOptions | null
  /** The file's dates with their times (ParsedSchedule.fileTimes), at import */
  fileTimes?: Record<string, FileTimes> | null
}): CompletionResult {
  const { relationships, calendars } = input
  // Level of effort and WBS summary activities are never critical (nor counted or listed as such),
  // whatever the file says: their dates follow other work, they do not drive it.
  const activities = input.activities.map(a => (a.activityType === 'loe' || a.activityType === 'summary' ? { ...a, isCritical: false } : { ...a }))
  const hasLogic = relationships.length > 0
  const earliest = activities.map(a => a.actualStart || a.earlyStart).filter((d): d is string => !!d).sort()[0] || null
  const latest = activities.map(a => a.actualFinish || a.earlyFinish).filter((d): d is string => !!d).sort().pop() || null
  const fileHadResults = !needsCompletion(activities, input.projectFinish)

  if (!hasLogic) {
    if (fileHadResults) return { activities, projectStart: input.projectStart, projectFinish: input.projectFinish || latest, note: null, hasLogic, cpm: null, fileValues: null }
    // No relationships: float and the critical path cannot be known. Don't call everything critical.
    for (const a of activities) a.isCritical = false
    return {
      activities, projectStart: input.projectStart || earliest, projectFinish: input.projectFinish || latest, hasLogic, cpm: null, fileValues: null,
      note: 'This file has no activity relationships, so float and the critical path cannot be calculated. Dates are shown as listed in the file.',
    }
  }

  // A file built for import (P6 Excel template) can carry logic but no dates at all: it is then
  // scheduled from today, and the note says so (the dates are not the contractor's).
  const undated = !input.projectStart && !earliest && !input.dataDate
  const projectStart = input.projectStart || earliest || input.dataDate || new Date().toISOString().slice(0, 10)
  const work = activities.filter(a => a.activityType !== 'summary' && a.activityType !== 'loe')
  const fileValues = fileHadResults
    ? new Map<string, FileValues>(work.map(a => [a.id, { earlyStart: a.earlyStart, earlyFinish: a.earlyFinish, lateStart: a.lateStart, lateFinish: a.lateFinish, totalFloat: input.fileTimes?.[a.id] ? input.fileTimes[a.id].totalFloat : Number.isFinite(a.totalFloat) ? a.totalFloat : null, ...(input.fileTimes?.[a.id] ? { at: input.fileTimes[a.id] } : {}) }]))
    : null
  let res: CpmResult
  try {
    res = runCpm(buildCpmInput({
      projectStart, dataDate: input.dataDate, mustFinishBy: input.mustFinishBy, progressMode: input.progressMode, options: input.options,
      activities: work.map(networkActivityOf), links: relationships.map(networkLinkOf), calendars, defaultCalendarId: input.defaultCalendarId, linkFloat: true,
    }))
  } catch {
    return { activities, projectStart: input.projectStart || earliest, projectFinish: input.projectFinish || latest, hasLogic, cpm: null, fileValues: null, note: 'RunF9 could not recalculate this schedule; dates are shown as listed in the file.' }
  }
  let filled = 0
  for (const a of work) {
    const t = res.times[a.id]
    if (!t) continue
    a.earlyStart = t.earlyStart
    a.earlyFinish = t.earlyFinish
    a.lateStart = t.lateStart
    a.lateFinish = t.lateFinish
    a.totalFloat = t.totalFloat
    a.freeFloat = t.freeFloat
    a.isCritical = t.critical && a.status !== 'complete'
    filled++
  }
  const mode = (res.progressMode === 'retained' ? 'retained logic' : 'progress override') + (isMinutePrecise(input.options) ? ', to the minute on each calendar’s working hours' : '')
  const note = fileHadResults
    ? `RunF9 recalculated all ${filled} activities from their durations, logic, calendars and constraints (${mode}) instead of using the dates and float stored in the file; differences from the file are listed in the analysis.`
    : `The file did not include calculated dates or float, so RunF9 scheduled ${filled} activities from their durations, logic and calendars (${mode}; critical path and float are RunF9's calculation).`
      + (undated ? ` It has no project start, data date or activity dates either, so the network was scheduled from ${fmtDate(projectStart)}, the day it was first calculated: the durations, logic and float are the file's, the calendar dates are not.` : '')
  // The later of what logic gives and what the dates show: a mandatory constraint can hold work later than logic,
  // and the finish is never earlier than the last activity on screen.
  return { activities, projectStart, projectFinish: res.logicFinish > res.projectFinish ? res.logicFinish : res.projectFinish, hasLogic, cpm: res, fileValues, note }
}
