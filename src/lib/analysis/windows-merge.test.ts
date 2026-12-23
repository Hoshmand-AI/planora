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
function update(acts: Partial<Activity>[], links: Link[], dataDate = '2027-02-01'): WindowUpdate {
  const id = `U${++n}`
  const activities = acts.map(f => makeActivity(id, { calendarId: 'c5', name: f.activityId, ...f }))
  const by = new Map(activities.map(a => [a.activityId, a.id]))
  const relationships: Relationship[] = links.map(([p, s, type = 'FS', lag = 0], i) => ({ id: `${id}r${i}`, scheduleId: id, predecessorId: by.get(p)!, successorId: by.get(s)!, type, lag }))
  const done = completeSchedule({ activities, relationships, calendars: [cal], defaultCalendarId: 'c5', projectStart: '2027-02-01', projectFinish: null, dataDate })
  const analysis = analyzeSchedule({ activities: done.activities, links: relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: null, dataDate })
  return { schedule: { id, name: 'T', version: id, dataDate, projectStart: '2027-02-01', calendars: [cal], defaultCalendarId: 'c5' }, activities: done.activities, relationships, analysis }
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
  it('a predecessor finished late is named on the first open activity, where its days arise', () => {
    const links: Link[] = [['A', 'B'], ['B', 'F900']]
    const before = update([{ activityId: 'A', duration: 10 }, { activityId: 'B', duration: 10 }, FIN], links)
    // Forecast to finish 02/12/2027; it finished 02/19, a week late.
    const after = update([{ activityId: 'A', duration: 10, status: 'complete', actualStart: '2027-02-01', actualFinish: '2027-02-19', percentComplete: 100, remainingDuration: 0 }, { activityId: 'B', duration: 10 }, FIN], links, '2027-02-22')
    const { w, by } = shares(before, after)
    expect(by).toEqual({ B: 7 })
    expect(w.drivers[0].changes[0].detail).toBe('completed predecessor A finished 02/19/2027, forecast 02/12/2027')
  })
  it('a late predecessor that another one outlasted is not named: the activity only did not start', () => {
    // A was forecast 02/12 and finished 02/19; A2 was forecast 02/26 and finished on 02/26. B waits past both.
    const links: Link[] = [['A', 'B'], ['A2', 'B'], ['B', 'F900']]
    const done = (activityId: string, duration: number, actualFinish: string): Partial<Activity> => ({ activityId, duration, status: 'complete', actualStart: '2027-02-01', actualFinish, percentComplete: 100, remainingDuration: 0 })
    const before = update([{ activityId: 'A', duration: 10 }, { activityId: 'A2', duration: 20 }, { activityId: 'B', duration: 10 }, FIN], links)
    const reasons = (a: string, a2: string) => shares(before, update([done('A', 10, a), done('A2', 20, a2), { activityId: 'B', duration: 10 }, FIN], links, '2027-03-08')).w.drivers.flatMap(d => d.changes.map(c => c.detail))
    const waited = 'forecast to start 03/01/2027 but not started by the data date 03/08/2027'
    expect(reasons('2027-02-19', '2027-02-26')).toEqual([waited])
    // On the same day as the one that was on time it cost nothing either.
    expect(reasons('2027-02-26', '2027-02-26')).toEqual([waited])
    // Finished on the Saturday: work could still start on the Monday it was forecast.
    expect(reasons('2027-02-27', '2027-02-26')).toEqual([waited])
    // Past A2 it did hold B, and of two late ones the later is named.
    expect(reasons('2027-03-03', '2027-02-26')).toEqual(['completed predecessor A finished 03/03/2027, forecast 02/12/2027', waited])
    expect(reasons('2027-03-02', '2027-03-04')).toEqual(['completed predecessor A2 finished 03/04/2027, forecast 02/26/2027', waited])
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
        expect(dur(l), `${k}:${d.code}:${d.days}`).toBeLessThan(dur(e))
      }
    }
  })
})

const rows = (e: WindowUpdate, l: WindowUpdate) => {
  const { w } = shares(e, l)
  expect(w.unattributed).toBe(0)
  return [w.movement, ...w.drivers.map(d => [d.code, d.days, d.workDays])]
}

