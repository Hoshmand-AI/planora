// Values shown in days: differences of durations and float carry no floating-point noise, a part-day change is a change,
// and an activity's second constraint is used and named wherever the first one is.
import { describe, expect, it } from 'vitest'
import type { Activity, Relationship } from '@/lib/db'
import { makeActivity } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { trackedMilestones } from '@/lib/planning/contract-target'
import type { ScheduleOptions, WorkCalendar } from '@/lib/planning/types'
import { uploadedRecoveryOptions } from '@/lib/planning/uploaded-recovery'
import { compareSchedules } from './compare'
import { analyzeSchedule } from './schedule-analysis'
import { runTia } from './tia'
import { analyzeWindow, windowsMarkdown, analyzeWindows, type WindowUpdate } from './windows'

const cal: WorkCalendar = { id: 'c', name: '5x8', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [] }
const options: ScheduleOptions = { timeUnit: 'minute' }
const task = (code: string, minutes: number, x: Partial<Activity> = {}): Partial<Activity> =>
  ({ activityId: code, name: `Install work ${code}`, duration: Math.round(minutes / 4.8) / 100, remainingDuration: Math.round(minutes / 4.8) / 100, durationMinutes: minutes, remainingMinutes: minutes, ...x })
const FIN: Partial<Activity> = { activityId: 'F', name: 'Substantial Completion', activityType: 'milestone', milestoneKind: 'finish', duration: 0 }
function update(id: string, dataDate: string, acts: Partial<Activity>[], links: [string, string, number?][], exact = true): WindowUpdate {
  const activities = acts.map(f => makeActivity(id, { id: `${id}-${f.activityId}`, calendarId: 'c', ...f, ...(exact ? {} : { durationMinutes: null, remainingMinutes: null }) }))
  const relationships: Relationship[] = links.map(([p, s, lagMinutes = 0], i) => ({ id: `${id}r${i}`, scheduleId: id, predecessorId: `${id}-${p}`, successorId: `${id}-${s}`, type: 'FS', lag: Math.round(lagMinutes / 4.8) / 100, ...(exact ? { lagMinutes } : {}) }))
  const o = exact ? options : null
  const done = completeSchedule({ activities, relationships, calendars: [cal], defaultCalendarId: 'c', projectStart: '2026-03-02', projectFinish: null, dataDate, options: o })
  const analysis = analyzeSchedule({ activities: done.activities, links: relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: null, dataDate })
  return { schedule: { id, name: 'Riverside', version: id, dataDate, projectStart: '2026-03-02', calendars: [cal], defaultCalendarId: 'c', options: o }, activities: done.activities, relationships, analysis }
}
const side = (u: WindowUpdate) => ({ schedule: { ...u.schedule, forecastFinish: u.analysis!.forecastFinish }, activities: u.activities, relationships: u.relationships, calendars: [cal], defaultCalendarId: 'c' })
const DRY: Partial<Activity> = { activityId: 'M', name: 'Dry-in', activityType: 'milestone', milestoneKind: 'finish', duration: 0 }
const LINKS: [string, string, number?][] = [['A', 'B', 77], ['B', 'F'], ['A', 'C'], ['C', 'M'], ['M', 'F']]
/** 0 to 5,000 minutes, the same every run */
const rnd = (seed: number) => { let x = seed; return () => (x = (x * 48271) % 2147483647) % 5000 + 1 }
const NOISE = /\d\.\d{3,}/

describe('differences in days', () => {
  it('have two decimals at most in time impact, recovery, comparison and windows', () => {
    let checked = 0
    for (let seed = 1; seed <= 60; seed++) {
      const r = rnd(seed * 7919), base = [task('A', r()), task('B', r()), task('C', r()), DRY, FIN]
      const u1 = update('U1', '2026-03-02', base, LINKS)
      const u2 = update('U2', '2026-03-09', [task('A', r(), { status: 'in_progress', actualStart: '2026-03-02' }), task('B', r()), task('C', r()), DRY, FIN], LINKS)
      const net = { scheduleId: 'U1', scheduleName: 'R', version: '1', activities: u1.activities, relationships: u1.relationships, calendars: [cal], defaultCalendarId: 'c', projectStart: '2026-03-02', dataDate: '2026-03-02', mustFinishBy: null, progressMode: 'retained' as const, options }
      const tia = runTia(net, { title: 'x', responsibility: 'owner', eventStart: '2026-03-04', eventEnd: null, fragnet: { activities: [{ code: 'X', name: 'Delay', duration: 5 }], relationships: [{ from: 'A', to: 'X', type: 'FS', lag: 0 }, { from: 'X', to: 'C', type: 'FS', lag: 0 }] } }).result
      const said = JSON.stringify([tia.findings, tia.milestones, uploadedRecoveryOptions(net), compareSchedules(side(u1), side(u2), { window: analyzeWindow(u1, u2) }), analyzeWindow(u1, u2)])
      expect(said.match(NOISE)?.[0], `seed ${seed}`).toBeUndefined()
      checked += tia.milestones.filter(m => m.floatChange).length
    }
    expect(checked).toBeGreaterThan(10)
  })

  it('a part of a day is a change when both updates give hours, and rounding is not one when only one does', () => {
    const before = [task('A', 480), task('B', 960), FIN], after = [task('A', 240), task('B', 960), FIN]
    const pair = (exact: boolean) => [update('U1', '2026-03-02', exact ? before : [task('A', 480, { duration: 1 }), task('B', 960, { duration: 2 }), FIN], [['A', 'B'], ['B', 'F']], exact), update('U2', '2026-03-02', after, [['A', 'B'], ['B', 'F']])] as const
    const [b, a] = pair(true)
    expect(compareSchedules(side(b), side(a)).changes.filter(c => c.field === 'duration')).toEqual([expect.objectContaining({ code: 'A', before: 1, after: 0.5, delta: -0.5 })])
    expect(analyzeWindow(b, a).counts.durationsChanged).toBe(1)
    const [old, now] = pair(false)
    expect(compareSchedules(side(old), side(now)).changes.filter(c => c.field === 'duration')).toEqual([])
    expect(analyzeWindow(old, now).counts.durationsChanged).toBe(0)
  })
})

