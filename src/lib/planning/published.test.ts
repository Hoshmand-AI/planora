// A plan and the schedule published from it give one finish: the Projects row, the plan page and the Overview.
import { describe, expect, it, vi } from 'vitest'
import type { Plan, Schedule } from '@/lib/db'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { finishPosition } from '@/lib/analysis/finish-position'
import { completeSchedule } from './complete-schedule'
import { generateSchedule } from './generator'
import { buildPortfolio, planRow } from './portfolio'
import { planFinish, publishedAnalysis, publishedNetwork, publishedTarget } from './published'
import type { Answer, AnswerValue, GeneratedSchedule } from './types'

// The stored schedule and its plan, for loadScheduleData (the Overview) with a mocked database.
const db = vi.hoisted(() => ({ schedule: null as unknown as Schedule, plan: null as unknown as Plan, g: null as unknown as GeneratedSchedule }))
vi.mock('@/lib/db', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  getScheduleById: async () => db.schedule,
  getPlan: async () => db.plan,
  getActivities: async () => publishedNetwork(db.g, 'pub').activities,
  getRelationships: async () => publishedNetwork(db.g, 'pub').relationships,
  getScheduleSeries: async () => [],
  getScheduleWbsTree: async () => ({ project: null, nodes: [] }),
  updateScheduleAnalysis: async (_id: string, _org: string, a: { analysis: Schedule['analysis'] }) => { db.schedule = { ...db.schedule, analysis: JSON.parse(JSON.stringify(a.analysis)) } },
}))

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
  const analysis = { planRequired: stored.planRequired, ...analyzeSchedule({
    activities: done.activities, links: net.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: stored.mustFinishBy,
    finishMilestoneId: set.finishMilestoneId ?? null, enteredRequired: set.requiredFinish ?? null, today: TODAY, dataDate: g.projectStart,
  }) }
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
    expect(row).toMatchObject({ kind: 'plan', finish: pos.lead!.date, required: required ?? null, gapDays: pos.daysLate, finishOf: `${pos.lead!.activity!.name} (${pos.lead!.activity!.code})`, otherFinish: pos.beside!.date })
    // The date answered in the interview is the project's: the last activity must meet it.
    expect(pos.lead!.last).toBe(!!required)
    const { measured, ...rest } = planFinish(g, schedule)!
    expect({ ...rest, code: measured!.code }).toEqual({ ...pos, measured: undefined, code: pos.measured!.code })
    // Stored at publish as it is read back, and as late on one screen as on the other.
    expect(finishPosition(stored)).toEqual(pos)
    expect(row.status === 'at_risk').toBe(analysis.status === 'at_risk')
  })
  it('the late alert names the last activity, which the required date of the plan applies to, or the milestone a date was typed for', () => {
    // These expected the closeout after the milestone to be left out of the count (20 days, and a separate alert).
    const late = planRow(plan(gen(shift(base.projectFinish!, -20))), TODAY)
    expect(late.gapDays).toBe(20)
    expect(late.alerts.find(a => a.code === 'late')!.text).toMatch(/^The last activity \(.*\) is forecast .*, 20 days after the required/)
    const typed = planRow(plan(free), TODAY, {}, overview(free, { requiredFinish: shift(base.forecast!, -20) }).schedule)
    expect(typed.alerts.find(a => a.code === 'late')!.text).toMatch(/^Substantial completion \(A\d+\) is forecast .*, 20 days after the required/i)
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

describe('a plan published before RunF9 kept the required date it answered', () => {
  const answered = shift(base.projectFinish!, 30), entered = shift(base.forecast!, -40), g = gen(answered)
  const publishOld = (analysis: Schedule['analysis'], requiredFinish: string | null = null) => {
    db.g = g; db.plan = plan(g)
    db.schedule = { ...overview(g).schedule, orgId: 'o', planId: 'p1', dataDate: g.projectStart, projectStart: g.projectStart, projectFinish: g.cpm!.projectFinish, calendars: g.calendars, defaultCalendarId: g.defaultCalendarId, analysis, requiredFinish, activityCount: g.activities.length, relationshipCount: g.links.length } as Schedule
  }
  const open = async () => { const { loadScheduleData } = await import('./service'); return finishPosition((await loadScheduleData('pub', 'o'))!.analysis) }
  // As stored at publish (none), and as saved again when an earlier version opened it.
  const old = (): [string, Schedule['analysis']][] => { const { planRequired: _, ...rest } = overview(g).stored; return [['no analysis', null], ['an analysis without the date', { ...rest, mustFinishBy: null }]] }
  it.each(old())('%s: the Overview shows the plan\'s date, as the plan page does', async (_, analysis) => {
    publishOld(analysis)
    const pos = await open()
    expect(pos.required).toMatchObject({ date: answered, entered: false })
    expect(pos.daysLate).toBe(planFinish(g, db.schedule)!.daysLate)
    expect(db.schedule.analysis!.planRequired).toBe(answered)
  })
  it.each(old())('%s: a date entered on the Overview holds everywhere, and when published again', async (_, analysis) => {
    publishOld(analysis, entered)
    // Before the Overview was opened since the update, and after.
    for (let i = 0; i < 2; i++) {
      expect(publishedTarget(g, db.schedule).requiredFinish).toBe(entered)
      expect(planFinish(g, db.schedule)).toMatchObject({ required: { date: entered }, daysLate: 40 })
      expect(planRow(plan(g), TODAY, {}, db.schedule)).toMatchObject({ required: entered, gapDays: 40 })
      expect(await open()).toMatchObject({ required: { date: entered }, daysLate: 40 })
    }
    // Once opened, a new answer in the plan is known to be new.
    expect(publishedTarget(gen(shift(answered, 10)), db.schedule).requiredFinish).toBeNull()
  })
  it('an older version of the plan does not take the date the plan has now', async () => {
    publishOld(null); db.plan = plan(g, { scheduleId: 'newer' })
    expect((await open()).required).toBeNull()
    expect(db.schedule.analysis).not.toHaveProperty('planRequired')
  })
})
