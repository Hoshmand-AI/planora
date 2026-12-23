// A plan and the schedule published from it give one finish: the Projects row, the plan page and the Overview.
import { describe, expect, it } from 'vitest'
import type { Plan, Schedule } from '@/lib/db'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { finishPosition } from '@/lib/analysis/finish-position'
import { completeSchedule } from './complete-schedule'
import { generateSchedule } from './generator'
import { buildPortfolio, planRow } from './portfolio'
import { planFinish, publishedAnalysis, publishedNetwork, publishedTarget } from './published'
import type { Answer, AnswerValue, GeneratedSchedule } from './types'

const TODAY = '2026-10-01'
const k = (value: AnswerValue): Answer => ({ status: 'known', value, answeredAt: '2026-01-01T00:00:00Z' })
const answers = (required?: string): Record<string, Answer> => ({
  'project.type': k('data_center'), 'project.state': k('VA'), 'project.scope': k('new_construction'), 'project.gross_sqft': k(200000),
  'project.stories': k(2), 'project.target_start': k('2026-11-02'), 'design.drawings': k(true), 'design.percent': k(60), 'project.federal': k(false),
  ...(required ? { 'project.required_finish': k(required) } : {}),
})
const gen = (required?: string) => generateSchedule({ answers: answers(required), today: TODAY })
const plan = (g: GeneratedSchedule, over: Partial<Plan> = {}): Plan => ({
  id: 'p1', orgId: 'o', userId: 'u', name: 'Data hall', answers: answers(g.mustFinishBy), extraQuestions: [], generated: g, reviews: [], audit: [], decisions: {},
  scheduleId: 'pub', createdAt: TODAY, updatedAt: `${TODAY}T00:00:00Z`, version: 1, ...over,
})
/** What the Overview shows: the stored schedule recalculated on read, as loadScheduleData does. */
const overview = (g: GeneratedSchedule, set: { finishMilestoneId?: string; requiredFinish?: string } = {}) => {
  const net = publishedNetwork(g, 'pub')
  const stored = publishedAnalysis(g, net, TODAY)
  const done = completeSchedule({ activities: net.activities, relationships: net.relationships, calendars: g.calendars, defaultCalendarId: g.defaultCalendarId, projectStart: g.projectStart, projectFinish: null, dataDate: g.projectStart, mustFinishBy: stored.mustFinishBy })
  const analysis = analyzeSchedule({
    activities: done.activities, links: net.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: stored.mustFinishBy,
    finishMilestoneId: set.finishMilestoneId ?? null, enteredRequired: set.requiredFinish ?? null, today: TODAY, dataDate: g.projectStart,
  })
  return { stored, analysis, pos: finishPosition(analysis), schedule: { id: 'pub', sourceType: 'generated', name: 'Data hall', version: 'Plan v1', analysis, finishMilestoneId: set.finishMilestoneId ?? null, requiredFinish: set.requiredFinish ?? null, warnings: [], uploadedAt: TODAY } as unknown as Schedule }
}
const shift = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10)
const free = gen()
const { pos: base } = overview(free)

describe('a plan and its published schedule', () => {
  it('the generated plan has closeout after Substantial Completion', () => {
    expect(base).toMatchObject({ separate: true, measured: { name: expect.stringMatching(/substantial completion/i) } })
    expect(base.projectFinish! > base.forecast!).toBe(true)
    expect(free.cpm!.projectFinish).toBe(base.projectFinish)
  })
  it.each([
    ['no required date', undefined], ['the milestone late', shift(base.forecast!, -20)], ['the milestone on time and the last activity late', shift(base.forecast!, 5)], ['both on time', shift(base.projectFinish!, 30)],
  ])('Projects, the plan page and the Overview agree: %s', (_, required) => {
    const g = gen(required)
    const { pos, stored, analysis, schedule } = overview(g)
    const row = buildPortfolio([plan(g)], [schedule], TODAY).rows[0]
    expect(row).toMatchObject({ kind: 'plan', finish: pos.forecast, required: required ?? null, gapDays: pos.daysLate, finishOf: `${pos.measured!.name} (${pos.measured!.code})`, projectFinish: pos.projectFinish })
    const { measured, ...rest } = planFinish(g, schedule)!
    expect({ ...rest, code: measured!.code }).toEqual({ ...pos, measured: undefined, code: pos.measured!.code })
    // Stored at publish as it is read back, and as late on one screen as on the other.
    expect(finishPosition(stored)).toEqual(pos)
    expect(row.status === 'at_risk').toBe(analysis.status === 'at_risk')
  })
  it('the late alert names the milestone, or the last activity when only that is late', () => {
    const late = planRow(plan(gen(shift(base.forecast!, -20))), TODAY)
    expect(late.gapDays).toBe(20)
    expect(late.alerts.find(a => a.code === 'late')!.text).toMatch(/^Substantial completion \(A\d+\) is forecast .*, 20 days after the required/i)
    const closeout = planRow(plan(gen(shift(base.forecast!, 5))), TODAY)
    expect(closeout.alerts.map(a => a.code)).toContain('last_late')
    expect(closeout.alerts.map(a => a.code)).not.toContain('late')
    expect(closeout.alerts.find(a => a.code === 'last_late')!.text).toMatch(/^The last activity, .* finishes /)
  })
  it('a milestone and a required date set on the Overview hold for the plan until its own answer changes', () => {
    const entered = shift(base.forecast!, -7)
    const { schedule, pos } = overview(free, { requiredFinish: entered })
    expect(planRow(plan(free), TODAY, {}, schedule)).toMatchObject({ required: entered, gapDays: 7, status: 'at_risk' })
    expect(pos.daysLate).toBe(7)
    expect(publishedTarget(free, schedule)).toEqual({ finishMilestoneId: null, requiredFinish: entered })
    // The plan now answers a required date: that is the newer decision.
    const answered = gen(shift(base.projectFinish!, 30))
    expect(publishedTarget(answered, schedule).requiredFinish).toBeNull()
    expect(planFinish(answered, schedule)!.required).toMatchObject({ date: shift(base.projectFinish!, 30), entered: false })
    // Entered after that answer: it stands again.
    expect(publishedTarget(answered, overview(answered, { requiredFinish: entered }).schedule).requiredFinish).toBe(entered)
  })
  it('no schedule yet, no finish', () => { expect(planFinish(null)).toBeNull() })
})
