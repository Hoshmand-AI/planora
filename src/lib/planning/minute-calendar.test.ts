import { describe, expect, it } from 'vitest'
import type { WorkCalendar } from './types'
import { compileCalendar } from './calendar'
import { compileMinuteCalendar, defaultPeriods, instantText, timedInstant, workMinutesPerDay } from './minute-calendar'
import { CALENDARS, rng } from './test-helpers/random-networks'

const at = (s: string) => timedInstant(s)!
const five: WorkCalendar = { id: 'c', name: 'c', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [] }

describe('working periods', () => {
  it('assumes 08:00 with a one hour lunch at 12:00 when the calendar gives only its hours', () => {
    expect(defaultPeriods(8)).toEqual([{ from: '08:00', to: '12:00' }, { from: '13:00', to: '17:00' }])
    expect(defaultPeriods(10)).toEqual([{ from: '08:00', to: '12:00' }, { from: '13:00', to: '19:00' }])
    expect(defaultPeriods(6)).toEqual([{ from: '08:00', to: '14:00' }])
    expect(defaultPeriods(24)).toEqual([{ from: '00:00', to: '24:00' }])
    for (const h of [1, 6.5, 12, 15, 16, 20, 22.5, 23, 24]) {
      const c = compileMinuteCalendar({ ...five, hoursPerDay: h })
      expect(c.countInclusive(at('2026-03-02T00:00'), at('2026-03-02T23:59')), `${h} h`).toBe(h * 60)
    }
  })
  it('uses the file’s periods, each weekday’s own, and dated exceptions with their own hours', () => {
    const c = compileMinuteCalendar({
      ...five, workTimes: [{ from: '07:00', to: '16:00' }], dayTimes: [[], [], [], [], [], [{ from: '07:00', to: '11:00' }], []],
      holidays: ['2026-03-04'], extraWorkDays: ['2026-03-07'], exceptions: [{ date: '2026-03-03', times: [{ from: '10:00', to: '12:00' }] }, { date: '2026-03-09', times: [] }],
    })
    const worked = (d: string) => c.countInclusive(at(`${d}T00:00`), at(`${d}T23:59`)) / 60
    expect(['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09'].map(worked)).toEqual([9, 2, 0, 9, 4, 9, 0, 0])
    expect(instantText(c.next(at('2026-03-06T11:00')))).toBe('2026-03-07T07:00')
    expect(instantText(c.prev(at('2026-03-10T03:00')) + 1)).toBe('2026-03-07T16:00')
  })
  it('a shift that runs past midnight and a day given as 00:00 to 00:00', () => {
    expect(workMinutesPerDay({ ...five, workTimes: [{ from: '22:00', to: '06:00' }] })).toBe(480)
    expect(workMinutesPerDay({ ...five, workTimes: [{ from: '00:00', to: '00:00' }] })).toBe(1440)
  })
  it('a calendar with no work days is treated as 7 days, with a warning', () => {
    const c = compileMinuteCalendar({ ...five, workDays: [] })
    expect(c.isWork(at('2026-03-01T09:00'))).toBe(true)
    expect(c.warnings[0]).toMatch(/no work days/)
  })
  it('an average shift, not the longest day, is what a work day consumes', () => {
    const day = (h: string) => [{ from: '07:00', to: h }]
    expect(workMinutesPerDay({ ...five, dayTimes: [[], day('16:00'), day('16:00'), day('16:00'), day('16:00'), day('11:00'), []] })).toBe(8 * 60)
  })
})

describe('the fast operations equal counting minute by minute', () => {
  it.each(CALENDARS.map(c => [c.name, c] as const))('%s', (_, cal) => {
    const c = compileMinuteCalendar(cal), r = rng(17), from = at('2026-03-09T00:00')
    for (let i = 0; i < 150; i++) {
      const t = from + r.int(0, 14 * 1440), k = r.int(1, 900)
      let n = t; while (!c.isWork(n)) n++
      expect(c.next(t)).toBe(n)
      n = t; while (!c.isWork(n)) n--
      expect(c.prev(t)).toBe(n)
      n = t; for (let left = k; left > 0;) if (c.isWork(++n)) left--
      expect(c.add(t, k)).toBe(n)
      n = t; for (let left = k; left > 0;) if (c.isWork(--n)) left--
      expect(c.add(t, -k)).toBe(n)
      let w = 0; for (let x = t; x <= t + k; x++) if (c.isWork(x)) w++
      expect(c.countInclusive(t, t + k)).toBe(w)
    }
  })
  it('a full day off in the day calendar is a full day off here', () => {
    const cal = CALENDARS[0], c = compileMinuteCalendar(cal), d = compileCalendar(cal)
    for (let n = at('2026-03-01T00:00') / 1440; n < at('2026-04-01T00:00') / 1440; n++) expect(c.countInclusive(n * 1440, n * 1440 + 1439) > 0).toBe(d.isWork(n))
  })
})
