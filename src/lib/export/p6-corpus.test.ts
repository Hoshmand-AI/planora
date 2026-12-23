// The hand-worked P6 files (parsers/__fixtures__/p6-corpus.ts) through the whole product: import, calculation,
// comparison with the file, and every export that should give the same schedule back.
import { describe, expect, it } from 'vitest'
import type { Schedule } from '@/lib/db'
import { CORPUS, xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { parseXER, readXerTables } from '@/lib/parsers/xer-parser'
import { parseMSProjectXML } from '@/lib/parsers/xml-parser'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { exportXer, exportXerFromOriginal, xerUpdatesFrom } from './xer'
import { exportMspXml } from './msp-xml'

function calculate(p: ParsedSchedule) {
  const done = completeSchedule({ ...p, progressMode: p.progressMode ?? 'retained' })
  const analysis = analyzeSchedule({
    activities: done.activities, links: p.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: p.projectFinish, mustFinishBy: p.mustFinishBy ?? null,
    fileValues: done.fileValues, dataDate: p.dataDate, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId,
  })
  return { done, analysis }
}
const text = (at: string | undefined) => (at ?? '').replace('T', ' ')
/** Calculated dates as P6 shows them: [early start (or where remaining work begins), early finish, late start, late finish, float hours, free float hours] by activity code. */
const dates = (p: ParsedSchedule, cpm = calculate(p).done.cpm!) => Object.fromEntries(p.activities.filter(a => a.activityType !== 'summary').map(a => {
  const t = cpm.times[a.id]
  return [a.activityId, [text(t.remainingStart ?? t.earlyStartAt), text(t.earlyFinishAt), text(t.lateStartAt), text(t.lateFinishAt), t.totalFloatMinutes! / 60, t.freeFloatMinutes! / 60]]
}))
const generated = (p: ParsedSchedule) => {
  const { done, analysis } = calculate(p)
  const s = { id: 's', name: p.projectName, fileName: 'c.xer', uploadedAt: '2026-01-05', projectStart: p.projectStart, dataDate: p.dataDate, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, options: p.options } as unknown as Schedule
  return uploadedToGenerated(s, done.activities, p.relationships, done.cpm, analysis)
}

describe.each(CORPUS)('$name', c => {
  const file = xerOf(c.tables), parsed = parseXER(file, 's')
  const expected = Object.fromEntries(c.tables.TASK.map(t => [t.task_code, [t.early_start_date, t.early_end_date, t.late_start_date, t.late_end_date, t.total_float_hr_cnt, t.free_float_hr_cnt]]))

  it('gives the dates and float worked out by hand', () => {
    expect(dates(parsed)).toEqual(expected)
  })
  it('agrees with the file, so nothing is reported as different', () => {
    const { analysis } = calculate(parsed)
    expect(analysis.recalc).toMatchObject({ compared: c.tables.TASK.length, differing: 0, precision: 'minute' })
  })
  it('exports back as the same file', () => {
    const { done } = calculate(parsed)
    expect(exportXerFromOriginal(file, xerUpdatesFrom(done.activities, done.cpm!), { forecastFinish: done.projectFinish })).toBe(file)
  })
  it('a rebuilt XER gives the same schedule', () => {
    const again = parseXER(exportXer(generated(parsed), 'Corpus'), 's')
    expect(dates(again)).toEqual(expected)
    expect(calculate(again).analysis.recalc).toMatchObject({ differing: 0 })
    expect(again.options).toEqual(parsed.options)
  })
  it.runIf(c.msp)('an MS Project export gives the same schedule', () => {
    const again = parseMSProjectXML(exportMspXml(generated(parsed), 'Corpus'), 's')
    expect(dates(again)).toEqual(expected)
  })
})

describe('the rebuilt XER writes what P6 needs to calculate the same', () => {
  const rebuilt = (name: string) => readXerTables(exportXer(generated(parseXER(xerOf(CORPUS.find(c => c.name === name)!.tables), 's')), 'Corpus'))
  it('remaining start of started work, never its actual start', () => {
    const a = rebuilt('data date at 17:00')['TASK'].find(t => t['task_code'] === 'A')!
    expect(a).toMatchObject({ restart_date: '2026-03-16 08:00', early_start_date: '2026-03-16 08:00', act_start_date: '2026-03-06 08:00', remain_drtn_hr_cnt: '40', target_drtn_hr_cnt: '80' })
  })
  it('the lag calendar, second constraint, suspended work and dates from other projects', () => {
    expect(rebuilt('lags on a 24-hour calendar')['SCHEDOPTIONS'][0]['sched_calendar_on_relationship_lag']).toBe('rcal_24Hour')
    expect(rebuilt('a pair of constraints')['TASK'][0]).toMatchObject({ cstr_type: 'CS_MSOA', cstr_type2: 'CS_MEOB', cstr_date2: '2026-02-03 17:00' })
    expect(rebuilt('suspended work')['TASK'][0]).toMatchObject({ suspend_date: '2026-01-16 17:00', resume_date: '2026-03-02 08:00' })
    expect(rebuilt('dates from another project')['TASK'][0]).toMatchObject({ external_early_start_date: '2026-04-01 08:00', external_late_end_date: '2026-04-03 17:00' })
  })
})
