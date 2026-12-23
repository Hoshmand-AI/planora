// The minute-precise CPM on cases worked by hand, most of them the audit's own examples compared with P6.
import { describe, expect, it } from 'vitest'
import { runCpm } from './cpm'
import type { CpmActivity, CpmInput, CpmLink, WorkCalendar } from './types'

const p = (from: string, to: string) => ({ from, to })
const DAY = [p('08:00', '12:00'), p('13:00', '17:00')]
const five: WorkCalendar = { id: '5x8', name: '5x8', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [], workTimes: DAY }
const four10: WorkCalendar = { id: '4x10', name: '4x10 shown as 8', workDays: [1, 2, 3, 4], hoursPerDay: 8, holidays: [], workTimes: [p('07:00', '12:00'), p('12:30', '17:30')] }
const allDay: WorkCalendar = { id: '24x7', name: '24x7 shown as 8', workDays: [0, 1, 2, 3, 4, 5, 6], hoursPerDay: 8, holidays: [], workTimes: [p('00:00', '24:00')] }
const act = (id: string, hours: number, x: Partial<CpmActivity> = {}): CpmActivity => ({ id, code: id, name: id, type: 'task', duration: hours / 8, durationMinutes: hours * 60, ...x })
const ms = (id: string, kind: 'start' | 'finish', x: Partial<CpmActivity> = {}): CpmActivity => ({ id, code: id, name: id, type: 'milestone', duration: 0, milestoneKind: kind, ...x })
const link = (from: string, to: string, type: CpmLink['type'] = 'FS', hours = 0): CpmLink => ({ from, to, type, lag: hours / 8, lagMinutes: hours * 60 })
const run = (activities: CpmActivity[], links: CpmLink[], x: Partial<CpmInput> = {}) =>
  runCpm({ timeUnit: 'minute', projectStart: '2026-03-02', activities, links, calendars: [five, four10, allDay], defaultCalendarId: '5x8', ...x })
const chain = (n: number, hours: number) => ({ a: Array.from({ length: n }, (_, i) => act(`T${i}`, hours)), l: Array.from({ length: n - 1 }, (_, i) => link(`T${i}`, `T${i + 1}`)) })

describe('work takes its real time', () => {
  it('a chain of 3 hour or 4 hour tasks', () => {
    const three = chain(8, 3), half = chain(8, 4)
    expect(run(three.a, three.l).projectFinish).toBe('2026-03-04') // 24 hours
    expect(run(half.a, half.l).projectFinish).toBe('2026-03-05') // 32 hours, not 8 days
    const twenty = chain(4, 20)
    expect(run(twenty.a, twenty.l, { projectStart: '2026-01-05' }).projectFinish).toBe('2026-01-16')
  })
  it('a 4x10 calendar labelled 8 hours per day works 10 hour shifts', () => {
    const r = run([act('A', 80, { calendarId: '4x10' }), act('B', 40, { calendarId: '4x10' })], [link('A', 'B')])
    expect(r.times.A).toMatchObject({ earlyFinish: '2026-03-12', earlyFinishAt: '2026-03-12T17:30' })
    expect(r.times.B).toMatchObject({ earlyStart: '2026-03-16', earlyFinish: '2026-03-19' })
  })
  it('a 24x7 calendar labelled 8 hours per day runs around the clock', () => {
    const r = run([act('A', 264, { calendarId: '24x7' })], [], { projectStart: '2026-01-05T08:00' })
    expect(r.times.A.earlyFinishAt).toBe('2026-01-16T08:00')
  })
  it('days without minutes are days of the calendar’s hours per day', () => {
    const r = run([{ ...act('A', 0), duration: 2.5, durationMinutes: undefined }], [])
    expect(r.times.A.earlyFinishAt).toBe('2026-03-04T12:00')
  })
  it('only zero is a milestone: one minute of work is a task', () => {
    const r = run([act('A', 8), { ...act('B', 0), durationMinutes: 1 }, act('C', 0)], [link('A', 'B'), link('A', 'C')])
    expect(r.times.B.earlyFinishAt).toBe('2026-03-03T08:01')
    expect(r.times.C).toMatchObject({ earlyStartAt: '2026-03-02T17:00', earlyFinish: '2026-03-02' })
  })
})

