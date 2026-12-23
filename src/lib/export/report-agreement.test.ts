// The written reports, the Compare page and the Quality page must print the same causes and the same score.
import { describe, it, expect } from 'vitest'
import type { Activity, Relationship, Schedule } from '@/lib/db'
import { makeActivity } from '@/lib/parsers/types'
import type { WorkCalendar } from '@/lib/planning/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { assessFileTargets, resolveBaseline } from '@/lib/analysis/baseline'
import { runDcma } from '@/lib/analysis/dcma'
import { analyzableFromDb } from '@/lib/planning/service'
import { comparePair, type LoadedUpdate } from '@/lib/planning/compare-service'
import { analyzeWindows } from '@/lib/analysis/windows'
import { generateReport } from '@/lib/openai'
import { baselineLine } from './reports'

const cal: WorkCalendar = { id: 'c5', name: 'Standard 5-Day', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [] }
function load(id: string, b: number, c: number): LoadedUpdate {
  const fileActivities = ([['B', b], ['D', 25], ['C', c], ['F900', 0]] as const).map(([code, d]) => makeActivity(id, { activityId: code, name: code, sourceId: code, duration: d, remainingDuration: d, calendarId: 'c5', activityType: d ? 'task' : 'milestone' }))
  const by = new Map(fileActivities.map(a => [a.activityId, a.id]))
  const relationships: Relationship[] = [['B', 'C'], ['D', 'C'], ['C', 'F900']].map(([p, s], i) => ({ id: `${id}${i}`, scheduleId: id, predecessorId: by.get(p)!, successorId: by.get(s)!, type: 'FS', lag: 0 }))
  const done = completeSchedule({ activities: fileActivities, relationships, calendars: [cal], defaultCalendarId: 'c5', projectStart: '2027-02-01', projectFinish: null, dataDate: '2027-02-01' })
  const analysis = analyzeSchedule({ activities: done.activities, links: relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: null, dataDate: '2027-02-01' })
  const schedule = { id, name: 'T', version: id, dataDate: '2027-02-01', projectStart: '2027-02-01', calendars: [cal], defaultCalendarId: 'c5', sourceType: 'p6_xer', projectKey: 'T' } as unknown as Schedule
  return { schedule, activities: done.activities, fileActivities: done.activities, relationships, cpm: done.cpm, analysis } as unknown as LoadedUpdate
}

describe('one comparison for the Compare page and the reports', () => {
  it('the causes are the windows attribution, in the same days, in both sections of the report', async () => {
    const before = load('U1', 20, 10), after = load('U2', 35, 12)
    const comparison = comparePair(before, after)
    expect(comparison.finishCauses.map(c => [c.code, c.days])).toEqual([['B', 14], ['C', 4]])
    const windows = analyzeWindows([before, after], { includeReissues: true })
    const md = await generateReport('variance', { schedule: after.schedule, activities: after.activities, relationships: after.relationships, analysis: after.analysis, comparison, evidence: { windows } as never }, { model: false })
    for (const text of ['B +14', 'C +4']) expect(md.split(text).length - 1, text).toBeGreaterThanOrEqual(2)
    expect(md).not.toContain('C -3')
    expect(md).not.toContain('See the windows analysis for the effect of each in days')
  })
})

describe('one DCMA result for the Quality page and the QA/QC report', () => {
  it('a report given the resource-aware assessment prints it, check #10 included', async () => {
    const d = load('U1', 20, 10)
    const counts: Record<string, number> = { B: 1, C: 0, D: 1, F900: 0 }
    const dcma = runDcma(analyzableFromDb(d.schedule, d.activities as Activity[], d.relationships, counts))
    expect(dcma.checks.find(c => c.id === 10)!.result).toBe('fail')
    const md = await generateReport('qa_qc', { schedule: d.schedule, activities: d.activities, relationships: d.relationships, analysis: d.analysis, dcma }, { model: false })
    expect(md).toContain(`${dcma.passed} of ${dcma.applicable} applicable DCMA 14-point checks pass (score ${dcma.score})`)
    expect(md).toMatch(/\| 10 \| Resources \|.*\| FAIL \|/)
  })
})

describe('a file baseline is named as its program names it', () => {
  const acts = load('U1', 20, 10).activities.map(a => ({ ...a, baselineStart: a.earlyStart, baselineFinish: a.earlyFinish }))
  it.each([['p6_xer', "the file's own P6 target dates"], ['p6_xml', "the file's own P6 target dates"], ['ms_xml', "the file's MS Project baseline"], ['csv', "the spreadsheet's baseline start/finish columns"], ['excel', "the spreadsheet's baseline start/finish columns"], ['word', "the document's baseline columns"]] as const)('%s', (sourceType, label) => {
    expect(resolveBaseline({ activities: acts, meta: null, sourceType }).header).toBe(`Baseline: ${label}`)
    expect(baselineLine({ analysis: {} as never, activities: acts, schedule: { sourceType } })).toBe(`Baseline: ${label}`)
  })
  it('a spreadsheet without usable baseline dates does not mention P6', () => {
    const part = acts.map((a, i) => (i ? { ...a, baselineFinish: null } : a))
    for (const list of [part, acts.map(a => ({ ...a, baselineFinish: null }))]) expect(assessFileTargets(list, null, 'csv').reason).not.toMatch(/P6/)
    expect(assessFileTargets(part).reason).toMatch(/P6 target dates/)
  })
})
