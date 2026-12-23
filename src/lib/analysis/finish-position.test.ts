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
import { daysBetween, finishFacts, finishMove, finishPosition, finishRows, headerFinishNote, lateOn } from './finish-position'

const cal = defaultCalendar()
const act = (code: string, f: Partial<Activity> = {}) => makeActivity('s1', { activityId: code, name: code, calendarId: cal.id, ...f })

/** 10 days of work to Substantial Completion (Fri 03/13/2026), then 20 of closeout to Final (Fri 04/10/2026). */
function closeoutJob(o: { /** Substantial Completion was achieved on this day; closeout is still open */ achieved?: string; today?: string; mustFinishBy?: string; fnlt?: string; entered?: string; baseline?: string } = {}) {
  const actual = (d: string): Partial<Activity> => (o.achieved ? { status: 'complete', percentComplete: 100, remainingDuration: 0, actualStart: d, actualFinish: o.achieved } : {})
  const work = act('A100', { name: 'Build', duration: 10, ...actual('2026-03-02') })
  const sc = act('M200', { name: 'Substantial Completion', activityType: 'milestone', milestoneKind: 'finish', ...actual(o.achieved ?? ''), ...(o.fnlt ? { constraintType: 'FNLT', constraintDate: o.fnlt } : {}), ...(o.baseline ? { baselineFinish: o.baseline } : {}) })
  const closeout = act('A300', { name: 'Closeout', duration: 20 })
  const fin = act('M400', { name: 'Final Completion', activityType: 'milestone', milestoneKind: 'finish' })
  const acts = [work, sc, closeout, fin]
  const rels: Relationship[] = [[work, sc], [sc, closeout], [closeout, fin]].map(([p, s]) => ({ id: `${p.id}>${s.id}`, scheduleId: 's1', predecessorId: p.id, successorId: s.id, type: 'FS', lag: 0 }))
  const done = completeSchedule({ activities: acts, relationships: rels, calendars: [cal], defaultCalendarId: cal.id, projectStart: '2026-03-02', projectFinish: null, dataDate: o.today ?? '2026-03-02', mustFinishBy: o.mustFinishBy ?? null })
  const analysis = analyzeSchedule({ activities: done.activities, links: rels.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: o.mustFinishBy ?? null, enteredRequired: o.entered ?? null, dataDate: o.today ?? '2026-03-02', today: o.today })
  return { analysis, activities: done.activities, rels, position: finishPosition(analysis) }
}

describe('finish position', () => {
  it('closeout after Substantial Completion, no required date: two dates, each with its activity', () => {
    const { position: p } = closeoutJob()
    expect(p).toMatchObject({ measured: { code: 'M200' }, forecast: '2026-03-13', projectFinish: '2026-04-10', separate: true, lastActivity: { code: 'M400', name: 'Final Completion' }, required: null, daysLate: null,
      lead: { activity: { code: 'M200' }, date: '2026-03-13', last: false }, beside: { activity: { code: 'M400' }, date: '2026-04-10', last: true } })
  })
  it('Must Finish By between the two: it is the date of the whole project, so the last activity is late against it', () => {
    const { position: p } = closeoutJob({ mustFinishBy: '2026-03-20' })
    expect(p.required).toEqual({ date: '2026-03-20', source: 'Must Finish By', entered: false, file: null })
    // This expected 7 days early, measured on Substantial Completion. In P6 the Must Finish By is the late finish of the
    // whole network, closeout included: the work at negative float is what is late against it.
    expect(p.daysLate).toBe(21)
    expect(p.daysLate).toBe(daysBetween(p.required!.date, p.lead!.date)) // the date shown and the days shown are one activity
    expect(p).toMatchObject({ lead: { activity: { code: 'M400' }, date: '2026-04-10', last: true }, beside: { activity: { code: 'M200' }, date: '2026-03-13', last: false }, forecast: '2026-03-13' })
  })
  it('a finish constraint on the milestone: its own date, and the last activity is not measured against it', () => {
    const { position: p } = closeoutJob({ fnlt: '2026-03-06' })
    expect(p.required).toMatchObject({ date: '2026-03-06', source: 'M200 FNLT constraint' })
    expect(p.daysLate).toBe(7)
    expect(p.lead).toMatchObject({ activity: { code: 'M200' }, last: false })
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
    expect(lateOn({ ...p, lead: { ...p.lead!, finished: true } }, '2026-03-23')).toEqual({ days: 0, overdue: false })
  })
})

