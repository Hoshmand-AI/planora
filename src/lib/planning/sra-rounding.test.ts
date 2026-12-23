// What the risk analysis does with sampled durations, on chains worked out on paper.
import { describe, expect, it } from 'vitest'
import { defaultCalendar, workDaysBetween } from './calendar'
import { runCpm } from './cpm'
import { generatedCpmInput } from './cpm-input'
import { runSra } from './sra'
import type { GeneratedSchedule, PlanActivity, PlanLink, ScheduleOptions } from './types'

const cal = defaultCalendar()
const why = { summary: '', sources: [], confidence: 'medium' as const }
const task = (id: string, duration: number, x: Partial<PlanActivity> = {}): PlanActivity => ({ id, code: id, name: `Install ${id}`, duration, type: 'task', calendarId: cal.id, category: 'other', phase: 'structure', rationale: why, ...x })
const link = (from: string, to: string): PlanLink => ({ id: `${from}-${to}`, from, to, type: 'FS', lag: 0, rationale: why })
function plan(activities: PlanActivity[], links: PlanLink[], options?: ScheduleOptions): GeneratedSchedule {
  const g: GeneratedSchedule = { generatedAt: '2026-01-01T00:00:00Z', projectStart: '2027-01-04', calendars: [cal], defaultCalendarId: cal.id, activities, links, assumptions: [], options }
  return { ...g, cpm: runCpm(generatedCpmInput(g)) }
}
const chain = (n: number, d: number, options?: ScheduleOptions) =>
  plan(Array.from({ length: n }, (_, i) => task(`T${i}`, d)), Array.from({ length: n - 1 }, (_, i) => link(`T${i}`, `T${i + 1}`)), options)
const sra = (g: GeneratedSchedule, x: Parameters<typeof runSra>[3] = {}) => runSra(g, {}, null, { iterations: 400, ...x })
const wd = (a: string, b: string) => workDaysBetween(a, b, cal)

describe('short tasks keep their risk', () => {
  const minute: ScheduleOptions = { timeUnit: 'minute' }
  const long = sra(chain(10, 20)), two = sra(chain(100, 2)), one = sra(chain(200, 1))
  it('200 work days of 1 or 2 day tasks average the same as 10 tasks of 20 days', () => {
    // They all landed on the deterministic finish: a 2-day task sampled at 1.8 to 2.5 always rounded to 2.
    expect(two.percentiles.mean > two.deterministic && one.percentiles.mean > one.deterministic).toBe(true)
    expect(Math.abs(wd(long.percentiles.mean, two.percentiles.mean))).toBeLessThanOrEqual(2)
    expect(Math.abs(wd(long.percentiles.mean, one.percentiles.mean))).toBeLessThanOrEqual(2)
  })
  it('have a spread', () => {
    for (const r of [two, one]) expect(wd(r.percentiles.p10, r.percentiles.p90)).toBeGreaterThan(5)
  })
  it('whole-day rounding is right on average: the same mean as simulating to the minute', () => {
    expect(Math.abs(wd(sra(chain(100, 2, minute)).percentiles.mean, two.percentiles.mean))).toBeLessThanOrEqual(2)
    expect(sra(chain(20, 2, minute)).assumptions.join(' ')).toMatch(/to the minute/)
    expect(two.assumptions.join(' ')).toMatch(/2 days in 70% of iterations/)
  })
  it('the same seed gives the same result', () => {
    expect(sra(chain(100, 2)).percentiles).toEqual(two.percentiles)
  })
  it('a task that samples at 0 days takes no time, also when the file gave it a remaining duration', () => {
    const g = plan([task('A', 5), task('B', 1, { remaining: 1 }), task('C', 5)], [link('A', 'B'), link('B', 'C')])
    const r = sra(g, { inputs: { ranges: ['A', 'B', 'C'].map(id => ({ activityId: id, ...(id === 'B' ? { optimistic: 0, mostLikely: 0, pessimistic: 0.001 } : { optimistic: 5, mostLikely: 5, pessimistic: 5 }) })) } })
    expect(r.percentiles.p50).toBe('2027-01-15')
  })
})

