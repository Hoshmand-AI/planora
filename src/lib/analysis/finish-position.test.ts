// One source for the forecast, the required date and the days between them: the date shown minus the required date is
// always the number of days shown, whatever the last activity does.
import { describe, expect, it } from 'vitest'
import type { Activity, Relationship } from '@/lib/db'
import { makeActivity } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { defaultCalendar } from '@/lib/planning/calendar'
import { contractTarget, trackedMilestones } from '@/lib/planning/contract-target'
import { scheduleRow } from '@/lib/planning/portfolio'
import { analyzableFromDb } from '@/lib/planning/service'
import type { Schedule } from '@/lib/db'
import { analyzeSchedule } from './schedule-analysis'
import { runDcma } from './dcma'
import { briefFigures } from './brief-figures'
import { buildDailyBrief } from './daily-brief'
import { daysBetween, finishPosition, lateOn } from './finish-position'

const cal = defaultCalendar()
const act = (code: string, f: Partial<Activity> = {}) => makeActivity('s1', { activityId: code, name: code, calendarId: cal.id, ...f })

/** 10 days of work to Substantial Completion (Fri 03/13/2026), then 20 of closeout to Final (Fri 04/10/2026). */
function closeoutJob(o: { mustFinishBy?: string; fnlt?: string; entered?: string; baseline?: string } = {}) {
  const work = act('A100', { name: 'Build', duration: 10 })
  const sc = act('M200', { name: 'Substantial Completion', activityType: 'milestone', milestoneKind: 'finish', ...(o.fnlt ? { constraintType: 'FNLT', constraintDate: o.fnlt } : {}), ...(o.baseline ? { baselineFinish: o.baseline } : {}) })
  const closeout = act('A300', { name: 'Closeout', duration: 20 })
  const fin = act('M400', { name: 'Final Completion', activityType: 'milestone', milestoneKind: 'finish' })
  const acts = [work, sc, closeout, fin]
  const rels: Relationship[] = [[work, sc], [sc, closeout], [closeout, fin]].map(([p, s]) => ({ id: `${p.id}>${s.id}`, scheduleId: 's1', predecessorId: p.id, successorId: s.id, type: 'FS', lag: 0 }))
  const done = completeSchedule({ activities: acts, relationships: rels, calendars: [cal], defaultCalendarId: cal.id, projectStart: '2026-03-02', projectFinish: null, dataDate: '2026-03-02', mustFinishBy: o.mustFinishBy ?? null })
  const analysis = analyzeSchedule({ activities: done.activities, links: rels.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: o.mustFinishBy ?? null, enteredRequired: o.entered ?? null, dataDate: '2026-03-02' })
  return { analysis, activities: done.activities, rels, position: finishPosition(analysis) }
}

describe('finish position', () => {
  it('closeout after Substantial Completion, no required date: two dates, each with its activity', () => {
    const { position: p } = closeoutJob()
    expect(p).toMatchObject({ measured: { code: 'M200' }, forecast: '2026-03-13', projectFinish: '2026-04-10', separate: true, lastActivity: { code: 'M400', name: 'Final Completion' }, required: null, daysLate: null, lastAfterRequired: null })
  })
  it('Must Finish By between the two: the milestone meets it, and the closeout past it is said', () => {
    const { position: p } = closeoutJob({ mustFinishBy: '2026-03-20' })
    expect(p.required).toEqual({ date: '2026-03-20', source: 'Must Finish By', entered: false, file: null })
    expect(p.daysLate).toBe(-7)
    expect(p.daysLate).toBe(daysBetween(p.required!.date, p.forecast!)) // the date shown and the days shown are one activity
    expect(p.lastAfterRequired).toBe(21)
  })
  it('a finish constraint on the milestone: its own date, and the last activity is not measured against it', () => {
    const { position: p } = closeoutJob({ fnlt: '2026-03-06' })
    expect(p.required).toMatchObject({ date: '2026-03-06', source: 'M200 FNLT constraint' })
    expect(p.daysLate).toBe(7)
    expect(p.lastAfterRequired).toBeNull()
  })
  it('a date entered in RunF9 wins, is named so, and keeps the file date beside it', () => {
    const { position: p, analysis, activities } = closeoutJob({ fnlt: '2026-03-20', entered: '2026-03-10' })
    expect(p.required).toEqual({ date: '2026-03-10', source: 'entered in RunF9', entered: true, file: { date: '2026-03-20', source: 'M200 FNLT constraint' } })
    expect(p.daysLate).toBe(3)
    expect(contractTarget(analysis)).toMatchObject({ code: 'M200', date: '2026-03-10', entered: true })
    expect(trackedMilestones(activities, analysis)[0]).toMatchObject({ required: '2026-03-10', contract: true })
    expect(analysis.status).toBe('at_risk')
    expect(analysis.statusReasons.join(' ')).toContain('M200 Substantial Completion is forecast for 03/13/2026, after the required finish 03/10/2026 entered in RunF9.')
  })
  it('CPLI measures the milestone against the entered date', () => {
    const at = (entered: string) => {
      const { analysis, activities, rels } = closeoutJob({ entered })
      const s = { dataDate: '2026-03-02', projectStart: '2026-03-02', projectFinish: null, analysis, requiredFinish: entered, calendars: [cal], defaultCalendarId: cal.id } as unknown as Schedule
      return runDcma(analyzableFromDb(s, activities, rels)).checks.find(c => c.id === 13)!
    }
    expect(at('2026-03-06').result).toBe('fail')
    expect(at('2026-03-06').explanation).toContain('03/06/2026 entered in RunF9')
    expect(at('2026-03-31').result).toBe('pass')
  })
  it('baseline days belong to the milestone too', () => {
    const { position: p, analysis } = closeoutJob({ baseline: '2026-03-06' })
    // Nothing has started, so no slip is claimed from the file's planned dates.
    expect(analysis.varianceDays).toBeNull()
    expect(p.baseline).toBeNull()
    expect(finishPosition({ ...analysis, varianceDays: 7, finishMilestone: { ...analysis.finishMilestone!, varianceDays: 7 } }).baseline).toEqual({ date: '2026-03-06', days: 7 })
  })
  it('one finish date: nothing is named apart', () => {
    const { analysis } = closeoutJob()
    const p = finishPosition({ ...analysis, forecastFinish: '2026-03-13' })
    expect(p).toMatchObject({ separate: false, forecast: '2026-03-13', projectFinish: '2026-03-13' })
  })
  it('a forecast that has passed is counted to today', () => {
    const { position: p } = closeoutJob({ fnlt: '2026-03-13' })
    expect(lateOn(p, '2026-03-10')).toEqual({ days: 0, overdue: false })
    expect(lateOn(p, '2026-03-23')).toEqual({ days: 10, overdue: true })
    expect(lateOn({ ...p, finished: true }, '2026-03-23')).toEqual({ days: 0, overdue: false })
  })
})