describe('how far an edit moves the finish', () => {
  const by = { mustFinishBy: '2026-03-20' }
  const move = (a: ReturnType<typeof closeoutJob>, b: ReturnType<typeof closeoutJob>) => finishMove(a.analysis, b.analysis, b.activities)
  it('a finish constraint that moves no date moves the finish 0 days, added or cleared, though another date leads', () => {
    const file = closeoutJob(by), edited = closeoutJob({ ...by, fnlt: '2026-03-16' })
    expect([file.position.lead!.date, edited.position.lead!.date]).toEqual(['2026-04-10', '2026-03-13'])
    expect(move(file, edited)).toEqual({ from: '2026-04-10', to: '2026-04-10', days: 0, who: 'the last activity (M400 Final Completion)' })
    expect(move(edited, file)).toEqual({ from: '2026-03-13', to: '2026-03-13', days: 0, who: 'Substantial Completion (M200)' })
  })
  it('follows the submitted milestone when the edit changes which one is measured', () => {
    const a = closeoutJob(), other = { ...a.analysis, finishMilestone: { ...a.analysis.finishMilestone!, id: 'x', code: 'M400', name: 'Final Completion', forecastFinish: '2026-04-10' } }
    expect(finishMove(a.analysis, other, a.activities)).toMatchObject({ from: '2026-03-13', to: '2026-03-13', days: 0 })
  })
  it('counts a real move', () => {
    const a = closeoutJob(by)
    expect(finishMove(a.analysis, { ...a.analysis, forecastFinish: '2026-04-15' }, a.activities)).toMatchObject({ to: '2026-04-15', days: 5 })
  })
})

describe('a milestone with its own date in a project that misses its Must Finish By', () => {
  const late = '21 calendar days after the Must Finish By 03/20/2026'
  it.each([['constraint in the file', { fnlt: '2026-03-17' }], ['date typed in RunF9', { entered: '2026-03-17' }]])('%s: the miss is said wherever the milestone is ahead', (_, o) => {
    const { analysis, position: p, activities, rels } = closeoutJob({ mustFinishBy: '2026-03-20', ...o })
    expect(p).toMatchObject({ daysLate: -4, lead: { activity: { code: 'M200' } }, projectMissed: { date: '2026-03-20', source: 'Must Finish By', days: 21, finish: { activity: { code: 'M400' }, date: '2026-04-10' } } })
    expect(analysis.status).toBe('at_risk')
    expect(analysis.statusReasons.join(' ')).toContain('M400 Final Completion, the last activity, is forecast for 04/10/2026, 21 calendar days after the required finish 03/20/2026 (Must Finish By).')
    expect(finishRows(p)).toContainEqual(["Against the project's required finish", `The last activity (M400 Final Completion) is forecast 04/10/2026, ${late}`])
    expect(finishFacts(p)).toContain('Also required of the project: 2026-03-20 (Must Finish By)')
    const b = buildDailyBrief({
      today: '2026-03-03', dataDate: '2026-03-02', activities, relationships: rels, forecastFinish: analysis.forecastFinish, milestoneForecast: p.lead!.date, measured: p.lead!.activity, measuredLast: p.lead!.last,
      beside: p.beside, projectMissed: p.projectMissed, required: { date: p.required!.date, source: p.required!.source, milestone: p.lead!.activity },
      drivingPathIds: [], register: [], signals: [], changes: [], whatIfs: [], logic: { looseEnds: 0, outOfSequence: [], proposals: [] }, missingScope: [],
    })
    expect(b.headline.text).toBe(`M200 Substantial Completion is forecast 03/13/2026, 4 calendar days before the required 03/17/2026. The last activity, M400 Final Completion, finishes 04/10/2026, ${late}.`)
    expect(b.audiences.client[0]).toContain(`finishes 04/10/2026, ${late}.`)
    expect(briefFigures(b, [])[0].note).toBe(`Last activity 04/10/2026, ${late}`)
  })
  it('is not said when the date is met, or is the one shown', () => {
    expect(closeoutJob({ mustFinishBy: '2026-04-20', fnlt: '2026-03-17' }).position.projectMissed).toBeNull()
    expect(closeoutJob({ mustFinishBy: '2026-03-20' }).position.projectMissed).toBeNull()
  })
  it('one finish: the constraint and the Must Finish By are both held against it, a typed date replaces the file\'s', () => {
    const one = (o: object) => finishPosition({ ...closeoutJob({ mustFinishBy: '2026-03-10', ...o }).analysis, forecastFinish: '2026-03-13' })
    expect(one({ fnlt: '2026-03-17' })).toMatchObject({ beside: null, projectMissed: { days: 3, finish: { activity: { code: 'M200' } } } })
    expect(one({ entered: '2026-03-17' })).toMatchObject({ projectMissed: null, required: { file: { date: '2026-03-10' } } })
  })
})