describe('criticality counts every tied path', () => {
  it('identical parallel branches are each critical whenever they tie', () => {
    const g = plan([task('A', 5), task('B1', 10), task('B2', 10), task('C', 5)], [link('A', 'B1'), link('A', 'B2'), link('B1', 'C'), link('B2', 'C')])
    const fixed = sra(g, { inputs: { ranges: g.activities.map(a => ({ activityId: a.id, optimistic: a.duration, mostLikely: a.duration, pessimistic: a.duration })) } })
    // Only one of the two was credited in each iteration, so their indexes added up to 1.
    expect(Object.fromEntries(fixed.criticality.map(c => [c.code, c.index]))).toEqual({ A: 1, B1: 1, B2: 1, C: 1 })
    const spread = sra(g)
    const index = (c: string) => spread.criticality.find(x => x.code === c)!.index
    expect(index('B1') + index('B2')).toBeGreaterThan(1)
    expect(Math.abs(index('B1') - index('B2'))).toBeLessThan(0.15)
  })
})

it('a risk event adds its days of the calendar to the minute', () => {
  const g = plan([task('A', 1, { durationMinutes: 480 }), task('M', 0, { type: 'milestone', milestoneKind: 'finish' })], [link('A', 'M')], { timeUnit: 'minute' })
  const ranges = [{ activityId: 'A', optimistic: 1, mostLikely: 1, pessimistic: 1 }]
  for (const id of ['A', 'M']) {
    const r = sra(g, { iterations: 20, inputs: { ranges, events: [{ id: 'e', name: 'Failed test', probability: 1, impactDays: 2.5, activityId: id }] } })
    expect(r.percentiles.p50, id).toBe('2027-01-07') // 3.5 days from Monday 01/04
  }
})

describe('second constraints', () => {
  const fixed = (g: GeneratedSchedule) => g.activities.filter(a => a.type === 'task').map(a => ({ activityId: a.id, optimistic: a.duration, mostLikely: a.duration, pessimistic: a.duration }))
  it('one beside a mandatory constraint stays ignored when that is relaxed', () => {
    const g = plan([task('A', 5, { constraint: { type: 'MSO', date: '2027-01-11' }, constraint2: { type: 'FNET', date: '2027-02-26' } })], [])
    const r = sra(g, { inputs: { ranges: fixed(g) } })
    expect(r.deterministic).toBe('2027-01-15')
    expect([r.percentiles.p10, r.percentiles.p90]).toEqual(['2027-01-15', '2027-01-15'])
  })
  it('one that holds a tracked milestone is lifted too, and named', () => {
    const ms = (x: Partial<PlanActivity>) => {
      const g = plan([task('A', 5), task('M', 0, { type: 'milestone', milestoneKind: 'finish', ...x })], [link('A', 'M')])
      return sra(g, { inputs: { ranges: fixed(g), milestones: [{ id: 'M', required: '2027-03-31' }] } })
    }
    const late = { type: 'FNET' as const, date: '2027-02-26' }
    const second = ms({ constraint: { type: 'FNLT', date: '2027-03-31' }, constraint2: late })
    expect(second.milestones![0]).toMatchObject({ p50: '2027-01-08', p80: '2027-01-08' })
    expect(second.warnings[0]).toMatch(/^M \(FNET 02\/26\/2027\): the milestone's own date constraint is lifted/)
    expect(ms({ constraint: { type: 'SNET', date: '2027-02-01' }, constraint2: late }).warnings[0]).toMatch(/^M \(SNET 02\/01\/2027 and FNET 02\/26\/2027\)/)
    // Beside a mandatory date the second one never counted: lifted without being named.
    const pinned = ms({ constraint: { type: 'MFO', date: '2027-02-01' }, constraint2: late })
    expect([pinned.milestones![0].p50, pinned.warnings[0]]).toEqual(['2027-01-08', expect.stringMatching(/^M \(MFO 02\/01\/2027\):/)])
  })
  it('a relaxed mandatory constraint keeps its time of day', () => {
    const g = plan([task('A', 1, { constraint: { type: 'MSO', date: '2027-01-11', at: '2027-01-11T13:00' } })], [], { timeUnit: 'minute' })
    expect(sra(g, { inputs: { ranges: fixed(g) } }).percentiles.p50).toBe('2027-01-12')
  })
})
