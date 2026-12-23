// Corrections to the whole-day CPM found by the audit, on networks worked by hand. 5-day calendar, Monday 03/02/2026.
// (cpm-float.property.test.ts tests the same promises on random networks.)
import { describe, expect, it } from 'vitest'
import { runCpm } from './cpm'
import { defaultCalendar } from './calendar'
import type { CpmActivity, CpmInput, CpmLink, WorkCalendar } from './types'

const cal5 = defaultCalendar()
const cal7: WorkCalendar = { id: '7d', name: '7-Day', workDays: [0, 1, 2, 3, 4, 5, 6], hoursPerDay: 8, holidays: [] }
const act = (id: string, duration: number, x: Partial<CpmActivity> = {}): CpmActivity => ({ id, code: id, name: id, duration, type: duration ? 'task' : 'milestone', ...x })
const link = (from: string, to: string, type: CpmLink['type'] = 'FS', lag = 0): CpmLink => ({ from, to, type, lag })
const run = (activities: CpmActivity[], links: CpmLink[], x: Partial<CpmInput> = {}) => runCpm({ projectStart: '2026-03-02', activities, links, calendars: [cal5, cal7], defaultCalendarId: cal5.id, ...x })

describe('work in progress with an SS successor', () => {
  const r = run([
    act('A1', 10, { actualStart: '2026-03-02', remaining: 5 }), act('A2', 20), act('A3', 5), act('F', 0),
  ], [link('A1', 'A2', 'SS', 2), link('A1', 'A3'), link('A2', 'F'), link('A3', 'F')], { dataDate: '2026-03-16', linkFloat: true })
  it('is measured on its finish only: the start that drove the successor is history', () => {
    // A1 finishes 03/20, A3 could finish as late as A2 (04/10), so A1 can slip 10 work days. It showed -10.
    expect(r.times.A1).toMatchObject({ earlyFinish: '2026-03-20', lateFinish: '2026-04-03', totalFloat: 10, critical: false })
    expect(r.times.A1.freeFloat).toBe(0)
  })
  it('still lists the relationship with its float', () => {
    expect(r.linkFloat!.find(l => l.type === 'SS')).toMatchObject({ from: 'A1', to: 'A2', freeFloat: 8 })
  })
})

describe('an activity whose only successor is tied to its start', () => {
  it('still has to finish by the project finish', () => {
    const r = run([act('A1', 20), act('A2', 2)], [link('A1', 'A2', 'SS')])
    // A1 sets the finish (03/27). It showed 13 days of float and nothing in the schedule was critical.
    expect(r.projectFinish).toBe('2026-03-27')
    expect(r.times.A1).toMatchObject({ lateFinish: '2026-03-27', totalFloat: 0, critical: true })
    expect(r.criticalPath).toEqual(['A1'])
  })
  it('a required finish earlier than a later mandatory date is what its predecessors are measured to', () => {
    const r = run([act('A', 5), act('M', 0, { constraint: { type: 'MFO', date: '2026-05-01' } })], [link('A', 'M')], { mustFinishBy: '2026-04-01' })
    expect(r.times.A.lateFinish).toBe('2026-04-01')
    expect(r.times.A.totalFloat).toBe(18)
  })
})

describe('a finish-to-finish lead across a weekend', () => {
  it('ends the successor the work day before', () => {
    const r = run([act('A', 6), act('B', 2)], [link('A', 'B', 'FF', -1)])
    expect(r.times.A.earlyFinish).toBe('2026-03-09')
    expect(r.times.B).toMatchObject({ earlyStart: '2026-03-05', earlyFinish: '2026-03-06', totalFloat: 1 })
  })
  it('from a 7-day calendar finishing on Sunday creates no negative float', () => {
    const r = run([act('A', 7, { calendarId: '7d' }), act('B', 2)], [link('A', 'B', 'FF', -1)])
    expect(r.times.B.earlyFinish).toBe('2026-03-09')
    expect(r.times.A.totalFloat).toBeGreaterThanOrEqual(0)
  })
})

describe('a start milestone nothing follows', () => {
  it('is never shown later than the project finish', () => {
    const r = run([act('S', 0, { milestoneKind: 'start' }), act('A', 5)], [])
    expect(r.times.S).toMatchObject({ earlyStart: '2026-03-02', lateStart: '2026-03-06', totalFloat: 4 })
  })
})

