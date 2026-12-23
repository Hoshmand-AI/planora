import { NextResponse } from 'next/server'
import { api } from '@/lib/server/api'
import { loadScheduleData } from '@/lib/planning/service'
import { finishPosition } from '@/lib/analysis/finish-position'
import { pickFinishMilestone } from '@/lib/analysis/schedule-analysis'

/**
 * What the finish is measured on, for the Overview's milestone and required-date form: the position now, what RunF9
 * would pick by itself, and the activities that can be chosen (milestones first). Saved with PATCH /api/schedules
 * { finishMilestoneId, requiredFinish }.
 */
export const GET = api<{ id: string }>({ permission: 'read' }, async (_req, { params, auth }) => {
  const data = await loadScheduleData(params.id, auth.orgId)
  if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const logic = data.analysis.logicDates ?? {}
  const finishOf = (a: (typeof data.activities)[number]) => a.actualFinish || logic[a.id]?.finish || a.earlyFinish
  const auto = pickFinishMilestone(data.activities, data.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), finishOf, null)
  const options = data.activities.filter(a => a.activityType === 'milestone' || a.activityType === 'task')
    .sort((a, b) => Number(b.activityType === 'milestone') - Number(a.activityType === 'milestone') || (finishOf(b) ?? '').localeCompare(finishOf(a) ?? ''))
    .map(a => ({ code: a.activityId, name: a.name, milestone: a.activityType === 'milestone', finish: finishOf(a)?.slice(0, 10) ?? null }))
  return NextResponse.json({
    position: finishPosition(data.analysis), automatic: auto ? { code: auto.activityId, name: auto.name } : null,
    chosen: data.schedule.finishMilestoneId ?? null, requiredFinish: data.schedule.requiredFinish ?? null, options,
  })
})
