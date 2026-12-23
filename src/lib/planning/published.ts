// A plan built in RunF9 and the schedule it is published as are one project, so they must give one finish: the same
// milestone, the same required date and the same number of days on Projects, the plan page and the Overview. Both read
// it from here, through the same analysis an uploaded file goes through. Pure.

import type { Activity, Plan, Relationship, Schedule } from '@/lib/db'
import { analyzeSchedule, type ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import { finishPosition, type FinishPosition } from '@/lib/analysis/finish-position'
import { completeSchedule } from './complete-schedule'
import type { CpmResult, GeneratedSchedule } from './types'

/** The plan's activities and logic as the rows of a published schedule. `idOf` gives each plan activity its row id. */
export function publishedNetwork(g: GeneratedSchedule, scheduleId: string, idOf: (planActivityId: string) => string = id => `${scheduleId}:${id}`): { activities: Activity[]; relationships: Relationship[] } {
  const t = g.cpm?.times ?? {}
  const hasPred = new Set(g.links.map(l => l.to))
  return {
    activities: g.activities.map(a => ({
      id: idOf(a.id), scheduleId, activityId: a.code, name: a.name, wbs: a.phase,
      duration: a.duration, remainingDuration: a.duration, percentComplete: 0,
      earlyStart: t[a.id]?.earlyStart ?? null, earlyFinish: t[a.id]?.earlyFinish ?? null,
      lateStart: t[a.id]?.lateStart ?? null, lateFinish: t[a.id]?.lateFinish ?? null,
      actualStart: null, actualFinish: null,
      // The published version is the baseline for monitoring.
      baselineStart: t[a.id]?.earlyStart ?? null, baselineFinish: t[a.id]?.earlyFinish ?? null,
      totalFloat: t[a.id]?.totalFloat ?? 0, freeFloat: t[a.id]?.freeFloat ?? 0, isCritical: !!t[a.id]?.critical,
      status: 'not_started', activityType: a.type,
      milestoneKind: a.type === 'milestone' ? (a.milestoneKind ?? (hasPred.has(a.id) ? 'finish' : 'start')) : null,
      calendarId: a.calendarId ?? g.defaultCalendarId, constraintType: a.constraint?.type ?? null, constraintDate: a.constraint?.date ?? null,
      category: a.category, sourceId: a.id,
    })),
    relationships: g.links.map(l => ({ id: `${scheduleId}:${l.id}`, scheduleId, predecessorId: idOf(l.from), successorId: idOf(l.to), type: l.type, lag: l.lag })),
  }
}

/** What the Overview of a published version was set to measure: its milestone and required date. */
type Target = Pick<Schedule, 'finishMilestoneId' | 'requiredFinish'>

/**
 * What a scheduler set on the published schedule's Overview, as it applies to the plan now. A required date entered
 * there stands until the plan's own answer changes: the newer decision wins. A schedule that does not say which answer it
 * was published with (an earlier version of RunF9) gives no sign of a change, so the entered date stands.
 */
export function publishedTarget(g: GeneratedSchedule, published: (Target & Pick<Schedule, 'analysis'>) | null | undefined): Target {
  const answered = g.mustFinishBy ?? null, was = published?.analysis?.planRequired
  const changed = answered !== null && was !== undefined && answered !== was
  return { finishMilestoneId: published?.finishMilestoneId ?? null, requiredFinish: changed ? null : published?.requiredFinish ?? null }
}

/**
 * The required finish the plan answered for this published schedule. Earlier versions of RunF9 published without it: the
 * plan's date now stands in, for the version the plan calls its own, and is kept from then on. Undefined when not known.
 */
export function publishedAnswer(s: Pick<Schedule, 'id' | 'analysis'>, plan: Pick<Plan, 'scheduleId' | 'generated'> | null | undefined): string | null | undefined {
  if (s.analysis?.planRequired !== undefined) return s.analysis.planRequired
  return plan?.generated && plan.scheduleId === s.id ? plan.generated.mustFinishBy ?? null : undefined
}

function analyse(g: GeneratedSchedule, net: ReturnType<typeof publishedNetwork>, cpm: CpmResult | null, target: Target, today?: string): ScheduleAnalysis {
  return analyzeSchedule({
    activities: net.activities, links: net.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm,
    // The required completion answered in the interview is the project's, as a P6 Must Finish By is: the plan's float is measured to it.
    reportedFinish: null, mustFinishBy: g.mustFinishBy ?? null, finishMilestoneId: target.finishMilestoneId, enteredRequired: target.requiredFinish,
    today, dataDate: g.projectStart, calendars: g.calendars, defaultCalendarId: g.defaultCalendarId,
  })
}

/** The analysis a new published version is stored with, so its Overview knows the plan's required date. */
export function publishedAnalysis(g: GeneratedSchedule, net: ReturnType<typeof publishedNetwork>, today: string): ScheduleAnalysis {
  const done = completeSchedule({
    activities: net.activities, relationships: net.relationships, calendars: g.calendars, defaultCalendarId: g.defaultCalendarId,
    projectStart: g.projectStart, projectFinish: null, dataDate: g.projectStart, mustFinishBy: g.mustFinishBy ?? null,
    progressMode: 'retained', options: null, // a plan has no progress and counts whole days
  })
  return { ...analyse(g, { ...net, activities: done.activities }, done.cpm, { finishMilestoneId: null, requiredFinish: null }, today), planRequired: g.mustFinishBy ?? null }
}

/** Where a plan stands against its finish: what the Overview of the schedule published from it shows. */
export function planFinish(g: GeneratedSchedule | null | undefined, published?: Parameters<typeof publishedTarget>[1]): FinishPosition | null {
  if (!g?.cpm) return null
  return finishPosition(analyse(g, publishedNetwork(g, 'plan', id => id), g.cpm, publishedTarget(g, published)))
}