describe('the second constraint', () => {
  const held = (date: string, x: Partial<Activity> = {}) => [task('A', 480 * 5), { ...FIN, constraintType: 'SNET', constraintDate: '2026-03-02', constraint2Type: 'FNLT', constraint2Date: date, ...x }]
  const u1 = update('U1', '2026-03-02', held('2026-03-10'), [['A', 'F']]), u2 = update('U2', '2026-03-02', held('2026-03-05'), [['A', 'F']])

  it('is a change when it moves, and is named with the first', () => {
    expect(compareSchedules(side(u1), side(u2)).changes.filter(c => c.field === 'constraint')).toEqual([expect.objectContaining({ code: 'F', before: 'SNET 2026-03-02 and FNLT 2026-03-10', after: 'SNET 2026-03-02 and FNLT 2026-03-05' })])
    const w = analyzeWindow(u1, u2)
    expect(w.counts.constraintsChanged).toBe(1)
    expect(windowsMarkdown(analyzeWindows([u1, u2], { includeReissues: true }), d => String(d)).join('\n')).not.toMatch(NOISE)
  })
  it('on an open-ended task leaves the finish milestone and its dates as they are', () => {
    const net = (first: string) => update('U1', '2026-01-05', [task('A', 24_000), task('B', 24_000), { ...FIN, name: 'Building Complete' },
      task('S', 2400, { name: 'Order spare parts', constraintType: first, constraintDate: '2026-01-12', constraint2Type: 'FNLT', constraint2Date: '2026-01-23' })], [['A', 'B'], ['B', 'F'], ['A', 'S']])
    for (const first of ['SNET', 'MSO']) {
      const { finishMilestone, forecastFinish } = net(first).analysis!
      expect(finishMilestone).toMatchObject({ code: 'F', constraint: null })
      expect(finishMilestone!.forecastFinish!.slice(0, 10)).toBe(forecastFinish!.slice(0, 10))
    }
  })
  it('is in the reasons a driving activity slipped', () => {
    const acts = (minutes: number, second: string) => [task('A', minutes, { constraintType: 'SNET', constraintDate: '2026-03-02', constraint2Type: 'FNLT', constraint2Date: second }), FIN]
    const w = analyzeWindow(update('U1', '2026-03-02', acts(2400, '2026-03-10'), [['A', 'F']]), update('U2', '2026-03-02', acts(3000, '2026-03-05'), [['A', 'F']]))
    expect(w.drivers.flatMap(d => d.changes)).toContainEqual({ kind: 'constraint', detail: 'constraint SNET 03/02/2026 and FNLT 03/10/2026 → SNET 03/02/2026 and FNLT 03/05/2026' })
  })
  it('is not a change when the two only swap places', () => {
    const swapped = update('U2', '2026-03-02', held('', { constraintType: 'FNLT', constraintDate: '2026-03-10', constraint2Type: 'SNET', constraint2Date: '2026-03-02' }), [['A', 'F']])
    expect(compareSchedules(side(u1), side(swapped)).changes.filter(c => c.field === 'constraint')).toEqual([])
    expect(analyzeWindow(u1, swapped).counts.constraintsChanged).toBe(0)
  })
  it('gives the contract date when it is the one that limits the finish (an MS Project Deadline beside Start No Earlier Than)', () => {
    expect(u2.analysis!.finishMilestone?.constraint).toEqual({ type: 'FNLT', date: '2026-03-05' })
    const other = makeActivity('s', { ...held('2026-03-05')[1], id: 'x', activityId: 'M2' })
    expect(trackedMilestones([other], { finishMilestone: null, mustFinishBy: null })).toEqual([expect.objectContaining({ id: 'x', required: '2026-03-05', requiredSource: 'M2 FNLT constraint' })])
    // Beside a mandatory constraint the calculation does not use it.
    expect(trackedMilestones([{ ...other, constraintType: 'MSO' }], { finishMilestone: null, mustFinishBy: null })).toEqual([])
  })
})
