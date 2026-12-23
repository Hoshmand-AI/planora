// One schedule, one calculation: every feature that recalculates an uploaded schedule must give the main
// calculation's dates, whatever progress mode, milestone kinds and calculation options the schedule has.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Activity, Relationship, Schedule } from '@/lib/db'
import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { scheduleToCpmInput } from '@/lib/analysis/dcma'
import { analyzeWindow, type WindowUpdate } from '@/lib/analysis/windows'
import { runTia, tiaInputsHash, type TiaNetwork } from '@/lib/analysis/tia'
import { buildNetwork } from '@/lib/standards/network'
import { completeSchedule } from './complete-schedule'
import { runCpm } from './cpm'
import { scheduleOptionsFrom } from './cpm-input'
import { analyzableFromDb } from './service'
import { runSra } from './sra'
import type { ProgressMode, ScheduleOptions, WorkCalendar } from './types'
import { uploadedToGenerated } from './uploaded'
import { applyScheduleEdits, validateEditChange } from './uploaded-edits'
import { evaluateNetwork, type NetworkInput } from './uploaded-recovery'
import { uploadedLevelingNetwork } from './leveling'

const cal: WorkCalendar = { id: 'c1', name: '4x10 shown as 8', workDays: [1, 2, 3, 4], hoursPerDay: 8, holidays: [], workTimes: [{ from: '07:00', to: '12:00' }, { from: '12:30', to: '17:30' }] }
const five: WorkCalendar = { id: 'c2', name: '5x8', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: ['2026-03-20'] }
const A = (id: string, hours: number, f: Partial<Activity> = {}): Activity => ({
  id, scheduleId: 's', activityId: id.toUpperCase(), name: `Work ${id}`, wbs: '', duration: hours / 8, remainingDuration: hours / 8, durationMinutes: hours * 60, remainingMinutes: hours * 60, percentComplete: 0,
  earlyStart: null, earlyFinish: null, lateStart: null, lateFinish: null, actualStart: null, actualFinish: null, baselineStart: null, baselineFinish: null,
  totalFloat: 0, freeFloat: 0, isCritical: false, status: 'not_started', activityType: 'task', calendarId: 'c2', constraintType: null, constraintDate: null, sourceId: null, ...f,
})
const R = (p: string, s: string, type: Relationship['type'] = 'FS', hours = 0): Relationship => ({ id: `${p}${s}${type}`, scheduleId: 's', predecessorId: p, successorId: s, type, lag: hours / 8, lagMinutes: hours * 60 })

// B started out of sequence: retained logic makes its remaining work wait for A, progress override does not.
// S is a start milestone after a full day (shown the next morning), D is done with no actual finish, E is suspended.
const activities = (): Activity[] => [
  A('d', 8, { status: 'complete', percentComplete: 100 }),
  A('a', 400, { status: 'in_progress', actualStart: '2026-03-02', remainingDuration: 30, remainingMinutes: 240 * 60 }),
  A('b', 80, { status: 'in_progress', actualStart: '2026-03-04', actualStartAt: '2026-03-04T13:00', remainingDuration: 5, remainingMinutes: 40 * 60, calendarId: 'c1' }),
  A('e', 40, { status: 'in_progress', actualStart: '2026-03-03', remainingDuration: 1, remainingMinutes: 8 * 60, resumeDate: '2026-03-16T08:00' }),
  A('s', 0, { activityType: 'milestone', milestoneKind: 'start' }),
  A('c', 36, { constraintType: 'SNET', constraintDate: '2026-03-10', constraint2Type: 'FNLT', constraint2Date: '2026-04-10' }),
  A('f', 0, { activityType: 'milestone', milestoneKind: 'finish' }),
]
const relationships = (): Relationship[] => [R('d', 'a'), R('a', 'b'), R('b', 's'), R('s', 'c', 'FS', 48), R('e', 'c', 'FF', -4), R('c', 'f')]
const MINUTE: ScheduleOptions = { timeUnit: 'minute', lagCalendar: '24h', dataDateAt: '2026-03-06T17:00' }

