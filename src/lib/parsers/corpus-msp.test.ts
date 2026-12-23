// MS Project files whose dates do not come from durations and links alone: manual tasks, split tasks, elapsed and
// percentage lags. Asserted on the recalculated schedule, because that is where they went wrong.
import { describe, expect, it } from 'vitest'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { parseMSProjectXML } from './xml-parser'

const WEEK = (fri = '') => `<WeekDays>${[1, 7].map(d => `<WeekDay><DayType>${d}</DayType><DayWorking>0</DayWorking></WeekDay>`).join('')}${[2, 3, 4, 5, 6].map(d => `<WeekDay><DayType>${d}</DayType><DayWorking>1</DayWorking><WorkingTimes>${d === 6 && fri ? fri : '<WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime>'}</WorkingTimes></WeekDay>`).join('')}</WeekDays>`
const task = (uid: number, name: string, days: number, start: string, finish: string, extra = '') =>
  `<Task><UID>${uid}</UID><ID>${uid}</ID><Name>${name}</Name><OutlineLevel>1</OutlineLevel><Duration>PT${days * 8}H0M0S</Duration><Start>${start}T08:00:00</Start><Finish>${finish}T17:00:00</Finish>${extra}</Task>`
const link = (pred: number, lag = 0, fmt = 7, type = 1) => `<PredecessorLink><PredecessorUID>${pred}</PredecessorUID><Type>${type}</Type><LinkLag>${lag}</LinkLag><LagFormat>${fmt}</LagFormat></PredecessorLink>`
const project = (tasks: string, extra = '', fri = '') => `<Project xmlns="http://schemas.microsoft.com/project"><Name>T</Name><CalendarUID>1</CalendarUID><StartDate>2026-03-02T08:00:00</StartDate><MinutesPerDay>480</MinutesPerDay><Calendars><Calendar><UID>1</UID><Name>Standard</Name><IsBaseCalendar>1</IsBaseCalendar><BaseCalendarUID>-1</BaseCalendarUID>${WEEK(fri)}</Calendar>${extra.match(/<Calendar>[\s\S]*<\/Calendar>/)?.[0] ?? ''}</Calendars><Tasks>${tasks}</Tasks>${extra.replace(/<Calendar>[\s\S]*<\/Calendar>/, '')}</Project>`
function run(xml: string) {
  const p = parseMSProjectXML(xml, 's')
  const r = completeSchedule({ activities: p.activities, relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, projectFinish: p.projectFinish, dataDate: p.dataDate, options: p.options })
  return { p, at: (n: string) => { const a = r.activities.find(x => x.name === n)!; return [a.earlyStart, a.earlyFinish] }, rec: (f: string) => p.exceptions!.records.find(x => x.field === f) }
}

describe('manually scheduled tasks', () => {
  it('stay at their date, and so do their successors', () => {
    const r = run(project(task(1, 'Mobilize', 5, '2026-03-02', '2026-03-06') + task(2, 'Crane', 5, '2026-06-01', '2026-06-05', '<Manual>1</Manual><ManualStart>2026-06-01T08:00:00</ManualStart>') + task(3, 'Lift', 5, '2026-06-08', '2026-06-12', link(2))))
    expect(r.at('Crane')).toEqual(['2026-06-01', '2026-06-05'])
    expect(r.at('Lift')).toEqual(['2026-06-08', '2026-06-12'])
    expect(r.p.activities[1]).toMatchObject({ constraintType: 'SNET', constraintDate: '2026-06-01' })
    expect(r.p.warnings.join(' ')).toMatch(/1 manually scheduled task was given.*Crane/)
    expect(r.rec('Task.Manual')).toMatchObject({ severity: 'warning', disposition: 'converted', count: 1 })
  })
  it('say so when MS Project has them before their logic', () => {
    const r = run(project(task(1, 'Dig', 10, '2026-03-02', '2026-03-13') + task(2, 'Pour', 5, '2026-03-04', '2026-03-10', `<Manual>1</Manual>${link(1)}`)))
    expect(r.at('Pour')[0]).toBe('2026-03-16')
    expect(r.p.warnings.join(' ')).toMatch(/1 of them starts before its logic allows/)
  })
  it('keep their own constraint, and started ones their actual dates', () => {
    const r = run(project(task(1, 'A', 5, '2026-03-09', '2026-03-13', '<Manual>1</Manual><ConstraintType>5</ConstraintType><ConstraintDate>2026-03-20T08:00:00</ConstraintDate>') + task(2, 'B', 5, '2026-03-02', '2026-03-06', '<Manual>1</Manual><PercentComplete>50</PercentComplete><ActualStart>2026-03-02T08:00:00</ActualStart>')))
    expect(r.p.activities.map(a => a.constraintType)).toEqual(['SNLT', null])
    expect(r.rec('Task.Manual')).toBeUndefined()
  })
})

