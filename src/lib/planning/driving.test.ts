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
import type { WorkCalendar } from './types'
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
  it('a part-day lag in a whole-day schedule still finds its link', () => {
    const three = [rel('A', 'B'), { ...rel('B', 'M'), lag: 2.5 }]
    const d = completeSchedule({ activities: [act.A, act.B, act.M], relationships: three, calendars: [cal], defaultCalendarId: cal.id, projectStart: '2026-03-02', projectFinish: null, dataDate: '2026-03-02' })
    const flagged = flagLinks(three, d.cpm!.linkFloat)
    expect(flagged[1]).toMatchObject({ lag: 2.5, driving: true, gap: 0 })
    expect(floatPaths(flagged, act.M.id)[0].ids).toEqual([act.A.id, act.B.id, act.M.id])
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
    const lf = [{ from: act.A.id, to: act.B.id, type: 'FS' as const, lag: 0, freeFloat: -4, driving: true, gap: 0, order: 0 }]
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

// Free float is counted on the predecessor's calendar, so across calendars it says nothing about driving: a 7-day
// predecessor finishing on Friday has Saturday and Sunday "free" before the Monday start it alone sets.
describe('mixed calendars', () => {
  const seven = { ...defaultCalendar(), id: 'cal-7', name: '7-day', workDays: [0, 1, 2, 3, 4, 5, 6] as WorkCalendar['workDays'] }
  type N = { d: number; cal?: 7; ms?: boolean; k?: [string, string] }
  const net = (nodes: Record<string, N>, links: [string, string, Relationship['type']?, number?][]) => {
    const a = Object.fromEntries(Object.entries(nodes).map(([c, n]) => [c, makeActivity('m1', { activityId: c, name: c, duration: n.d, calendarId: n.cal ? seven.id : cal.id, activityType: n.ms ? 'milestone' : 'task', ...(n.k ? { constraintType: n.k[0], constraintDate: n.k[1] } : {}) })])) as Record<string, Activity>
    const r: Relationship[] = links.map(([p, s, type = 'FS', lag = 0]) => ({ id: `${p}>${s}`, scheduleId: 'm1', predecessorId: a[p].id, successorId: a[s].id, type, lag }))
    const d = completeSchedule({ activities: Object.values(a), relationships: r, calendars: [cal, seven], defaultCalendarId: cal.id, projectStart: '2026-03-02', projectFinish: null, dataDate: '2026-03-02' })
    const an = analyzeSchedule({ activities: d.activities, links: r.map(x => ({ from: x.predecessorId, to: x.successorId })), cpm: d.cpm, reportedFinish: null, mustFinishBy: null, dataDate: '2026-03-02' })
    const names = new Map(Object.values(a).map(x => [x.id, x.activityId]))
    const l = flagLinks(r, d.cpm!.linkFloat)
    return { a, d, an, l, name: (id: string) => names.get(id)!, link: (p: string, s: string) => l.find(x => x.predecessorId === a[p].id && x.successorId === a[s].id)!, start: (c: string) => d.cpm!.times[a[c].id].earlyStart }
  }
  it.each([5, 6, 7])('a 7-day predecessor of %i days (finishing Fri, Sat or Sun) drives the 5-day successor on Monday', days => {
    const n = net({ A: { d: days, cal: 7 }, B: { d: 3 } }, [['A', 'B']])
    expect(n.start('B')).toBe('2026-03-09')
    expect(n.link('A', 'B')).toMatchObject({ driving: true, gap: 0, freeFloat: 7 - days })
    expect([...drivingChain(n.l, n.a.B.id).ids].map(n.name).sort()).toEqual(['A', 'B'])
    expect(floatPaths(n.l, n.a.B.id).map(p => p.ids.map(n.name))).toEqual([['A', 'B']])
  })
  it('the reverse: no free float on a 5-day calendar, and yet the link does not drive', () => {
    // A (5-day) finishes Fri 03/06. C (7-day) finishes Sun 03/08 and sets D (7-day) to Mon 03/09; A alone would give Sat 03/07.
    const n = net({ A: { d: 5 }, C: { d: 7, cal: 7 }, D: { d: 3, cal: 7 } }, [['A', 'D'], ['C', 'D']])
    expect(n.start('D')).toBe('2026-03-09')
    expect(n.link('A', 'D')).toMatchObject({ freeFloat: 0, driving: false, gap: 2 })
    expect(floatPaths(n.l, n.a.D.id).map(p => [p.relativeFloat, p.ids.map(n.name).join('>')])).toEqual([[0, 'C>D'], [2, 'A']])
  })
  it('a milestone, and FF and SS links with lag, are judged on the successor calendar too', () => {
    const n = net({ A: { d: 6, cal: 7 }, M: { d: 0, ms: true }, S: { d: 4 }, F: { d: 1 } }, [['A', 'M'], ['A', 'S', 'SS', 5], ['A', 'F', 'FF', 1]])
    for (const s of ['M', 'S', 'F']) expect(n.link('A', s).driving, s).toBe(true)
  })
  it('a constraint that sets the date leaves no driving link into it', () => {
    const n = net({ A: { d: 5, cal: 7 }, B: { d: 3, k: ['SNET', '2026-03-16'] }, C: { d: 5, cal: 7 }, E: { d: 3, k: ['MSO', '2026-03-04'] } }, [['A', 'B'], ['C', 'E']])
    expect(n.link('A', 'B')).toMatchObject({ driving: false, gap: 5 })
    expect(n.link('C', 'E')).toMatchObject({ driving: false, gap: 0 }) // overrun: the mandatory start sets the date
  })
  it('path 1 into the last activity is the longest path and the Overview driving path', () => {
    // Procurement and cure run 7 days, field work 5; several joins, two of them ties.
    const n = net({
      A: { d: 5, cal: 7 }, B: { d: 12, cal: 7 }, C: { d: 4 }, D: { d: 6, cal: 7 }, E: { d: 3 }, F: { d: 9 }, G: { d: 13, cal: 7 }, H: { d: 5 }, J: { d: 5 }, M: { d: 0, ms: true },
    }, [['A', 'C'], ['B', 'E'], ['C', 'D'], ['D', 'E'], ['A', 'F'], ['F', 'H'], ['E', 'G'], ['G', 'H'], ['G', 'J'], ['H', 'M'], ['J', 'M']])
    const last = n.an.drivingPath!.ids[n.an.drivingPath!.ids.length - 1]
    const paths = floatPaths(n.l, last)
    expect(n.an.drivingPath!.constraints).toEqual([])
    expect(n.an.drivingPath!.ids.length).toBeGreaterThan(4)
    expect(n.an.drivingPath!.ids.some((id, i, all) => i > 0 && (n.l.find(x => x.predecessorId === all[i - 1] && x.successorId === id)!.freeFloat ?? 0) > 0)).toBe(true) // the old test would have cut it
    expect(paths[0].ids.map(n.name)).toEqual(n.an.drivingPath!.ids.map(n.name))
    expect(paths[0].ids).toEqual(n.d.cpm!.longestPath)
    for (const id of paths[0].ids) expect(drivingChain(n.l, last).ids.has(id)).toBe(true)
  })
  it('every open activity that starts after the data date has a driving link, unless a constraint holds it', () => {
    // A deterministic network of 300 activities on two calendars, with every link type and lag.
    let seed = 7
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const nodes: Record<string, N> = {}, links: [string, string, Relationship['type'], number][] = []
    for (let i = 0; i < 300; i++) {
      nodes[`N${i}`] = rnd(12) === 0 ? { d: 0, ms: true } : { d: 1 + rnd(12), ...(rnd(2) ? { cal: 7 as const } : {}) }
      if (i) for (let k = 0; k < 1 + rnd(3); k++) { const p = rnd(i), t = (['FS', 'FS', 'FS', 'SS', 'FF'] as const)[rnd(5)]; if (!links.some(l => l[0] === `N${p}` && l[1] === `N${i}`)) links.push([`N${p}`, `N${i}`, t, rnd(4) ? 0 : rnd(5)]) }
    }
    const n = net(nodes, links)
    const undriven = Object.keys(nodes).filter(c => n.start(c) > '2026-03-02' && !n.l.some(l => l.successorId === n.a[c].id && l.driving))
    expect(undriven).toEqual([])
    const last = n.d.cpm!.longestPath[n.d.cpm!.longestPath.length - 1]
    expect(floatPaths(n.l, last)[0].ids).toEqual(n.d.cpm!.longestPath)
  })
})