const cases: [string, ProgressMode, ScheduleOptions | null][] = [
  ['whole days, retained logic', 'retained', null], ['whole days, progress override', 'override', null],
  ['whole days, 24 hour lags', 'override', { lagCalendar: '24h' }],
  ['to the minute, retained logic', 'retained', MINUTE], ['to the minute, progress override', 'override', MINUTE],
]
function setup(progressMode: ProgressMode, options: ScheduleOptions | null) {
  const acts = activities(), rels = relationships()
  const base = { calendars: [five, cal], defaultCalendarId: 'c2', projectStart: '2026-03-02', dataDate: '2026-03-06' }
  const main = completeSchedule({ activities: acts, relationships: rels, ...base, projectFinish: null, progressMode, options })
  const analysis = analyzeSchedule({ activities: main.activities, links: [], cpm: main.cpm, reportedFinish: null, mustFinishBy: null }) as ScheduleAnalysis
  const schedule = { id: 's', name: 'P', version: 'Update 1', fileName: 'p.xer', uploadedAt: '2026-03-06T00:00:00Z', ...base, options, analysis } as unknown as Schedule
  const net: NetworkInput = { activities: acts, relationships: rels, ...base, mustFinishBy: null, progressMode, options }
  return { acts, rels, base, main, analysis, schedule, net }
}

describe.each(cases)('%s', (_, progressMode, options) => {
  const { acts, rels, base, main, analysis, schedule, net } = setup(progressMode, options)
  const times = main.cpm!.times
  it('the checks recalculate the same dates, float and path', () => {
    const s = analyzableFromDb(schedule, acts, rels)
    const check = runCpm(scheduleToCpmInput(s)!)
    expect(check.times).toEqual(times)
    expect(check.longestPath).toEqual(main.cpm!.longestPath)
    const standards = buildNetwork({ schedule: s } as Parameters<typeof buildNetwork>[0]).cpm()!
    expect(standards.times).toEqual(times)
  })
  it('a risk analysis with no uncertainty lands on the forecast finish', () => {
    const g = uploadedToGenerated(schedule, main.activities, rels, main.cpm, analysis, [], { assumeFinishOfCompleted: true })
    // Every open task gets the single duration it is scheduled on.
    const fixed = g.activities.filter(a => a.type === 'task' && !a.actualFinish).map(a => { const d = a.remaining ?? a.duration; return { activityId: a.id, optimistic: d, mostLikely: d, pessimistic: d } })
    const r = runSra(g, {}, null, { iterations: 10, inputs: { nameRules: true, milestones: [{ id: 'f', required: '2026-12-31', contract: true }], ranges: fixed } })
    expect([r.percentiles.p10, r.percentiles.p90, r.deterministic]).toEqual(Array(3).fill(main.cpm!.projectFinish))
    expect([r.milestones![0].deterministic, r.milestones![0].p50]).toEqual(Array(2).fill(times.f.earlyFinish))
  })
  it('what-ifs, leveling, time impact and windows start from the same finish', () => {
    expect(evaluateNetwork(net).finish).toBe(main.projectFinish)
    expect(uploadedLevelingNetwork(net, null).run(new Map())!.finish).toBe(main.projectFinish)
    const tia: TiaNetwork = { ...net, scheduleId: 's', scheduleName: 'P', version: '1' }
    const { result, before } = runTia(tia, { title: 'Late access', responsibility: 'owner', fragnet: { activities: [{ code: 'T1', name: 'Wait', duration: 5 }], relationships: [{ from: 'A', to: 'T1', type: 'FS', lag: 0 }, { from: 'T1', to: 'C', type: 'FS', lag: 0 }] } })
    expect(result.validation.errors).toEqual([])
    expect(before!.scheduledFinish).toBe(main.projectFinish)
    const update = (dataDate: string): WindowUpdate => ({ schedule: { ...schedule, ...base, dataDate }, activities: main.activities, relationships: rels, analysis })
    const w = analyzeWindow(update('2026-03-06'), update('2026-03-06'))
    // Windows measures the contract milestone.
    expect(w.before.finish).toBe(times.f.earlyFinish)
    expect(w.movement).toBe(0)
  })
})

