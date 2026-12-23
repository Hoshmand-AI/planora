// Driving links, the trace and the float paths, on a network worked by hand and on the sample files.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Activity, Relationship } from '@/lib/db'
import { parseXER } from '@/lib/parsers/xer-parser'
import { makeActivity } from '@/lib/parsers/types'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { completeSchedule } from './complete-schedule'
import { defaultCalendar } from './calendar'
import { drivingChain, flagLinks } from './driving'
import { floatPaths } from './float-paths'

/**
 * Worked by hand (5-day week, data date Mon 03/02/2026), into milestone M:
 *   A(10) → B(10) → M          20 days                          path 1: drives
 *   C(15) → M                  15 days, 5 to spare              path 2 (C, with D(4) → C driving C: D(4) + C(15) = 19, 1 to spare)
 *   E(3) → B                   3 days against A's 10: 7 to spare path 4
 *   F(12) → M                  12 days, 8 to spare              path 5
 *   G(2) → C, beside D(4):     2 more to spare than C's own: 3  path 3
 * So D+C is 19 of 20 days (1), G+C 17 (3), E joins B at 7, F joins M at 8.
 */
const cal = defaultCalendar()
const DUR: Record<string, number> = { A: 10, B: 10, C: 15, D: 4, E: 3, F: 12, G: 2, M: 0 }
const act = Object.fromEntries(Object.entries(DUR).map(([c, d]) => [c, makeActivity('s1', { activityId: c, name: c, duration: d, calendarId: cal.id, activityType: c === 'M' ? 'milestone' : 'task' })])) as Record<string, Activity>
const rel = (p: string, s: string): Relationship => ({ id: `${p}${s}`, scheduleId: 's1', predecessorId: act[p].id, successorId: act[s].id, type: 'FS', lag: 0 })
const rels = [rel('A', 'B'), rel('B', 'M'), rel('D', 'C'), rel('G', 'C'), rel('C', 'M'), rel('E', 'B'), rel('F', 'M')]
const done = completeSchedule({ activities: Object.values(act), relationships: rels, calendars: [cal], defaultCalendarId: cal.id, projectStart: '2026-03-02', projectFinish: null, dataDate: '2026-03-02' })
const code = new Map(Object.values(act).map(a => [a.id, a.activityId]))
const links = flagLinks(rels, done.cpm!.linkFloat)

describe('float paths', () => {
  it('ranks the hand-worked network', () => {
    const paths = floatPaths(links, act.M.id).map(p => [p.path, p.relativeFloat, p.ids.map(i => code.get(i)).join('>'), p.joins && code.get(p.joins)])
    expect(paths).toEqual([
      [1, 0, 'A>B>M', null],
      [2, 1, 'D>C', 'M'],
      [3, 3, 'G', 'C'],
      [4, 7, 'E', 'B'],
      [5, 8, 'F', 'M'],
    ])
  })
  it('agrees with total float where one calendar and no constraint apply', () => {
    const tf = new Map(done.activities.map(a => [a.id, a.totalFloat]))
    for (const p of floatPaths(links, act.M.id)) for (const id of p.ids) expect(tf.get(id)).toBe(p.relativeFloat)
  })
  it('no activity is on two paths, and it stops at the number asked for', () => {
    const p = floatPaths(links, act.M.id)
    expect(new Set(p.flatMap(x => x.ids)).size).toBe(p.flatMap(x => x.ids).length)
    expect(floatPaths(links, act.M.id, 2)).toHaveLength(2)
    expect(floatPaths(links, act.A.id)).toEqual([]) // nothing leads into it
  })
})

describe('driving links', () => {
  const pairs = (l: { predecessorId: string; successorId: string }[]) => l.map(x => `${code.get(x.predecessorId)}${code.get(x.successorId)}`).sort()
  it('come from the engine, and a trace follows only them', () => {
    expect(pairs(links.filter(l => l.driving))).toEqual(['AB', 'BM', 'DC'])
    const c = drivingChain(links, act.M.id)
    expect([...c.ids].map(i => code.get(i)).sort()).toEqual(['A', 'B', 'M'])
    expect(pairs(c.links)).toEqual(['AB', 'BM'])
  })
  it('unknown is not "no": a link the engine did not measure has no flag', () => {
    expect(flagLinks(rels, null)[0]).toMatchObject({ freeFloat: null, driving: null })
  })
  it('Progress Override: a predecessor of started work does not drive it', () => {
    const lf = [{ from: act.A.id, to: act.B.id, type: 'FS' as const, lag: 0, freeFloat: -4 }]
    const inProgress = new Set([act.B.id])
    expect(flagLinks([rels[0]], lf, { progressMode: 'override', inProgress })[0].driving).toBe(false)
    expect(flagLinks([rels[0]], lf, { progressMode: 'retained', inProgress })[0].driving).toBe(true)
  })
  it.each(['sample.xer'])('the trace from the finish covers the Overview driving path (%s)', file => {
    const p = parseXER(fs.readFileSync(path.join(__dirname, '../parsers/__fixtures__', file), 'latin1'), 's1')
    const d = completeSchedule({ activities: p.activities, relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, projectFinish: p.projectFinish, dataDate: p.dataDate, mustFinishBy: p.mustFinishBy ?? null })
    const an = analyzeSchedule({ activities: d.activities, links: p.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: d.cpm, reportedFinish: null, mustFinishBy: p.mustFinishBy ?? null, dataDate: p.dataDate })
    const ids = an.drivingPath!.ids, held = new Set(an.drivingPath!.constraints.map(c => c.id))
    expect(ids.length).toBeGreaterThan(2)
    const l = flagLinks(p.relationships, d.cpm!.linkFloat)
    // Every step of the Overview's path is a driving link here, unless a constraint holds the activity it leads into.
    for (let i = 1; i < ids.length; i++) if (!held.has(ids[i])) expect(l.some(x => x.predecessorId === ids[i - 1] && x.successorId === ids[i] && x.driving)).toBe(true)
    if (!held.size) { const c = drivingChain(l, ids[ids.length - 1]); for (const id of ids) expect(c.ids.has(id)).toBe(true) }
  })
})
