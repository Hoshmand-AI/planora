// The contract milestone that recovery, risk analysis and reports measure against, and the date it
// must meet. Pure (no database access), so it is unit tested.

import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import type { Activity } from '@/lib/db'
import type { SraMilestone } from './sra'

/** Finish constraints whose date is a contract date the milestone must meet. */
export const FINISH_DATE_CONSTRAINTS = new Set(['FNLT', 'FO', 'MFO'])

type Limits = Pick<Activity, 'constraintType' | 'constraintDate'> & Partial<Pick<Activity, 'constraint2Type' | 'constraint2Date'>>
/**
 * The finish date an activity is held to. It can be the second constraint: MS Project keeps a Deadline beside "Start No
 * Earlier Than", and P6 has a secondary constraint. Beside a mandatory constraint the second one does not count.
 */
export function finishLimitOf(a: Limits): { type: string; date: string } | null {
  if (a.constraintType && FINISH_DATE_CONSTRAINTS.has(a.constraintType) && a.constraintDate) return { type: a.constraintType, date: a.constraintDate }
  if (a.constraintType === 'MSO' || !a.constraint2Type || !a.constraint2Date) return null
  return FINISH_DATE_CONSTRAINTS.has(a.constraint2Type) ? { type: a.constraint2Type, date: a.constraint2Date } : null
}

/** The contract milestone recovery and risk analysis measure against, and the date it must meet. */
export interface ContractTarget {
  milestoneId: string | null
  code: string | null
  name: string | null
  /** The date to meet (one entered in RunF9, else the milestone's FNLT / FO / MFO date, else Must Finish By); null when there is none */
  date: string | null
  /**
   * `date` is the P6 Must Finish By and other work finishes after the milestone. That date is the project's: the last
   * activity must meet it, not the milestone, so nothing may compare the milestone's forecast with it.
   */
  project?: boolean
  /** The last activity of the schedule, which `project` is measured on */
  last?: { code: string; name: string } | null
  /** Where the date comes from, in words */
  dateSource: string | null
  designated: boolean
  /** The date was entered in RunF9 (it wins over the file's) */
  entered?: boolean
  /** The file's own date and where it is, when the entered date differs from it */
  file?: { date: string; source: string } | null
}

/**
 * The contract finish milestone of an analysis (designated or picked automatically) and the date it
 * must meet: the required date entered in RunF9, else its own finish constraint date (FNLT / FO / MFO), else the
 * schedule's required finish (Must Finish By), which the last activity must meet (`project`). An entered date never
 * hides the file's: `file` carries it.
 */
export function contractTarget(analysis: TargetInput): ContractTarget | null {
  const t = fileTarget(analysis)
  const entered = analysis.enteredRequired?.slice(0, 10)
  if (!entered) return t
  const file = t?.date && t.date !== entered ? { date: t.date, source: t.dateSource ?? 'the file' } : null
  return { ...(t ?? { milestoneId: null, code: null, name: null, designated: false }), project: false, date: entered, dateSource: ENTERED_SOURCE, entered: true, file }
}

/** How a required date typed in RunF9 is named wherever a source is printed. */
export const ENTERED_SOURCE = 'entered in RunF9'

/** How the project's required date in a P6 file is named wherever a source is printed. */
export const MUST_FINISH = 'Must Finish By'

type TargetInput = Pick<ScheduleAnalysis, 'finishMilestone' | 'mustFinishBy'> & Partial<Pick<ScheduleAnalysis, 'forecastFinish' | 'lastActivity'>> & { enteredRequired?: string | null }

/** The milestone and the date the schedule file itself gives. */
function fileTarget(analysis: TargetInput): ContractTarget | null {
  const fm = analysis.finishMilestone
  if (!fm) return analysis.mustFinishBy ? { milestoneId: null, code: null, name: null, date: analysis.mustFinishBy, project: true, dateSource: MUST_FINISH, designated: false } : null
  const c = fm.constraint && FINISH_DATE_CONSTRAINTS.has(fm.constraint.type) && fm.constraint.date ? fm.constraint : null
  const own = fm.forecastFinish?.slice(0, 10), last = analysis.forecastFinish?.slice(0, 10)
  return {
    last: analysis.lastActivity ? { code: analysis.lastActivity.code, name: analysis.lastActivity.name } : null,
    project: !c && !!analysis.mustFinishBy && !!last && own !== last,
    milestoneId: fm.id, code: fm.code, name: fm.name, designated: !!fm.designated,
    date: c ? c.date.slice(0, 10) : analysis.mustFinishBy ?? null,
    dateSource: c ? `${fm.code} ${c.type} constraint` : analysis.mustFinishBy ? MUST_FINISH : null,
  }
}

/**
 * Milestones a risk analysis reports separately: the contract milestone with its date, and every other
 * open milestone with a finish-date constraint (FNLT / FO / MFO). At most 25. A Must Finish By is not the milestone's
 * when other work finishes after it: the chance of meeting it is the project finish's.
 */
export function trackedMilestones(activities: Pick<Activity, 'id' | 'activityId' | 'activityType' | 'actualFinish' | 'status' | 'constraintType' | 'constraintDate' | 'constraint2Type' | 'constraint2Date'>[], analysis: TargetInput): SraMilestone[] {
  const out: SraMilestone[] = []
  const t = contractTarget(analysis)
  if (t?.milestoneId) out.push({ id: t.milestoneId, required: t.project ? null : t.date, requiredSource: t.project ? null : t.dateSource, contract: true })
  for (const a of activities) {
    if (a.activityType !== 'milestone' || a.actualFinish || a.status === 'complete' || a.id === t?.milestoneId) continue
    const k = finishLimitOf(a)
    if (k) out.push({ id: a.id, required: k.date.slice(0, 10), requiredSource: `${a.activityId} ${k.type} constraint`, contract: false })
  }
  return out.slice(0, 25)
}