it('progress override and the calculation options really change this schedule (or the tests above prove nothing)', () => {
  const finishes = cases.map(([, mode, o]) => setup(mode, o).main.projectFinish)
  expect(new Set(finishes).size).toBeGreaterThanOrEqual(4)
})

describe('windows and the project start time', () => {
  // The project starts at 08:00, an hour after the data date and the shift: 160 h run one hour into a 17th shift.
  const net = { calendars: [cal], defaultCalendarId: 'c1', projectStart: '2026-01-05', dataDate: '2026-01-05' }
  const options: ScheduleOptions = { timeUnit: 'minute', projectStartAt: '2026-01-05T08:00', dataDateAt: '2026-01-05T07:00' }
  const acts = [A('a', 160, { calendarId: 'c1' }), A('b', 160, { calendarId: 'c1' }), A('f', 0, { activityType: 'milestone', milestoneKind: 'finish', calendarId: 'c1' })]
  const rels = [R('a', 'b'), R('b', 'f')]
  const update = (o: ScheduleOptions, id: string): WindowUpdate => {
    const done = completeSchedule({ ...net, activities: acts, relationships: rels, projectFinish: null, options: o })
    return { schedule: { ...net, id, name: 'P', version: id, options: o }, activities: done.activities, relationships: rels, analysis: analyzeSchedule({ activities: done.activities, links: [], cpm: done.cpm, reportedFinish: null, mustFinishBy: null }) as ScheduleAnalysis }
  }
  it('a project start later in the day than the data date gives the main calculation’s finish', () => {
    const u = update(options, 'U1'), main = u.activities.find(x => x.id === 'f')!.earlyFinish
    expect(main).toBe('2026-03-02')
    const w = analyzeWindow(u, u)
    expect([w.before.finish, w.after.finish, w.movement]).toEqual([main, main, 0])
  })
  it('with two times on the same day, the earlier one counts, as with two dates', () => {
    const w = analyzeWindow(update(options, 'U1'), update({ ...options, projectStartAt: '2026-01-05T07:00' }, 'U2'))
    expect(w.after.finish).toBe('2026-02-26')
  })
})

describe('work marked complete without an actual finish', () => {
  const base = { calendars: [five], defaultCalendarId: 'c2', projectStart: '2026-01-05', projectFinish: null, dataDate: '2026-01-19', options: { timeUnit: 'minute', dataDateAt: '2026-01-19T08:00' } as ScheduleOptions }
  const done = (m: Partial<Activity>, lagHours = 120) => completeSchedule({ ...base, activities: [A('m', 0, { status: 'complete', earlyFinish: '2026-01-15', ...m }), A('t', 40)], relationships: [R('m', 't', 'FS', lagHours)] })
  it('a milestone with an actual start is done on that date, not on its planned one', () => {
    for (const milestoneKind of ['start', null] as const) {
      const r = done({ activityType: 'milestone', milestoneKind, actualStart: '2026-01-06', actualStartAt: '2026-01-06T08:00' })
      expect(r.cpm!.times.m.earlyFinish).toBe('2026-01-06')
      expect(r.projectFinish).toBe('2026-02-02')
    }
  })
  it('a milestone with neither date keeps the assumed finish', () => {
    expect(done({ activityType: 'milestone', milestoneKind: 'start' }).cpm!.times.m.earlyFinish).toBe('2026-01-15')
  })
  it('a task is never taken to finish before it started', () => {
    const t = done({ duration: 5, durationMinutes: 2400, actualStart: '2026-01-14', earlyFinish: '2026-01-09' }).cpm!.times.m
    expect([t.earlyStart, t.earlyFinish]).toEqual(['2026-01-14', '2026-01-14'])
  })
  it('windows takes the same finish for it as the main calculation', () => {
    const acts = [A('m', 40, { status: 'complete', actualStart: '2026-01-05', earlyFinish: '2026-01-09' }), A('t', 40)], rels = [R('m', 't', 'FS', 120)]
    const main = completeSchedule({ ...base, activities: acts, relationships: rels })
    const u: WindowUpdate = { schedule: { ...base, id: 'U', name: 'P', version: 'U' }, activities: main.activities, relationships: rels, analysis: analyzeSchedule({ activities: main.activities, links: [], cpm: main.cpm, reportedFinish: null, mustFinishBy: null }) as ScheduleAnalysis }
    expect(analyzeWindow(u, u).after.finish).toBe(main.projectFinish)
  })
})

