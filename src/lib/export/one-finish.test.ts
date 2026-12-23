// One finish for a job with two towers, a project milestone and closeout after it: every report, export, option and check
// names the same activities with the same dates, and counts the days late from the date the required one applies to.
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import type { Activity, Relationship, Schedule } from '@/lib/db'
import { makeActivity } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { defaultCalendar } from '@/lib/planning/calendar'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { finishPosition } from '@/lib/analysis/finish-position'
import { pickFinishCandidate, type FinishCandidate } from '@/lib/analysis/finish-milestone'
import { runDcma } from '@/lib/analysis/dcma'
import { analyzableFromDb } from '@/lib/planning/service'
import { comparePair, type LoadedUpdate } from '@/lib/planning/compare-service'
import { contractTarget, trackedMilestones } from '@/lib/planning/contract-target'
import { evaluateNetwork, uploadedRecoveryOptions, type NetworkInput } from '@/lib/planning/uploaded-recovery'
import { exportComparisonXlsx } from './analysis-xlsx'
import { uploadFacts } from './upload-gantt'
import { packageCover } from './update-narrative'
import { buildReport } from './reports'
import type { Provenance } from './provenance'

const cal = defaultCalendar()
const DD = '2026-03-02'
const PROV = { sources: [], release: 'test', settings: [], generatedAt: '2026-03-02T00:00:00.000Z' } as unknown as Provenance
type Over = { a?: number; b?: number; required?: string; entered?: string; extra?: number }
/** Tower A (10 wd) and Tower B (20 wd) -> Project Substantial Completion -> punch list (15 wd) -> Final Completion. */
function job(id: string, o: Over = {}): LoadedUpdate & { net: NetworkInput } {
  const act = (code: string, name: string, duration = 0, f: Partial<Activity> = {}) => makeActivity(id, {
    activityId: code, name, duration, remainingDuration: duration, calendarId: cal.id, activityType: duration ? 'task' : 'milestone', ...(duration ? {} : { milestoneKind: 'finish' as const }), ...f })
  const list = [
    act('A-10', 'Structure Tower A', o.a ?? 10, { status: 'in_progress', actualStart: '2026-02-23', percentComplete: 20 }), act('A-90', 'Substantial Completion - Tower A'),
    act('B-10', 'Structure Tower B', o.b ?? 20), act('B-90', 'Substantial Completion - Tower B'),
    act('MS-90', 'Project Substantial Completion'), act('PL-10', 'Punch List', 15), act('MS-99', 'Final Completion'),
    ...Array.from({ length: o.extra ?? 0 }, (_, i) => act(`X-${i + 1}`, `Paint room ${i + 1}`, 5)),
  ]
  const by = new Map(list.map(a => [a.activityId, a.id]))
  const relationships: Relationship[] = [['A-10', 'A-90'], ['B-10', 'B-90'], ['A-90', 'MS-90'], ['B-90', 'MS-90'], ['MS-90', 'PL-10'], ['PL-10', 'MS-99'], ...list.filter(a => a.activityId.startsWith('X')).map(a => [a.activityId, 'MS-90'])]
    .map(([p, s], i) => ({ id: `${id}-${i}`, scheduleId: id, predecessorId: by.get(p)!, successorId: by.get(s)!, type: 'FS' as const, lag: 0 }))
  const mustFinishBy = o.required ?? null
  const done = completeSchedule({ activities: list, relationships, calendars: [cal], defaultCalendarId: cal.id, projectStart: '2026-02-23', projectFinish: null, dataDate: DD, mustFinishBy })
  const analysis = analyzeSchedule({ activities: done.activities, links: relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy, enteredRequired: o.entered ?? null, dataDate: DD })
  const schedule = { id, name: 'Towers', version: id, dataDate: DD, projectStart: '2026-02-23', projectFinish: null, calendars: [cal], defaultCalendarId: cal.id, sourceType: 'p6_xer', projectKey: 'T', analysis, requiredFinish: o.entered ?? null, warnings: [] } as unknown as Schedule
  const net: NetworkInput = { activities: done.activities, relationships, calendars: [cal], defaultCalendarId: cal.id, projectStart: '2026-02-23', dataDate: DD, mustFinishBy, progressMode: 'retained', contract: contractTarget(analysis) }
  return { schedule, activities: done.activities, fileActivities: done.activities, relationships, cpm: done.cpm, analysis, net } as unknown as LoadedUpdate & { net: NetworkInput }
}
const report = (j: ReturnType<typeof job>, type: Parameters<typeof buildReport>[0]) =>
  buildReport(type, { schedule: j.schedule, activities: j.activities, relationships: j.relationships, analysis: j.analysis, dcma: runDcma(analyzableFromDb(j.schedule, j.activities, j.relationships)), linkFloat: j.cpm?.linkFloat ?? null })

// Project Substantial Completion Fri 03/27/2026, Final Completion Fri 04/17/2026; the file requires 04/10/2026.
const late = job('U3', { required: '2026-04-10' })
const SC = 'Project Substantial Completion (MS-90)', FC = 'Final Completion (MS-99)'