describe('the same position everywhere', () => {
  const { analysis, position: p, activities, rels } = closeoutJob({ mustFinishBy: '2026-03-20' })
  it('Projects shows the date the required date is held against, and names both', () => {
    const row = scheduleRow({ id: 's1', name: 'Job', version: 'Baseline', dataDate: '2026-03-02', percentComplete: 0, warnings: [], uploadedAt: '2026-03-02T00:00:00Z', analysis, userId: 'u' } as unknown as Schedule, '2026-03-03')
    expect(row).toMatchObject({ finish: '2026-04-10', required: '2026-03-20', finishOf: 'Final Completion (M400)', otherFinish: '2026-03-13', otherOf: 'Substantial Completion (M200)' })
  })
  it('the brief is late with the last activity and gives the milestone beside it, with no claim that it is ahead', () => {
    const b = buildDailyBrief({
      today: '2026-03-03', dataDate: '2026-03-02', activities, relationships: rels, forecastFinish: analysis.forecastFinish, milestoneForecast: p.lead!.date, measured: p.lead!.activity, measuredLast: p.lead!.last,
      beside: p.beside, required: { date: '2026-03-20', source: 'Must Finish By', milestone: p.lead!.activity },
      drivingPathIds: [], register: [], signals: [], changes: [], whatIfs: [], logic: { looseEnds: 0, outOfSequence: [], proposals: [] }, missingScope: [],
    })
    expect(b.headline.text).toBe('Behind: the last activity, M400 Final Completion, is forecast 04/10/2026, 21 calendar days after the required 03/20/2026. M200 Substantial Completion is forecast 03/13/2026.')
    const f = briefFigures(b, [])
    expect(f[0]).toMatchObject({ label: 'Forecast: Final Completion (M400)', value: '04/10/2026', note: 'Substantial Completion 03/13/2026' })
    expect(f[1]).toMatchObject({ value: '03/20/2026', note: 'Forecast is 21 days late' })
  })
  it('without a required date the brief still says whose date it is', () => {
    const b = buildDailyBrief({
      today: '2026-03-03', dataDate: '2026-03-02', activities, relationships: rels, forecastFinish: analysis.forecastFinish, milestoneForecast: p.forecast, measured: p.measured, beside: { activity: p.lastActivity, date: p.projectFinish!, finished: false, last: true }, required: null,
      drivingPathIds: [], register: [], signals: [], changes: [], whatIfs: [], logic: { looseEnds: 0, outOfSequence: [], proposals: [] }, missingScope: [],
    })
    expect(b.headline.text).toMatch(/^M200 Substantial Completion is forecast 03\/13\/2026\. No required date is set, .*set the required date on the Overview\./)
    expect(b.audiences.client[0]).toBe('The current forecast for Substantial Completion is 03/13/2026. All work, closeout included, finishes 04/10/2026.')
  })
})

describe('the date in the file header', () => {
  it('names the last activity when the milestone finishes on another day, so there is never a second unnamed forecast', () => {
    const { position: p } = closeoutJob()
    expect(headerFinishNote(p, '2026-04-13')).toBe("RunF9 calculates the last activity (M400) finishing 04/10/2026; the file's header says 04/13/2026.")
    expect(headerFinishNote({ ...p, separate: false }, '2026-04-13')).toBe("RunF9's recalculated forecast finish is 04/10/2026; the file's header says 04/13/2026.")
    expect(headerFinishNote(p, '2026-04-10')).toBeNull()
    expect(headerFinishNote(p, null)).toBeNull()
  })
  it('a finish that has passed is named too', () => {
    const { analysis } = closeoutJob()
    const { analysis: late } = closeoutJob({ today: '2026-03-02' })
    expect(late.statusReasons).toEqual(analysis.statusReasons)
    const { activities, rels } = closeoutJob()
    const an = analyzeSchedule({ activities, links: rels.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: null, reportedFinish: null, mustFinishBy: null, today: '2026-05-01' })
    expect(an.statusReasons).toContain('The forecast for the last activity, M400 Final Completion, 04/10/2026, has already passed.')
  })
})

