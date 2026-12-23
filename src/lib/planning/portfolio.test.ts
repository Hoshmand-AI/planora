import { ANALYSIS_ENGINE } from '@/lib/analysis/schedule-analysis'
import { describe, expect, it } from 'vitest'
import type { Plan, Schedule } from '@/lib/db'
import type { Answer, AnswerValue } from './types'
import { generateSchedule } from './generator'
import { DC_SAMPLE_KEY } from './sample-key'
import { recoveryPlan } from './recovery'
import { buildPortfolio, latestUpdates, planRow, scheduleRow } from './portfolio'
import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'

const k = (value: AnswerValue): Answer => ({ status: 'known', value, answeredAt: '2026-01-01T00:00:00Z' })
const answers = (): Record<string, Answer> => ({
  'project.type': k('data_center'), 'project.state': k('VA'), 'project.scope': k('new_construction'), 'project.gross_sqft': k(200000),
  'project.stories': k(2), 'project.target_start': k('2026-11-02'), 'design.drawings': k(true), 'design.percent': k(60), 'project.federal': k(false),
})
const plan = (over: Partial<Plan> = {}): Plan => ({
  id: 'p1', orgId: 'o', userId: 'u', name: 'Data hall', answers: answers(), extraQuestions: [], generated: null, reviews: [], audit: [], decisions: {},
  scheduleId: null, createdAt: '2026-10-01', updatedAt: '2026-10-01T00:00:00Z', version: 1, ...over,
})
const sched = (over: Partial<Schedule> = {}): Schedule => ({
  id: 's1', userId: 'u', orgId: 'o', name: 'Clinic', version: 'v3', sourceType: 'p6_xer', fileName: 'c.xer', uploadedAt: '2026-09-01T00:00:00Z',
  activityCount: 100, relationshipCount: 120, projectStart: '2026-01-05', projectFinish: '2027-06-30', dataDate: '2026-09-01', varianceDays: 0,
  criticalCount: 10, percentComplete: 40, calendars: [], defaultCalendarId: null, warnings: [], planId: null, projectType: null, region: null, grossSqft: null, ...over,
})
const analysis = (over: Partial<ScheduleAnalysis> = {}): ScheduleAnalysis => ({
  // As stored by this version: one from an earlier version shows no status until it is brought up to date (below).
  version: 1, engine: ANALYSIS_ENGINE, progressMode: 'retained', forecastFinish: '2027-06-30', reportedFinish: null, mustFinishBy: null, finishMilestone: null,
  varianceDays: 0, varianceBasis: 'FM Finish: forecast vs baseline', minFloat: 0, negativeFloatCount: 0, violations: [], longestPath: [],
  status: 'on_track', statusReasons: [], recalc: null, ...over,
})
const TODAY = '2026-10-04'