describe('which completion milestone is measured', () => {
  it('the project milestone after both towers, whichever tower is later, and the same one from update to update', () => {
    expect([job('U1').analysis, job('U2', { a: 40 }).analysis].map(a => a.finishMilestone?.code)).toEqual(['MS-90', 'MS-90'])
  })
  it('CPLI is measured on the same one', () => {
    const j = job('U2', { a: 40, required: '2026-04-10' })
    expect(runDcma(analyzableFromDb(j.schedule, j.activities, j.relationships)).checks.find(c => c.id === 13)!.explanation).toMatch(/^MS-90 Project Substantial Completion .*the project's required finish 04\/10\/2026 \(Must Finish By\)/)
  })
  const c = (code: string, name: string, f: Partial<FinishCandidate> = {}): FinishCandidate => ({ id: code, code, name, isMilestone: true, milestoneKind: 'finish', hasSuccessor: true, finish: '2026-06-30', ...f })
  it('ties: the logic first, then the name; a higher score and a choice always win', () => {
    const towers = [c('A', 'Substantial Completion - Tower A'), c('B', 'Substantial Completion - Tower B')]
    const all = [...towers, c('P', 'Substantial Completion of the Work')]
    const links = [{ from: 'A', to: 'x' }, { from: 'x', to: 'P' }, { from: 'B', to: 'P' }, { from: 'P', to: 'F' }]
    expect(pickFinishCandidate(all, null, links)?.pick.code).toBe('P')
    expect(pickFinishCandidate([...towers, c('P', 'Project Substantial Completion', { finish: '2026-01-01' })])?.pick.code).toBe('P')
    expect(pickFinishCandidate([...towers, c('P', 'Project Substantial Completion - Phase 2', { finish: '2026-01-01' })])?.pick.code).toBe('A')
    // Final Completion follows them all, and scores less: being downstream decides ties only.
    expect(pickFinishCandidate([...all, c('F', 'Final Completion', { hasSuccessor: false })], null, links)?.pick.code).toBe('P')
    expect(pickFinishCandidate(all, 'A', links)).toMatchObject({ pick: { code: 'A' }, designated: true })
  })
})

describe('a Must Finish By between Substantial and Final Completion', () => {
  it('is late by the last activity everywhere, with the milestone named beside it', async () => {
    expect(finishPosition(late.analysis)).toMatchObject({ daysLate: 7, lead: { date: '2026-04-17', last: true }, beside: { date: '2026-03-27' } })
    const exec = report(late, 'executive_summary')
    expect(exec).toContain(`| Last activity: ${FC} | 04/17/2026 |`)
    expect(exec).toContain(`| Forecast finish: ${SC} | 03/27/2026 |`)
    expect(exec).toContain(`| The last activity (MS-99 Final Completion) against the required date (calendar days, + = late) | +7 |`)
    // The Must Finish By is on the last activity's row of the milestone table, not on Substantial Completion's.
    expect(exec).toMatch(/\| MS-99 \| Final Completion \|.*\| Must Finish By 04\/10\/2026 \| \+7 \|/)
    expect(exec).toMatch(/\| MS-90 \| Project Substantial Completion \|.*\| Forecast \| — \| — \|/)
    const path = report(late, 'critical_path')
    expect(path).toContain(`- The last activity (MS-99 Final Completion). Forecast (as scheduled, constraints honoured): 04/17/2026`)
    expect(path).toContain(`- Forecast finish: ${SC}: 03/27/2026.`)
    expect(path).toContain(`- The last activity (MS-99 Final Completion) is forecast 7 calendar days after the required 04/10/2026 (Must Finish By).`)
    const cover = packageCover({ project: 'Towers', version: 'U3', dataDate: DD, finish: finishPosition(late.analysis), previous: null, prov: PROV, files: [], notes: [] })
    expect(cover).toContain(`| Last activity: ${FC} | 04/17/2026 |`)
    expect(cover).toContain(`| Forecast finish: ${SC} | 03/27/2026 |`)
    expect(uploadFacts({ activities: late.activities, dataDate: DD } as never, late.analysis).slice(1, 4)).toEqual([[`Last activity: ${FC}`, '04/17/2026'], [SC, '03/27/2026'], ['Required finish (Must Finish By)', '04/10/2026']])
  })
  it('the comparison workbook names both dates of each update, and one last activity', async () => {
    const cmp = comparePair(job('U2', { b: 18, required: '2026-04-10' }), late)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await exportComparisonXlsx(cmp, PROV) as never)
    const text: string[] = []
    wb.getWorksheet('Summary')!.eachRow(r => { text.push(String(r.getCell(2).value)) })
    expect(text).toContain(`U3 — data date 03/02/2026, forecast finish: ${SC} 03/27/2026, last activity: ${FC} 04/17/2026`)
    // The punch list ends the same day; the last activity has one name.
    expect(cmp.latestFinish.after).toEqual({ code: 'MS-99', date: '2026-04-17' })
    expect(late.analysis.lastActivity?.code).toBe('MS-99')
  })
  it('recovery and what-ifs move the last activity, and an option meets the date only without negative float', () => {
    expect(evaluateNetwork(late.net).measured).toBe('2026-04-17')
    const plan = uploadedRecoveryOptions(late.net)!
    expect(plan).toMatchObject({ milestone: null, required: '2026-04-10', requiredSource: 'Must Finish By', gapDays: 7 })
    expect(plan.explanation[0]).toBe('MS-99 Final Completion, the last activity, is forecast for 04/17/2026, 7 calendar days after the required 04/10/2026 (Must Finish By).')
    expect(plan.options.length).toBeGreaterThan(0)
    for (const o of plan.options) expect(o.meetsDate, o.title).toBe(o.newFinish <= '2026-04-10' && (o.minFloatAfter ?? 0) >= 0)
    // Another date in the file still leaves negative float: the option is not said to meet the date.
    const held = { ...late.net, activities: late.net.activities.map(a => (a.activityId === 'A-90' ? { ...a, constraintType: 'FNLT', constraintDate: '2026-03-03' } : a)), mustFinishBy: '2026-04-16', contract: { ...late.net.contract!, date: '2026-04-16' } }
    const short = uploadedRecoveryOptions(held)!.options.filter(o => o.newFinish <= '2026-04-16')
    expect(short.length).toBeGreaterThan(0)
    expect(short.every(o => o.meetsDate === false)).toBe(true)
  })
  it('the risk analysis does not give the date of the project to the milestone', () => {
    expect(trackedMilestones(late.activities, late.analysis)[0]).toMatchObject({ required: null, requiredSource: null, contract: true })
  })
  it('a date typed in RunF9 stays on the milestone', () => {
    const typed = job('U4', { required: '2026-04-10', entered: '2026-03-31' })
    expect(finishPosition(typed.analysis)).toMatchObject({ daysLate: -4, lead: { activity: { code: 'MS-90' }, last: false }, beside: { activity: { code: 'MS-99' } } })
    expect(uploadedRecoveryOptions(typed.net)).toMatchObject({ milestone: { code: 'MS-90' }, required: '2026-03-31', gapDays: 0 })
    expect(trackedMilestones(typed.activities, typed.analysis)[0]).toMatchObject({ required: '2026-03-31' })
  })
})