it('a schedule stored before the options existed is calculated in whole days, exactly as before', () => {
  const old = activities().map(a => ({ ...a, durationMinutes: null, remainingMinutes: null, actualStartAt: null, resumeDate: null, constraint2Type: null, constraint2Date: null }))
  const input = { activities: old, relationships: relationships().map(r => ({ ...r, lagMinutes: null })), calendars: [five], defaultCalendarId: 'c2', projectStart: '2026-03-02', projectFinish: null, dataDate: '2026-03-06' }
  const done = completeSchedule(input)
  expect(completeSchedule({ ...input, options: null })).toEqual(done)
  expect(Object.keys(done.cpm!.times.c).sort()).toEqual(['critical', 'earlyFinish', 'earlyStart', 'freeFloat', 'lateFinish', 'lateStart', 'totalFloat'])
  expect(Number.isInteger(done.cpm!.times.c.totalFloat)).toBe(true)
})

describe('edits on a schedule that carries minutes', () => {
  const { net, main } = setup('retained', MINUTE)
  it('take part days and replace the file’s minutes', () => {
    const v = validateEditChange({ kind: 'duration', activityId: 'C', remaining: 2.5 }, net.activities, net.relationships)
    expect(v).toEqual({ change: { kind: 'duration', activityId: 'c', remaining: 2.5 } })
    const edited = applyScheduleEdits(net.activities, net.relationships, [{ id: '1', change: { kind: 'duration', activityId: 'c', remaining: 2.5 }, reason: 'r', by: 'u', at: '' }])
    const done = completeSchedule({ ...net, activities: edited.activities, relationships: edited.relationships, projectFinish: null })
    const minutes = (r: typeof done) => Date.parse(r.cpm!.times.c.earlyFinishAt! + 'Z') - Date.parse(r.cpm!.times.c.earlyStartAt! + 'Z')
    expect(minutes(done)).toBeLessThan(minutes(main))
    expect(edited.applied[0]).toMatchObject({ before: '4.5d', after: '2.5d' })
  })
  it('a new constraint date or lag does not keep the old time', () => {
    const e = applyScheduleEdits([{ ...net.activities[5], constraintAt: '2026-03-10T13:00' }, net.activities[4]], net.relationships.filter(r => r.successorId === 'c' && r.predecessorId === 's'), [
      { id: '1', change: { kind: 'constraint', activityId: 'c', constraint: { type: 'SNET', date: '2026-03-10' } }, reason: 'r', by: 'u', at: '' },
      { id: '2', change: { kind: 'link_set', predecessorId: 's', successorId: 'c', type: 'FS', lag: 1 }, reason: 'r', by: 'u', at: '' },
    ])
    expect(e.activities[0].constraintAt).toBeNull()
    expect(e.relationships[0]).toMatchObject({ lag: 1, lagMinutes: null })
  })
})