describe('split tasks', () => {
  it('are imported over their span, so their finish and their successor hold', () => {
    const r = run(project(task(1, 'Paint', 10, '2026-03-02', '2026-04-10') + task(2, 'Floor', 5, '2026-04-13', '2026-04-17', link(1))))
    expect(r.at('Paint')).toEqual(['2026-03-02', '2026-04-10'])
    expect(r.at('Floor')).toEqual(['2026-04-13', '2026-04-17'])
    expect(r.p.warnings.join(' ')).toMatch(/1 split task was imported.*Paint \(10 work days over 30\)/)
  })
  it('are not seen where a calendar or a resource takes the time off', () => {
    const shortFriday = '<WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime>'
    // Nine 8-hour... four 8-hour days and a 4-hour Friday: 36 hours a week, 4.5 days
    const a = run(project(task(1, 'Paint', 18, '2026-03-02', '2026-03-27').replace('T17:00:00</Finish>', 'T12:00:00</Finish>'), '', shortFriday))
    expect(a.rec('Split tasks')).toBeUndefined()
    const leave = `<Calendar><UID>9</UID><Name>Ann</Name><IsBaseCalendar>0</IsBaseCalendar><BaseCalendarUID>1</BaseCalendarUID><Exceptions><Exception><TimePeriod><FromDate>2026-03-09T00:00:00</FromDate><ToDate>2026-03-20T23:59:00</ToDate></TimePeriod><Name>Leave</Name><Type>1</Type><DayWorking>0</DayWorking></Exception></Exceptions></Calendar>`
    const b = run(project(task(1, 'Paint', 10, '2026-03-02', '2026-03-27'), `${leave}<Resources><Resource><UID>5</UID><Name>Ann</Name><Type>1</Type><CalendarUID>9</CalendarUID></Resource></Resources><Assignments><Assignment><UID>1</UID><TaskUID>1</TaskUID><ResourceUID>5</ResourceUID><Work>PT80H0M0S</Work></Assignment></Assignments>`))
    expect(b.rec('Split tasks')).toBeUndefined()
    expect(b.p.activities[0].duration).toBe(10)
  })
  it('a one-day difference on a long task is reported, and the duration kept', () => {
    const r = run(project(task(1, 'Paint', 19, '2026-03-02', '2026-03-27')))
    expect(r.p.activities[0].duration).toBe(19)
    expect(r.rec('Task.Finish')).toMatchObject({ severity: 'warning', count: 1 })
  })
})

describe('elapsed and percentage lags', () => {
  const ED = 14400 // one elapsed day in tenths of a minute
  const two = (l: string) => run(project(task(1, 'Pour', 10, '2026-03-02', '2026-03-13') + task(2, 'Strip', 5, '2026-04-13', '2026-04-17', l)))
  it('28 elapsed days after a Friday finish start work on the Monday four weeks later', () => {
    const r = two(link(1, 28 * ED, 8))
    expect(r.p.relationships[0]).toMatchObject({ type: 'FS', lag: 28, lagMinutes: 28 * 1440, lagCalendar: '24h' })
    expect(r.at('Strip')).toEqual(['2026-04-13', '2026-04-17'])
    expect(r.p.warnings).toEqual([]) // counted exactly, so there is nothing to report
  })
  it('the estimated and negative forms, from the start as well as the finish', () => {
    expect(two(link(1, 7 * ED, 40)).p.relationships[0]).toMatchObject({ lag: 7, lagMinutes: 7 * 1440, lagCalendar: '24h' })
    expect(two(link(1, 7 * ED, 40)).at('Strip')[0]).toBe('2026-03-23')
    expect(two(link(1, -7 * ED, 8)).at('Strip')[0]).toBe('2026-03-09')
    expect(two(link(1, 7 * ED, 8, 3)).p.relationships[0]).toMatchObject({ type: 'SS', lag: 7, lagCalendar: '24h' })
    expect(two(link(1, 7 * ED, 8, 3)).at('Strip')[0]).toBe('2026-03-09')
  })
  it('a percentage is a share of the predecessor duration', () => {
    const r = two(link(1, 50, 19))
    expect(r.p.relationships[0]).toMatchObject({ lag: 5, lagMinutes: 2400 })
    expect(r.at('Strip')[0]).toBe('2026-03-23')
    expect(r.rec('PredecessorLink.LagFormat (percent)')!.examples).toEqual(['A1 -> A2: 50% = 5 work days'])
    expect(two(link(1, -25, 51)).p.relationships[0].lag).toBe(-2.5)
    // 90 elapsed percent of 80 working hours is 72 clock hours: Friday evening to Monday evening
    for (const fmt of [20, 52]) {
      expect(two(link(1, 90, fmt)).p.relationships[0]).toMatchObject({ lag: 3, lagMinutes: 72 * 60, lagCalendar: '24h' })
      expect(two(link(1, 90, fmt)).at('Strip')[0]).toBe('2026-03-17')
    }
  })
  it('a working lag is unchanged and unremarked', () => {
    const r = two(link(1, 2 * 4800, 7))
    expect(r.p.relationships[0].lag).toBe(2)
    expect(r.p.warnings).toEqual([])
  })
})