describe('windows attribution: changed lags and former drivers', () => {
  /** A and D merge into C; the A -> C link carries a lag. */
  const m = (a: number, d: number, c: number, lag = 0, dataDate?: string) =>
    update([{ activityId: 'A', duration: a }, { activityId: 'D', duration: d }, { activityId: 'C', duration: c }, FIN], [['A', 'C', 'FS', lag], ['D', 'C'], ['C', 'F900']], dataDate)

  it('a lag added at a merge belongs to the activity it leads to; the former driver did not recover', () => {
    const { w } = shares(m(20, 25, 10), m(20, 25, 10, 15))
    expect(rows(m(20, 25, 10), m(20, 25, 10, 15))).toEqual([14, ['C', 14, 10]])
    expect(w.drivers[0].changes.map(x => x.detail)).toEqual(['predecessors lag A FS 0 → 15'])
  })
  it('the same with the data date a day later: the late start is its own part, still no recovery', () => {
    expect(rows(m(20, 25, 10), m(20, 25, 10, 15, '2027-02-02'))).toEqual([17, ['A', 3, 1], ['C', 14, 10]])
  })
  it('the lag uses the float before the slip does', () => {
    // 5 wd of float: 3 for the lag, 2 for A's six-day slip, so four of A's days move the finish.
    expect(rows(m(20, 25, 10), m(26, 25, 10, 3))).toEqual([6, ['A', 6, 4]])
  })
  it('a former driver that got shorter earns nothing where the longer lag drives anyway', () => {
    expect(rows(m(20, 25, 10), m(20, 10, 10, 15))).toEqual([14, ['C', 14, 10]])
  })
  it('a shorter lag on the driving link is a recovery of the activity it leads to', () => {
    expect(rows(m(25, 5, 10, 10), m(25, 5, 10, 4))).toEqual([-8, ['C', -8, -6]])
  })
  it('both merge paths shorter: each is credited with its own part', () => {
    expect(rows(m(20, 25, 10), m(18, 10, 10))).toEqual([-9, ['A', -2, -2], ['D', -7, -5]])
  })
  it('a former driver that got longer is never credited; the work before it that got shorter is', () => {
    // P -> E drives C; P 20 -> 5 and E 13 -> 16. A then drives C.
    const p = (pd: number, e: number) => update([{ activityId: 'P', duration: pd }, { activityId: 'E', duration: e }, { activityId: 'A', duration: 23 }, { activityId: 'C', duration: 10 }, FIN],
      [['P', 'E'], ['E', 'C'], ['A', 'C'], ['C', 'F900']])
    expect(rows(p(20, 13), p(5, 16))).toEqual([-14, ['P', -14, -10]])
  })
})