it('the time impact fingerprint covers the exact values, and is unchanged for a schedule without them', () => {
  const { net } = setup('retained', MINUTE)
  const tia: TiaNetwork = { ...net, scheduleId: 's', scheduleName: 'P', version: '1' }
  const event = { fragnet: { activities: [], relationships: [] } }
  const hash = tiaInputsHash(tia, event)
  expect(tiaInputsHash({ ...tia, options: { ...MINUTE, lagCalendar: 'successor' } }, event)).not.toBe(hash)
  expect(tiaInputsHash({ ...tia, activities: tia.activities.map(a => (a.id === 'c' ? { ...a, durationMinutes: 1 } : a)) }, event)).not.toBe(hash)
  const bare = { ...tia, options: undefined, activities: tia.activities.map(a => Object.fromEntries(Object.entries(a).filter(([k]) => !/Minutes|At$|constraint2|resume/.test(k))) as unknown as Activity), relationships: tia.relationships.map(({ lagMinutes: _, ...r }) => r) }
  const nulled = { ...bare, options: null, activities: bare.activities.map(a => ({ ...a, durationMinutes: null, constraintAt: null })), relationships: bare.relationships.map(r => ({ ...r, lagMinutes: null, lagCalendar: null })) }
  expect(tiaInputsHash(nulled, event)).toBe(tiaInputsHash(bare, event))
})

it('stored options are read field by field', () => {
  expect(scheduleOptionsFrom(null)).toBeNull()
  expect(scheduleOptionsFrom({ timeUnit: 'second', lagCalendar: 'moon', criticalRule: { kind: 'float' }, dataDateAt: '2026-03-06' })).toBeNull()
  const full = { timeUnit: 'minute', lagCalendar: '24h', criticalRule: { kind: 'float', maxHours: 16 }, dataDateAt: '2026-03-06T17:00' }
  expect(scheduleOptionsFrom({ ...full, other: 1 })).toEqual(full)
  expect(scheduleOptionsFrom({ criticalRule: { kind: 'longest_path', maxHours: 3 } })).toEqual({ criticalRule: { kind: 'longest_path' } })
})

describe('no caller builds its own calculation', () => {
  const src = path.join(__dirname, '../..')
  const files: string[] = []
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = path.join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p) } }
  walk(src)
  const calls = (name: string) => files.flatMap(f => {
    const text = readFileSync(f, 'utf8'), out: { file: string; args: string }[] = []
    for (let i = text.indexOf(`${name}(`); i >= 0; i = text.indexOf(`${name}(`, i + 1)) {
      if (/function $/.test(text.slice(0, i)) || /[\w.]$/.test(text.slice(0, i))) continue
      let depth = 0, j = i + name.length
      do { if (text[j] === '(') depth++; if (text[j] === ')') depth--; j++ } while (depth && j < text.length)
      out.push({ file: path.relative(src, f), args: text.slice(i, j) })
    }
    return out
  })
  it('runCpm on an uploaded schedule takes its input from cpm-input.ts', () => {
    // Plans built in RunF9 have no file options: whole days, no progress.
    const plans = new Set(['lib/planning/generator.ts', 'lib/planning/overrides.ts', 'lib/planning/evaluation.ts'])
    const own = calls('runCpm').filter(c => !plans.has(c.file.split(path.sep).join('/')) && !/^runCpm\((inp|bumped)\)$|buildCpmInput\(|generatedCpmInput\(|\.\.\.(base|inp),/.test(c.args))
    expect(own).toEqual([])
  })
  it('every recalculation passes the schedule’s progress mode and options', () => {
    const all = calls('completeSchedule')
    expect(all.length).toBeGreaterThanOrEqual(6)
    expect(all.filter(c => !/progressMode/.test(c.args) || !/\boptions\b/.test(c.args)).map(c => c.file)).toEqual([])
  })
})