describe('the data date and actual dates carry their time', () => {
  const busy = (at: string) => run(
    [act('A', 80, { actualStart: '2026-03-06', actualStartAt: '2026-03-06T08:00', remainingMinutes: 40 * 60 }), act('B', 40)], [link('A', 'B')],
    { projectStart: '2026-03-02', dataDate: at })
  it('a data date at 17:00 starts the remaining work the next work day', () => {
    const evening = busy('2026-03-13T17:00'), morning = busy('2026-03-16T08:00')
    expect([evening.times.A.earlyFinish, evening.times.B.earlyFinish]).toEqual(['2026-03-20', '2026-03-27'])
    expect(evening.times).toEqual(morning.times)
    expect(evening.times.A.remainingStart).toBe('2026-03-16T08:00')
    expect(evening.times.A.earlyStart).toBe('2026-03-06')
  })
  it('the same evening is the middle of the shift on a 24 hour calendar', () => {
    const r = run([act('A', 5, { calendarId: '24x7' })], [], { dataDate: '2026-03-13T17:00' })
    expect(r.times.A).toMatchObject({ earlyStartAt: '2026-03-13T17:00', earlyFinishAt: '2026-03-13T22:00' })
  })
  it('a date without a time is the start of the day for starts and the end of the work day for finishes', () => {
    const r = run([act('A', 8, { actualStart: '2026-03-02', actualFinish: '2026-03-03' }), act('B', 8), act('C', 8)], [link('A', 'B'), link('A', 'C', 'FF')], { dataDate: '2026-03-03' })
    expect(r.times.B.earlyStartAt).toBe('2026-03-04T08:00')
    expect(r.times.C.earlyFinishAt).toBe('2026-03-03T17:00')
  })
  it('work with nothing remaining waits for no working time', () => {
    const r = run([act('A', 8, { actualStart: '2026-03-02', remainingMinutes: 0 }), act('B', 8)], [link('A', 'B')], { dataDate: '2026-03-05T08:00' })
    expect(r.times.B.earlyStartAt).toBe('2026-03-05T08:00')
  })
})

describe('lags', () => {
  it('168 hours of cure on the 24 hour calendar is one week, on the predecessor’s calendar more than four', () => {
    const a = [act('Pour', 8), act('Strip', 8)], l = [link('Pour', 'Strip', 'FS', 168)]
    expect(run(a, l, { projectStart: '2026-01-05', lagCalendar: '24h' }).times.Strip.earlyStartAt).toBe('2026-01-13T08:00')
    expect(run(a, l, { projectStart: '2026-01-05' }).times.Strip.earlyStart).toBe('2026-02-04')
  })
  it('one relationship can have its own lag calendar', () => {
    const r = run([act('A', 8), act('B', 8), act('C', 8)], [{ ...link('A', 'B', 'FS', 48), lagCalendar: '24h' }, link('A', 'C', 'FS', 48)])
    expect(r.times.B.earlyStart).toBe('2026-03-05')
    expect(r.times.C.earlyStart).toBe('2026-03-11')
  })
  it('successor and project calendars', () => {
    const a = [act('A', 10, { calendarId: '4x10' }), act('B', 24, { calendarId: '24x7' })], l = [link('A', 'B', 'FS', 10)]
    expect(run(a, l).times.B.earlyStartAt).toBe('2026-03-03T17:30')
    expect(run(a, l, { lagCalendar: 'successor' }).times.B.earlyStartAt).toBe('2026-03-03T03:30')
    expect(run(a, l, { lagCalendar: 'project' }).times.B.earlyStartAt).toBe('2026-03-04T10:00') // 8 hours on Tuesday, 2 on Wednesday
  })
  it('SS + 4 hours starts after lunch, not the next day', () => {
    const r = run([act('A', 16), act('B', 8)], [link('A', 'B', 'SS', 4)])
    expect(r.times.B).toMatchObject({ earlyStartAt: '2026-03-02T13:00', earlyFinishAt: '2026-03-03T12:00' })
    expect(r.times.B.totalFloat).toBe(0.5)
  })
})