describe('portfolio', () => {
  it('shows no date or status of an upload an earlier version stored, only that it is being updated', () => {
    const old = analysis({ engine: undefined, status: 'at_risk', varianceDays: 30, statusReasons: ['Forecast finish is 30 calendar days behind baseline.'] })
    const p = buildPortfolio([], [sched({ analysis: old, varianceDays: 30 })], TODAY)
    expect(p.rows[0]).toMatchObject({ updating: true, status: 'not_started', finish: null, gapDays: null, critical: null, alerts: [{ code: 'updating', severity: 'info' }] })
    expect(p.totals).toMatchObject({ atRisk: 0, alerts: 0 })
  })
  it('an old upload that is never processed here says so instead of updating for good', () => {
    const p = buildPortfolio([], [sched({ analysis: analysis({ engine: undefined, status: 'at_risk' }), varianceDays: 30 })], TODAY, {}, new Set(['s1']))
    expect(p.rows[0]).toMatchObject({ notProcessed: true, status: 'not_started', finish: null, gapDays: null, critical: null, alerts: [{ code: 'not_processed', severity: 'info' }] })
    expect(p.rows[0].updating).toBeUndefined()
  })
  it('tags RunF9\'s own samples, by project ID and not by a name someone typed', () => {
    expect(scheduleRow(sched({ projectKey: DC_SAMPLE_KEY }), TODAY).sample).toBe(true)
    expect(scheduleRow(sched({ projectKey: 'sample tower', name: 'Sample: Tower' }), TODAY).sample).toBeUndefined()
  })

  it('flags a plan that finishes after its required date as at risk', () => {
    const a = { ...answers(), 'project.required_finish': k('2028-06-30') }
    const g = generateSchedule({ answers: a, today: '2026-09-30' })
    const r = planRow(plan({ answers: a, generated: g }), TODAY)
    expect(r.status).toBe('at_risk')
    expect(r.gapDays).toBeGreaterThan(0)
    expect(r.alerts.map(x => x.code)).toEqual(expect.arrayContaining(['late', 'review_none', 'unpublished']))
    expect(r.alerts.find(x => x.code === 'late')!.text).toMatch(/06\/30\/2028/)
  })
  it('points to recovery options only when the plan has them, not for a date entered on the Overview alone', () => {
    const a = { ...answers(), 'project.required_finish': k('2028-06-30') }
    const own = planRow(plan({ answers: a, generated: generateSchedule({ answers: a, today: '2026-09-30' }) }), TODAY)
    expect(own.alerts.find(x => x.code === 'late')!.text).toMatch(/Recovery options are on the plan\.$/)
    const g = generateSchedule({ answers: answers(), today: '2026-09-30' })
    const entered = planRow(plan({ generated: g, scheduleId: 's1' }), TODAY, {}, sched({ sourceType: 'generated', planId: 'p1', requiredFinish: '2027-01-01' }))
    expect(recoveryPlan(g, answers(), null)).toBeNull()
    const late = entered.alerts.find(x => x.code === 'late')!.text
    expect(late).toContain('after the required 01/01/2027.')
    expect(late).not.toMatch(/recovery/i)
  })
  it('reads Postgres-style timestamps for staleness', () => {
    const fresh = planRow(plan({ updatedAt: 'Sun Oct 04 2026 07:00:00 GMT+0000 (Coordinated Universal Time)' }), TODAY)
    expect(fresh.alerts.map(x => x.code)).not.toContain('stale')
    expect(fresh.updatedAt).toBe('2026-10-04T07:00:00.000Z')
  })
  it('shows a plan still in the interview, and stale plans', () => {
    const r = planRow(plan({ updatedAt: '2026-08-01T00:00:00Z' }), TODAY)
    expect(r.status).toBe('not_started')
    expect(r.alerts.map(x => x.code)).toEqual(expect.arrayContaining(['not_generated', 'stale']))
  })
  it('takes status, variance and reasons from the stored analysis, not its own computation', () => {
    expect(scheduleRow(sched({ analysis: analysis() }), TODAY).status).toBe('on_track')
    const behind = scheduleRow(sched({ analysis: analysis({ varianceDays: 5, status: 'attention', statusReasons: ['Forecast finish is 5 calendar days behind baseline.'] }) }), TODAY)
    expect(behind).toMatchObject({ status: 'attention', gapDays: 5 })
    expect(behind.alerts[0]).toMatchObject({ code: 'behind', severity: 'warning' })
    // A legacy variance column (e.g. against one baselined activity) is ignored when the analysis has none.
    const noBaseline = scheduleRow(sched({ varianceDays: 116, analysis: analysis({ varianceDays: null, varianceBasis: 'Only 1 of 100 activities carry baseline dates, so a project variance would be misleading.' }) }), TODAY)
    expect(noBaseline).toMatchObject({ status: 'on_track', gapDays: null })
    expect(noBaseline.alerts.map(a => a.code)).not.toContain('behind')
    expect(noBaseline.varianceBasis).toMatch(/Only 1 of 100/)
    const passed = scheduleRow(sched({ analysis: analysis({ status: 'at_risk', statusReasons: ['Forecast finish 2026-09-01 has already passed.'] }) }), TODAY)
    expect(passed.status).toBe('at_risk')
    expect(passed.alerts[0]).toMatchObject({ code: 'finish_passed', severity: 'error', text: 'Forecast finish 09/01/2026 has already passed.' })
    expect(scheduleRow(sched({ analysis: analysis({ status: 'complete' }), percentComplete: 100 }), TODAY).status).toBe('complete')
  })
  it('a typed date on the driving path is a warning; only an overruled mandatory date is an error', () => {
    const alert = (reason: string) => { const a = scheduleRow(sched({ analysis: analysis({ status: 'attention', statusReasons: [reason] }) }), TODAY).alerts[0]; return [a.severity, a.code] }
    expect(alert('The driving path starts at A, which carries a Start On or After constraint 02/01/2027: a typed date, not logic, may be driving the finish.')).toEqual(['warning', 'analysis'])
    expect(alert('The driving path is traced through B, whose Finish On constraint 02/01/2027 holds it later than logic; the longest path stops there in P6.')).toEqual(['warning', 'analysis'])
    expect(alert('2 mandatory constraints overrule logic (up to 5 work days).')).toEqual(['error', 'constraint_overrules_logic'])
    expect(alert('1 mandatory constraint overrules logic (up to 5 work days).')).toEqual(['error', 'constraint_overrules_logic'])
    expect(alert('M Finish: logic-driven finish 03/01/2027; scheduled finish 02/01/2027, held by the Mandatory Finish 02/01/2027 on the milestone itself.')).toEqual(['error', 'constraint_overrules_logic'])
  })
  it('two workspaces that hold the same Project ID are two projects', () => {
    const at = (id: string, workspaceId: string | null) => sched({ id, projectKey: 't', workspaceId })
    expect(latestUpdates([at('a', 'w1'), at('b', 'w2'), at('c', null), at('d', 'w1')]).map(x => x.updates)).toEqual([2, 1, 1])
  })
  it('flags overdue status updates without changing the analysis status, and marks unanalyzed uploads', () => {
    const stale = scheduleRow(sched({ dataDate: '2026-06-01', analysis: analysis() }), TODAY)
    expect(stale.status).toBe('on_track')
    expect(stale.alerts[0].code).toBe('stale_status')
    expect(scheduleRow(sched({ dataDate: '2026-06-01', percentComplete: 100, analysis: analysis({ status: 'complete' }) }), TODAY).alerts).toEqual([])
    const legacy = scheduleRow(sched({ varianceDays: 186 }), TODAY)
    expect(legacy).toMatchObject({ status: 'not_started', gapDays: null })
    expect(legacy.alerts.map(a => a.code)).toEqual(['not_analyzed'])
  })
  it('shows only the latest update of each project, with the update count', () => {
    const series = [
      sched({ id: 'u1', projectKey: 'clinic', dataDate: '2026-06-01', uploadedAt: '2026-06-02T00:00:00Z', analysis: analysis({ status: 'at_risk', statusReasons: ['Forecast finish 2026-05-01 has already passed.'] }) }),
      sched({ id: 'u3', projectKey: 'clinic', dataDate: '2026-09-01', uploadedAt: '2026-09-01T00:00:00Z', analysis: analysis() }),
      sched({ id: 'u3b', projectKey: 'clinic', dataDate: '2026-09-01', uploadedAt: '2026-09-03T00:00:00Z', analysis: analysis() }),
      sched({ id: 'u2', projectKey: 'clinic', dataDate: '2026-08-01', uploadedAt: '2026-09-05T00:00:00Z', analysis: analysis() }),
      sched({ id: 'solo1', projectKey: null, analysis: analysis() }),
      sched({ id: 'solo2', projectKey: null, analysis: analysis() }),
    ]
    expect(latestUpdates(series).map(x => [x.schedule.id, x.updates])).toEqual([['solo1', 1], ['solo2', 1], ['u3b', 4]])
    const p = buildPortfolio([], series, TODAY)
    expect(p.rows.map(r => r.id).sort()).toEqual(['solo1', 'solo2', 'u3b'])
    expect(p.rows.find(r => r.id === 'u3b')).toMatchObject({ updates: 4, href: '/dashboard/project?schedule=u3b', title: expect.any(String), source: 'uploaded', status: 'on_track' })
    expect(p.totals).toMatchObject({ projects: 3, atRisk: 0 })
  })
  it('orders the most urgent first, skips published copies and totals the alerts', () => {
    const p = buildPortfolio([plan()], [
      sched({ id: 'ok', analysis: analysis() }),
      sched({ id: 'bad', analysis: analysis({ varianceDays: 30, status: 'at_risk', statusReasons: ['Forecast finish is 30 calendar days behind baseline.'] }) }),
      sched({ id: 'gen', sourceType: 'generated' }),
    ], TODAY)
    expect(p.rows.map(r => r.id)).toEqual(['bad', 'ok', 'p1'])
    expect(p.totals).toMatchObject({ projects: 3, atRisk: 1, onTrack: 1, attention: 0 })
    expect(p.totals.alerts).toBe(1)
  })
  it('gives every project an ID, who added it and when, from its first upload', () => {
    const names = { u: 'Pat Program', u2: 'Bo Other' }
    const series = [
      sched({ id: 'aa11bb22-x', projectKey: 'ns-2026', name: 'North School', version: 'Baseline', uploadedAt: '2026-06-01T10:00:00Z', dataDate: '2026-06-01', userId: 'u2' }),
      sched({ id: 'u2', projectKey: 'ns-2026', name: 'North School', version: 'Update 1', uploadedAt: '2026-09-01T10:00:00Z', dataDate: '2026-09-01', analysis: analysis({ mustFinishBy: '2027-08-01' }) }),
      sched({ id: 'cc33dd44-y', projectKey: 'east clinic', name: 'East Clinic', userId: 'gone' }),
    ]
    const rows = buildPortfolio([plan({ id: 'ee55ff66-z', scheduleId: 'pub1' }), plan({ id: 'p2' })], series, TODAY, names).rows
    const by = (t: string) => rows.find(r => r.title === t)!
    // The file's own project ID, the first uploader and the first upload day; the latest update is what the row shows.
    expect(by('North School')).toMatchObject({ id: 'u2', projectId: 'NS-2026', addedBy: 'Bo Other', addedAt: '2026-06-01T10:00:00.000Z', scheduleId: 'u2', required: '2027-08-01' })
    // A series keyed by its name has no ID of its own: RunF9 assigns one. A member who left is not named.
    expect(by('East Clinic')).toMatchObject({ projectId: 'RF-CC33DD', addedBy: null, scheduleId: 'cc33dd44-y' })
    const plans = rows.filter(r => r.kind === 'plan')
    expect(plans.find(r => r.id === 'ee55ff66-z')).toMatchObject({ projectId: 'RF-EE55FF', addedBy: 'Pat Program', addedAt: '2026-10-01T00:00:00.000Z', scheduleId: 'pub1' })
    // A plan with no published schedule cannot be put on a master schedule.
    expect(plans.find(r => r.id === 'p2')!.scheduleId).toBeNull()
  })
  it('a project kept apart from another with the same P6 ID shows the ID in its file, without what RunF9 added to the key', () => {
    const id = (over: Partial<Schedule>) => scheduleRow(sched(over), TODAY).projectId
    expect(id({ name: 'Harbor Towers', projectCode: 'HTM-BL', projectKey: 'htm-bl#7396a51895b3' })).toBe('HTM-BL')
    expect(id({ name: 'Harbor Towers', projectCode: 'HTM-BL', projectKey: 'htm-bl#7396a51895b3-2' })).toBe('HTM-BL')
    expect(id({ name: 'Harbor Towers', projectCode: null, projectKey: 'htm-bl#7396a51895b3' })).toBe('HTM-BL')
    // A Project ID that has a "#" of its own keeps it.
    expect(id({ name: 'Harbor Towers', projectCode: 'HTM#2', projectKey: 'htm#2' })).toBe('HTM#2')
    expect(id({ name: 'Harbor Towers', projectCode: 'HTM#7396a51895b3', projectKey: 'htm#7396a51895b3' })).toBe('HTM#7396a51895b3')
  })
})