describe('windows attribution on SS and SS + FF links', () => {
  /** A -SS+5-> B -> finish: only A's start drives B. */
  const ss = (a: number, b: number) => update([{ activityId: 'A', duration: a }, { activityId: 'B', duration: b }, FIN], [['A', 'B', 'SS', 5], ['B', 'F900']])
  it('A longer, B longer: only B moves the finish', () => { expect(rows(ss(10, 30), ss(20, 35))).toEqual([7, ['B', 7, 5]]) })
  it('A shorter, B longer: A recovers nothing', () => { expect(rows(ss(20, 30), ss(10, 35))).toEqual([7, ['B', 7, 5]]) })
  it('A longer, B shorter: only B recovers', () => { expect(rows(ss(10, 30), ss(10, 28))).toEqual([-2, ['B', -2, -2]]); expect(rows(ss(10, 30), ss(20, 28))).toEqual([-2, ['B', -2, -2]]) })
  it('SS + FF: A past the float of the finish tie, in work days that match the calendar days', () => {
    // B: start 5 + 20 = work day 25; the finish tie 30 + 5 = 35. Ten work days, 14 calendar days.
    const f = (a: number) => update([{ activityId: 'A', duration: a }, { activityId: 'B', duration: 20 }, FIN], [['A', 'B', 'SS', 5], ['A', 'B', 'FF', 5], ['B', 'F900']])
    expect(rows(f(10), f(30))).toEqual([14, ['A', 14, 10]])
  })
  describe('SS + FF: the finish tie lets go and the start tie drives instead', () => {
    const f = (a: number, b: number, ss = 5, x?: number) => update([...(x ? [{ activityId: 'X', duration: x }] : []), { activityId: 'A', duration: a }, { activityId: 'B', duration: b }, FIN],
      [...(x ? [['X', 'A'] as Link] : []), ['A', 'B', 'SS', ss], ['A', 'B', 'FF', 5], ['B', 'F900']])
    it('the recovery belongs to the shorter predecessor, never to the successor that did not change', () => {
      // B finishes on work day 35 (A 30 + 5), then on 25 (start 5 + 20).
      expect(rows(f(30, 20), f(10, 20))).toEqual([-14, ['A', -14, -10]])
      expect(rows(f(18, 17, 0), f(11, 17, 0))).toEqual([-8, ['A', -8, -6]])
      expect(shares(f(30, 20), f(10, 20)).w.drivers[0].changes).not.toHaveLength(0)
    })
    it('a successor that got longer at the same time is charged, not credited', () => {
      expect(rows(f(30, 20), f(10, 22))).toEqual([-10, ['A', -14, -10], ['B', 4, 2]])
    })
    it('the same behind a predecessor of its own, changed or not', () => {
      expect(rows(f(30, 20, 5, 4), f(10, 20, 5, 4))).toEqual([-14, ['A', -14, -10]])
      const { by, w } = shares(f(30, 20, 5, 8), f(10, 20, 5, 4))
      expect(Object.keys(by).sort()).toEqual(['A', 'X'])
      expect(w.drivers.every(d => d.days < 0)).toBe(true)
    })
  })
  it('one changed duration is the only activity named, on random networks tied SS + FF', () => {
    let seed = 23
    const r = (a: number, b: number) => a + Math.floor((seed = (seed * 16807) % 2147483647) / 2147483647 * (b - a + 1))
    const codes = ['A', 'B', 'C', 'D', 'E']
    let moved = 0
    for (let k = 0; k < 200; k++) {
      const links: Link[] = []
      for (let i = 1; i < codes.length; i++) for (let j = 0; j < i; j++) if (!r(0, 1)) {
        if (r(0, 2)) links.push([codes[j], codes[i], 'SS', r(0, 8)], [codes[j], codes[i], 'FF', r(0, 8)])
        else links.push([codes[j], codes[i], 'FS', r(0, 3)])
      }
      for (const c of codes) links.push([c, 'F900'])
      const acts = codes.map(activityId => ({ activityId, duration: r(1, 30) }))
      const one = codes[r(0, codes.length - 1)]
      const { w, by } = shares(update([...acts, FIN], links), update([...acts.map(a => (a.activityId === one ? { ...a, duration: r(1, 30) } : a)), FIN], links))
      if (!w.movement) continue
      moved++
      expect(Object.keys(by), `${k}: ${JSON.stringify([links, acts, one, by])}`).toEqual([one])
    }
    expect(moved).toBeGreaterThan(50)
  })
  it('names only activities that changed, with work days within the calendar days, on random mixed-link networks', () => {
    let seed = 11
    const r = (a: number, b: number) => a + Math.floor((seed = (seed * 16807) % 2147483647) / 2147483647 * (b - a + 1))
    const codes = ['A', 'B', 'C', 'D', 'E', 'G']
    for (let k = 0; k < 150; k++) {
      const links: Link[] = []
      for (let i = 1; i < codes.length; i++) for (let j = 0; j < i; j++) if (!r(0, 2)) links.push([codes[j], codes[i], (['FS', 'FS', 'SS', 'FF'] as const)[r(0, 3)], r(0, 1) ? 0 : r(-3, 10)])
      for (const c of codes) links.push([c, 'F900'])
      const acts = codes.map(activityId => ({ activityId, duration: r(1, 25) }))
      const later = acts.map(a => (r(0, 2) ? a : { ...a, duration: r(1, 25) }))
      const moved = links.map(([p, s, t, lag]): Link => [p, s, t, s === 'F900' || r(0, 3) ? lag : r(-3, 12)])
      const { w } = shares(update([...acts, FIN], links), update([...later, FIN], moved))
      expect(w.unattributed).toBe(0)
      for (const d of w.drivers) {
        expect(d.changes, `${k}:${d.code}:${d.days}`).not.toHaveLength(0)
        expect(Math.abs(d.workDays!)).toBeLessThanOrEqual(Math.abs(d.days))
        expect(d.workDays! * d.days).toBeGreaterThanOrEqual(0)
      }
    }
  })
  it('says how much work was left when started work ran behind its forecast', () => {
    const e = update([{ activityId: 'A', duration: 20 }, FIN], [['A', 'F900']])
    const l = update([{ activityId: 'A', duration: 20, actualStart: '2027-02-01', status: 'in_progress', percentComplete: 10, remainingDuration: 18 }, FIN], [['A', 'F900']], '2027-02-08')
    const { w } = shares(e, l)
    expect(w.drivers).toEqual([expect.objectContaining({ code: 'A', days: 5, workDays: 3 })])
    expect(w.drivers[0].changes.map(x => x.detail)).toEqual(['18 wd remaining at the data date 02/08/2027, forecast 15 wd'])
  })
})