describe('float, critical and the longest path', () => {
  it('float is exact minutes, shown in the calendar’s days; a sliver of float is not critical and not 0', () => {
    const r = run([act('A', 16), { ...act('B', 0), durationMinutes: 959 }, act('F', 8)], [link('A', 'F'), link('B', 'F')])
    expect(r.times.B).toMatchObject({ totalFloatMinutes: 1, totalFloat: 0.01, critical: false })
    expect(r.times.A).toMatchObject({ totalFloatMinutes: 0, totalFloat: 0, critical: true })
  })
  it('float on a calendar with longer shifts than its label', () => {
    const r = run([act('A', 40, { calendarId: '4x10' }), act('B', 20, { calendarId: '4x10' }), ms('F', 'finish', { calendarId: '4x10' })], [link('A', 'F'), link('B', 'F')])
    expect(r.times.B).toMatchObject({ totalFloatMinutes: 1200, totalFloat: 2.5 })
  })
  it('the critical definition can be a float threshold or the longest path', () => {
    const a = [act('A', 40), act('B', 32), act('C', 8), act('F', 8)], l = [link('A', 'F'), link('B', 'F'), link('C', 'F')]
    const critical = (x: Partial<CpmInput>) => { const r = run(a, l, x); return a.filter(t => r.times[t.id].critical).map(t => t.id) }
    expect(critical({})).toEqual(['A', 'F'])
    expect(critical({ criticalRule: { kind: 'float', maxHours: 8 } })).toEqual(['A', 'B', 'F'])
    expect(critical({ mustFinishBy: '2026-04-30' })).toEqual([])
    expect(critical({ mustFinishBy: '2026-04-30', criticalRule: { kind: 'longest_path' } })).toEqual(['A', 'F'])
    expect(run(a, l, { mustFinishBy: '2026-04-30', criticalRule: { kind: 'longest_path' } }).criticalPath).toEqual(['A', 'F'])
  })
})

describe('late dates of a finish milestone past its required finish', () => {
  it('sit at the end of the work day, not the next morning, as they do with float to spare', () => {
    const r = run([act('A', 40), ms('F', 'finish'), act('B', 8)], [link('A', 'F'), link('F', 'B')], { mustFinishBy: '2026-03-05' })
    expect(r.times.F).toMatchObject({ earlyFinishAt: '2026-03-06T17:00', lateStartAt: '2026-03-04T17:00', lateFinishAt: '2026-03-04T17:00', lateFinish: '2026-03-04', totalFloat: -2 })
    expect(r.times.A).toMatchObject({ lateFinishAt: '2026-03-04T17:00', totalFloat: -2 })
  })
  it('stay on the early date with no float, also after work that finishes on a day the milestone does not work', () => {
    const seven: WorkCalendar = { ...five, id: '7x8', name: '7x8', workDays: [0, 1, 2, 3, 4, 5, 6] }
    // Six days from Monday finish on Saturday; the 5-day milestone and the work after it are on the next Monday.
    for (const timeUnit of ['minute', undefined] as const) for (const successor of [true, false]) {
      const acts = [act('Cure', 48, { calendarId: '7x8' }), ms('Done', 'finish'), ...(successor ? [act('Frame', 40)] : [])]
      const r = run(acts, [link('Cure', 'Done'), ...(successor ? [link('Done', 'Frame')] : [])], { timeUnit, calendars: [five, seven] })
      const m = r.times.Done, at = `${timeUnit ?? 'day'}, ${successor ? 'with' : 'without'} a successor`
      expect(m.totalFloat, at).toBe(0)
      expect([m.earlyFinish, m.lateFinish, m.lateStart], at).toEqual(['2026-03-09', '2026-03-09', '2026-03-09'])
      expect(m.lateFinishAt, at).toBe(m.earlyFinishAt)
    }
    // A finish no earlier than a Sunday puts it there too.
    const held = run([act('A', 8), ms('F', 'finish', { constraint: { type: 'FNET', date: '2026-03-08' } })], [link('A', 'F')]).times.F
    expect(held).toMatchObject({ totalFloat: 0, lateFinishAt: held.earlyFinishAt })
  })
})