describe('the same position everywhere', () => {
  const { analysis, position: p, activities, rels } = closeoutJob({ mustFinishBy: '2026-03-20' })
  it('Projects shows the milestone forecast beside the milestone required date', () => {
    const row = scheduleRow({ id: 's1', name: 'Job', version: 'Baseline', dataDate: '2026-03-02', percentComplete: 0, warnings: [], uploadedAt: '2026-03-02T00:00:00Z', analysis, userId: 'u' } as unknown as Schedule, '2026-03-03')
    expect(row).toMatchObject({ finish: p.forecast, required: '2026-03-20', finishOf: 'Substantial Completion (M200)', projectFinish: '2026-04-10' })
  })
  it('the brief names the milestone and says when the last activity finishes', () => {
    const b = buildDailyBrief({
      today: '2026-03-03', dataDate: '2026-03-02', activities, relationships: rels, forecastFinish: analysis.forecastFinish, milestoneForecast: p.forecast, measured: p.measured,
      projectFinish: { date: p.projectFinish!, activity: p.lastActivity, after: p.lastAfterRequired }, required: { date: '2026-03-20', source: 'Must Finish By', milestone: p.measured },
      drivingPathIds: [], register: [], signals: [], changes: [], whatIfs: [], logic: { looseEnds: 0, outOfSequence: [], proposals: [] }, missingScope: [],
    })
    expect(b.headline.text).toBe('Ahead: M200 Substantial Completion is forecast 03/13/2026, 7 calendar days before the required 03/20/2026. The last activity, M400 Final Completion, finishes 04/10/2026, 21 calendar days after the Must Finish By.')
    const f = briefFigures(b, [])
    expect(f[0]).toMatchObject({ label: 'Forecast: Substantial Completion (M200)', value: '03/13/2026', note: 'Last activity 04/10/2026' })
    expect(f[1]).toMatchObject({ value: '03/20/2026', note: 'Forecast is 7 days early' })
  })
  it('without a required date the brief still says whose date it is', () => {
    const b = buildDailyBrief({
      today: '2026-03-03', dataDate: '2026-03-02', activities, relationships: rels, forecastFinish: analysis.forecastFinish, milestoneForecast: p.forecast, measured: p.measured,
      projectFinish: { date: p.projectFinish!, activity: p.lastActivity, after: null }, required: null,
      drivingPathIds: [], register: [], signals: [], changes: [], whatIfs: [], logic: { looseEnds: 0, outOfSequence: [], proposals: [] }, missingScope: [],
    })
    expect(b.headline.text).toMatch(/^M200 Substantial Completion is forecast 03\/13\/2026\. No required date is set, .*set the required date on the Overview\./)
    expect(b.audiences.client[0]).toBe('The current forecast for Substantial Completion is 03/13/2026. All work, closeout included, finishes 04/10/2026.')
  })
})
