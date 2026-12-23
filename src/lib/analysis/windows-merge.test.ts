import { describe, it, expect } from 'vitest'
import type { Activity, Relationship } from '@/lib/db'
import { makeActivity } from '@/lib/parsers/types'
import type { WorkCalendar } from '@/lib/planning/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { analyzeWindow, windowsMarkdown, analyzeWindows, type WindowUpdate } from '@/lib/analysis/windows'

// Float consumed at a merge: the path that drives the merge later is charged only with the slip beyond
// the float it had there, and the next activity is never credited with a recovery it did not make.
type Link = [string, string, Relationship['type']?, number?]
const cal: WorkCalendar = { id: 'c5', name: 'Standard 5-Day', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [] }
const FIN = { activityId: 'F900', activityType: 'milestone' as const, duration: 0 }
let n = 0
function update(acts: Partial<Activity>[], links: Link[]): WindowUpdate {
  const id = `U${++n}`
  const activities = acts.map(f => makeActivity(id, { calendarId: 'c5', name: f.activityId, ...f }))
  const by = new Map(activities.map(a => [a.activityId, a.id]))
  const relationships: Relationship[] = links.map(([p, s, type = 'FS', lag = 0], i) => ({ id: `${id}r${i}`, scheduleId: id, predecessorId: by.get(p)!, successorId: by.get(s)!, type, lag }))
  const done = completeSchedule({ activities, relationships, calendars: [cal], defaultCalendarId: 'c5', projectStart: '2027-02-01', projectFinish: null, dataDate: '2027-02-01' })
  const analysis = analyzeSchedule({ activities: done.activities, links: relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: null, dataDate: '2027-02-01' })
  return { schedule: { id, name: 'T', version: id, dataDate: '2027-02-01', projectStart: '2027-02-01', calendars: [cal], defaultCalendarId: 'c5' }, activities: done.activities, relationships, analysis }
}
const shares = (e: WindowUpdate, l: WindowUpdate) => {
  const w = analyzeWindow(e, l)
  expect(w.drivers.reduce((t, d) => t + d.days, 0) + w.unattributed).toBe(w.movement)
  return { w, by: Object.fromEntries(w.drivers.map(d => [d.code, d.days])) }
}
/** B and D merge into C, then the finish milestone. Work days from Monday 02/01/2027. */
const net = (b: number, dd: number, c: number, extra: Partial<Activity>[] = [], links: Link[] = [['B', 'C'], ['D', 'C'], ['C', 'F900']]) =>
  update([{ activityId: 'B', duration: b }, { activityId: 'D', duration: dd }, { activityId: 'C', duration: c }, ...extra, FIN], links)

describe('windows attribution at a merge', () => {
  it('the audited case: B +21 with 7 days of float, C two work days longer, finish +18: B 14 and C 4', () => {
    // Earlier: B to 02/26, D to 03/05, C (10) to 03/19. Later: B to 03/19, C (12) to 04/06.
    const { w, by } = shares(net(20, 25, 10), net(35, 25, 12))
    expect(w.movement).toBe(18)
    expect(by).toEqual({ B: 14, C: 4 })
    expect(w.drivers[0]).toMatchObject({ code: 'B', workDays: 10, absorbed: { days: 7, to: 'C' } })
    expect(w.drivers[1]).toMatchObject({ code: 'C', workDays: 2 })
    expect(windowsMarkdown(analyzeWindows([net(20, 25, 10), net(35, 25, 12)], { includeReissues: true }), x => String(x)).join('\n')).toContain('another 7 cd absorbed by float it had to C')
  })
  it('a two-activity chain where only the second slips past the float', () => {
    const links: Link[] = [['A', 'B'], ['B', 'C'], ['D', 'C'], ['C', 'F900']]
    // A 5 + B 15 to 02/26; D to 03/05. Later A 8 (+3 wd, inside the 5 wd of float), B 27.
    const { by, w } = shares(net(15, 25, 10, [{ activityId: 'A', duration: 5 }], links), net(27, 25, 10, [{ activityId: 'A', duration: 8 }], links))
    expect(w.movement).toBe(14)
    expect(by).toEqual({ B: 14 })
  })
  it('a slip that stays inside the float moves nothing', () => {
    const { by, w } = shares(net(20, 25, 10), net(24, 25, 12))
    expect(w.movement).toBe(4)
    expect(by).toEqual({ C: 4 })
  })
  it('a real recovery (the activity was shortened) is still credited', () => {
    const { by, w } = shares(net(20, 25, 10), net(35, 25, 5))
    expect(w.movement).toBe(7)
    expect(by).toEqual({ B: 14, C: -7 })
  })
  it('an improved merge is credited to the activity that drove it, not to the next one', () => {
    // D 25 -> 10 work days; B (20) then drives C a week earlier.
    const { by, w } = shares(net(20, 25, 10), net(20, 10, 10))
    expect(w.movement).toBe(-7)
    expect(by).toEqual({ D: -7 })
  })
  it('SS and FF ties, and a milestone that carries no days of its own', () => {
    const links: Link[] = [['B', 'C', 'SS', 15], ['B', 'C', 'FF', 5], ['D', 'C'], ['C', 'F900']]
    const { by, w } = shares(net(20, 25, 10, [], links), net(40, 25, 10, [], links))
    expect(w.movement).toBeGreaterThan(0)
    expect(by.B).toBe(w.movement)
    expect(by.F900).toBeUndefined()
  })
  it('a new link from work that had room before the merge counts only the slip past it', () => {
    const { by } = shares(net(20, 25, 10, [], [['B', 'F900'], ['D', 'C'], ['C', 'F900']]), net(35, 25, 10))
    expect(by.B).toBe(14)
    expect(by.C).toBeUndefined()
  })
  it('the parts add up to the movement on random three-chain networks', () => {
    let seed = 7
    const r = (a: number, b: number) => a + ((seed = (seed * 1103515245 + 12345) % 2147483648) % (b - a + 1))
    for (let k = 0; k < 60; k++) {
      const make = () => update([{ activityId: 'A', duration: r(1, 12) }, { activityId: 'B', duration: r(1, 20) }, { activityId: 'D', duration: r(1, 25) }, { activityId: 'E', duration: r(1, 20) }, { activityId: 'C', duration: r(1, 10) }, { activityId: 'G', duration: r(1, 8) }, FIN],
        [['A', 'B'], ['B', 'C'], ['D', 'C'], ['C', 'G'], ['E', 'G'], ['A', 'G', 'SS', 3], ['G', 'F900']])
      const e = make(), l = make()
      const { w } = shares(e, l)
      // No activity is credited with a recovery unless its own duration fell.
      for (const d of w.drivers) if (d.days < 0) {
        const dur = (u: WindowUpdate) => u.activities.find(a => a.activityId === d.code)!.duration
        expect(dur(l), `${k}:${d.code}:${d.days}`).toBeLessThanOrEqual(dur(e))
      }
    }
  })
})