describe('a start milestone on a Monday to Thursday week before work on a Monday to Friday one', () => {
  const cal4: WorkCalendar = { id: '4d', name: '4x10', workDays: [1, 2, 3, 4], hoursPerDay: 10, holidays: [] }
  const net = (timeUnit: 'day' | 'minute') => run([act('NTP', 0, { milestoneKind: 'start', calendarId: '4d' }), act('A', 5), act('B', 6)], [link('NTP', 'A')], { projectStart: '2026-10-15', calendars: [cal5, cal4], timeUnit })
  it.each(['day', 'minute'] as const)('has the float of the work it starts, not 0, when that could start on the Friday (%s)', unit => {
    // Thursday 10/15. A may start Friday 10/16, one day later: the notice can come any time on Thursday. It showed 0 days and critical.
    const r = net(unit)
    expect(r.times.A).toMatchObject({ lateStart: '2026-10-16', totalFloat: 1 })
    expect(r.times.NTP).toMatchObject({ earlyStart: '2026-10-15', lateStart: '2026-10-15', totalFloat: 1, critical: false })
  })
  it('its own predecessor must still finish before that Thursday', () => {
    const r = run([act('P', 3, { calendarId: '4d' }), act('NTP', 0, { milestoneKind: 'start', calendarId: '4d' }), act('A', 5), act('B', 9)], [link('P', 'NTP'), link('NTP', 'A')], { projectStart: '2026-10-12', calendars: [cal5, cal4] })
    // P finishes Wednesday 10/14. One day later the notice would come on Monday 10/19, after A's late start.
    expect(r.times.A).toMatchObject({ earlyStart: '2026-10-15', lateStart: '2026-10-16' })
    expect(r.times.P).toMatchObject({ earlyFinish: '2026-10-14', totalFloat: 0 })
  })
})

describe('tied parallel branches', () => {
  const r = run([act('A', 5), act('B1', 10), act('B2', 10), act('B3', 9), act('C', 5)], ['B1', 'B2', 'B3'].flatMap(b => [link('A', b), link(b, 'C')]))
  it('are all on the longest path set; the ordered path stays one chain', () => {
    expect(r.longestPath).toHaveLength(3)
    expect([...r.longestPathSet!].sort()).toEqual(['A', 'B1', 'B2', 'C'])
  })
  it('two activities that finish last together are both ends of it', () => {
    const t = run([act('A', 5), act('B', 5), act('C', 4)], [])
    expect([...t.longestPathSet!].sort()).toEqual(['A', 'B'])
  })
  it('one chain needs no set, and the set stops where a mandatory date, not logic, drives', () => {
    expect(run([act('A', 5), act('B', 5)], [link('A', 'B')]).longestPathSet).toBeUndefined()
    const pinned = run([act('A', 5), act('X', 0, { constraint: { type: 'MSO', date: '2026-04-06' } }), act('B', 5), act('B2', 5)], [link('A', 'X'), link('X', 'B'), link('X', 'B2')])
    expect([...pinned.longestPathSet!].sort()).toEqual(['B', 'B2', 'X'])
  })
})

describe('options shared by both time units', () => {
  it('lags on a 24 hour calendar are calendar days', () => {
    const r = run([act('A', 5), act('B', 1)], [link('A', 'B', 'FS', 7)], { lagCalendar: '24h' })
    expect(r.times.B.earlyStart).toBe('2026-03-16')
    expect(r.times.A.totalFloat).toBe(0)
  })
  it('a secondary constraint, a resume date and dates from other projects', () => {
    const r = run([
      act('A', 5, { constraint: { type: 'SNET', date: '2026-03-09' }, constraint2: { type: 'FNLT', date: '2026-03-11' } }),
      act('B', 5, { actualStart: '2026-03-02', remaining: 3, resumeDate: '2026-03-23' }),
      act('C', 2, { externalEarlyStart: '2026-03-18', externalLateFinish: '2026-03-20' }),
    ], [])
    expect(r.times.A).toMatchObject({ earlyFinish: '2026-03-13', totalFloat: -2 })
    expect(r.times.B.earlyFinish).toBe('2026-03-25')
    expect(r.times.C).toMatchObject({ earlyStart: '2026-03-18', earlyFinish: '2026-03-19', totalFloat: 1 })
  })
  it('a secondary constraint is never mandatory, and there is none beside a mandatory primary', () => {
    const r = run([act('A', 5, { constraint: { type: 'MSO', date: '2026-03-09' }, constraint2: { type: 'FNLT', date: '2026-03-10' } }), act('B', 5, { constraint2: { type: 'MFO', date: '2026-03-03' } })], [])
    expect(r.times.A.totalFloat).toBe(0)
    expect(r.times.B.earlyFinish).toBe('2026-03-06')
  })
  it('a critical threshold in hours', () => {
    const a = [act('A', 5), act('B', 4), act('C', 3), act('F', 1)], l = ['A', 'B', 'C'].map(x => link(x, 'F'))
    const r = run(a, l, { criticalRule: { kind: 'float', maxHours: 8 } })
    expect(a.filter(x => r.times[x.id].critical).map(x => x.id)).toEqual(['A', 'B', 'F'])
  })
})