describe('a contract milestone that is already achieved', () => {
  const brief = (j: ReturnType<typeof closeoutJob>) => buildDailyBrief({
    today: '2026-03-25', dataDate: '2026-03-23', activities: j.activities, relationships: j.rels, forecastFinish: j.analysis.forecastFinish, milestoneForecast: j.position.lead!.date, measured: j.position.lead!.activity, measuredLast: j.position.lead!.last,
    beside: j.position.beside, required: j.position.required ? { date: j.position.required.date, source: j.position.required.source, milestone: j.position.lead!.activity } : null,
    drivingPathIds: [], register: [], signals: [], changes: [], whatIfs: [], logic: { looseEnds: 0, outOfSequence: [], proposals: [] }, missingScope: [],
  })
  it('is described as finished, never as forecast', () => {
    // The date is typed for the milestone; a Must Finish By would be held against the closeout still open (next test).
    const j = closeoutJob({ achieved: '2026-03-20', entered: '2026-03-10', today: '2026-03-23' })
    expect(j.position).toMatchObject({ finished: true, separate: true, forecast: '2026-03-20', daysLate: 10 })
    expect(j.analysis.statusReasons).toContain('M200 Substantial Completion finished 03/20/2026, 10 calendar days after the required finish 03/10/2026 entered in RunF9.')
    expect(j.analysis.statusReasons.join(' ')).not.toMatch(/Substantial Completion is forecast/)
    expect(finishFacts(j.position)).toContain('Actual finish: 2026-03-20 for Substantial Completion (M200)')
    const b = brief(j)
    expect(b.headline).toMatchObject({ status: 'behind', daysBehind: 10, finished: true })
    expect(b.headline.text).toMatch(/^M200 Substantial Completion finished 03\/20\/2026, 10 calendar days after the required 03\/10\/2026\. The last activity, M400 Final Completion, finishes /)
    expect(b.audiences.client[0]).toMatch(/^M200 Substantial Completion finished 03\/20\/2026, 10 calendar days later than the required 03\/10\/2026\. All work, closeout included, finishes /)
    const f = briefFigures(b, [])
    expect(f[0].label).toBe('Finished: Substantial Completion (M200)')
    expect(f[1].note).toBe('Finished 10 days late')
  })
  it('a Must Finish By stays open until the closeout is done, whatever the milestone did', () => {
    const j = closeoutJob({ achieved: '2026-03-20', mustFinishBy: '2026-03-24', today: '2026-03-23' })
    expect(j.position.lead).toMatchObject({ activity: { code: 'M400' }, finished: false, last: true })
    expect(j.position.beside).toMatchObject({ activity: { code: 'M200' }, date: '2026-03-20', finished: true })
    const b = brief(j)
    expect(b.headline).toMatchObject({ status: 'behind', finished: false })
    expect(b.headline.text).toMatch(/^Behind: the last activity, M400 Final Completion, is forecast .* M200 Substantial Completion finished 03\/20\/2026\.$/)
    expect(j.analysis.statusReasons.join(' ')).toMatch(/M400 Final Completion, the last activity, is forecast for .* after the required finish 03\/24\/2026 \(Must Finish By\)\./)
  })
  it('early, and without a required date', () => {
    expect(brief(closeoutJob({ achieved: '2026-03-20', entered: '2026-03-27', today: '2026-03-23' })).headline.text).toMatch(/finished 03\/20\/2026, 7 calendar days before the required 03\/27\/2026\./)
    expect(brief(closeoutJob({ achieved: '2026-03-20', today: '2026-03-23' })).headline.text).toMatch(/^M200 Substantial Completion finished 03\/20\/2026\. No required date is set/)
  })
})