describe('constraints, suspended work and other projects', () => {
  it('a primary start on or after with a secondary finish on or before', () => {
    const r = run([act('A', 40, { constraint: { type: 'SNET', date: '2026-03-09' }, constraint2: { type: 'FNLT', date: '2026-03-11' } }), act('B', 80)], [link('A', 'B')])
    expect(r.times.A).toMatchObject({ earlyStart: '2026-03-09', earlyFinish: '2026-03-13', lateFinish: '2026-03-11', totalFloat: -2, critical: true })
  })
  it('constraint times count: finish by noon', () => {
    const r = run([act('A', 8, { constraint: { type: 'FNLT', date: '2026-03-02', at: '2026-03-02T12:00' } })], [])
    expect(r.times.A.totalFloat).toBe(-0.5)
    // A time left over from a date that has since been changed is not used.
    expect(run([act('A', 8, { constraint: { type: 'FNLT', date: '2026-03-03', at: '2026-03-02T12:00' } })], []).times.A.totalFloat).toBe(0)
  })
  it('a limit at midnight (P6 writes 00:00) is that morning', () => {
    const r = run([act('A', 8, { constraint: { type: 'SO', date: '2026-03-04', at: '2026-03-04T00:00' } })], [])
    expect(r.times.A).toMatchObject({ earlyStartAt: '2026-03-04T08:00', totalFloat: 0 })
  })
  it('suspended work resumes on its resume date in both progress modes', () => {
    for (const progressMode of ['retained', 'override'] as const) {
      const r = run([act('A', 80, { actualStart: '2026-01-12', remainingMinutes: 40 * 60, resumeDate: '2026-03-02' })], [], { projectStart: '2026-01-05', dataDate: '2026-01-19T08:00', progressMode })
      expect(r.times.A.earlyFinish).toBe('2026-03-06')
    }
    const past = run([act('A', 80, { actualStart: '2026-01-12', remainingMinutes: 40 * 60, resumeDate: '2026-01-14' })], [], { projectStart: '2026-01-05', dataDate: '2026-01-19T08:00' })
    expect(past.times.A.earlyFinish).toBe('2026-01-23')
  })
  it('dates from other projects hold work and set its late dates', () => {
    const r = run([act('A', 8, { externalEarlyStart: '2026-03-10T13:00', externalLateFinish: '2026-03-11T17:00' }), act('B', 80)], [link('A', 'B')])
    expect(r.times.A).toMatchObject({ earlyStartAt: '2026-03-10T13:00', earlyFinishAt: '2026-03-11T12:00', totalFloat: 0 })
    expect(run([act('A', 8, { externalLateFinish: '2026-03-02T12:00' })], []).times.A.totalFloat).toBe(-0.5)
  })
})

describe('milestones show P6’s day', () => {
  const r = run([act('A', 40), ms('F', 'finish'), ms('S', 'start'), act('B', 8)], [link('A', 'F'), link('A', 'S'), link('S', 'B')])
  it('a finish milestone the day its last driver ended, a start milestone the day of the instant it begins', () => {
    expect(r.times.F).toMatchObject({ earlyFinish: '2026-03-06', earlyFinishAt: '2026-03-06T17:00' })
    expect(r.times.S).toMatchObject({ earlyStart: '2026-03-09', earlyStartAt: '2026-03-09T08:00' })
    expect(r.times.B.earlyStart).toBe('2026-03-09')
  })
  it('late dates follow when there is no float', () => {
    expect(r.times.S).toMatchObject({ lateStart: '2026-03-09', totalFloat: 0 })
  })
})