describe('Substantial Completion ahead of its own date in a project that misses its Must Finish By', () => {
  const j = job('U7', { required: '2026-04-10', entered: '2026-03-31' }), miss = '04/17/2026, 7 calendar days after the Must Finish By 04/10/2026'
  it('the reports and the package cover say both', () => {
    expect(report(j, 'executive_summary')).toContain('| The last activity (MS-99 Final Completion) against the Must Finish By (calendar days, + = late) | +7 |')
    expect(report(j, 'critical_path')).toContain(`- The last activity (MS-99 Final Completion) is forecast ${miss}.`)
    expect(packageCover({ project: 'Towers', version: 'U7', dataDate: DD, finish: finishPosition(j.analysis), previous: null, prov: PROV, files: [], notes: [] })).toContain(miss)
  })
})

describe('report lists', () => {
  it('the next 14 days show work under way, what starts and what finishes, and say what is left out', () => {
    const md = report(job('U5', { extra: 20 }), 'executive_summary')
    const next = md.slice(md.indexOf('## 6.'), md.indexOf('## 7.'))
    expect(next).toMatch(/\*\*Under way: 1\*\*[\s\S]*\| A-10 \| Structure Tower A \| 02\/23\/2026 \(actual\) \| 10 \| 03\/13\/2026 \|/)
    expect(next).toMatch(/\*\*Starting or due to start: 22\*\*[\s\S]*_and 7 more\._[\s\S]*\*\*Finishing: 22\*\*/)
    expect(next).not.toContain('None')
  })
  it('every failing check is listed', () => {
    const j = job('U3', { required: '2026-03-10', extra: 3 })
    const dcma = runDcma(analyzableFromDb(j.schedule, j.activities, j.relationships))
    dcma.checks.forEach(c => { c.result = 'fail' })
    const md = buildReport('executive_summary', { schedule: j.schedule, activities: j.activities, relationships: j.relationships, analysis: j.analysis, dcma })
    for (const c of dcma.checks) expect(md).toContain(`- DCMA #${c.id} ${c.name}`)
  })
  it('a near-critical table that is cut says how many more there are', () => {
    const j = job('U6', { extra: 40 })
    const md = report({ ...j, activities: j.activities.map(a => (a.activityId.startsWith('X') ? { ...a, totalFloat: 0.2, isCritical: false } : a)) }, 'critical_path')
    expect(md).toContain('Near-critical (more than 0, up to 10 work days of float): 42.')
    expect(md).toContain('_and 12 more._')
  })
})
