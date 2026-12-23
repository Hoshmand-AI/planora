// What the P6 and MS Project imports read since schedules are calculated to the minute.
import { readFileSync } from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { exportXerFromOriginal, xerEditsFrom, xerUpdatesFrom } from '@/lib/export/xer'
import { CORPUS, FIVE, TEN, xerOf } from './__fixtures__/p6-corpus'
import { parseP6Xml } from './p6-xml-parser'
import { orderWbs } from './p6-common'
import type { ParsedSchedule } from './types'
import { parseXER, readXerTables, XerCutOffError } from './xer-parser'
import { xerNumber } from './xer-reader'
import { parseMSProjectXML } from './xml-parser'

const fixture = (f: string) => readFileSync(path.join(__dirname, '__fixtures__', f), 'utf8')
const run = (p: ParsedSchedule) => completeSchedule({ ...p, progressMode: p.progressMode ?? 'retained' })
const by = (p: ParsedSchedule, code: string) => p.activities.find(a => a.activityId === code)!
const timesOf = (p: ParsedSchedule, code: string) => run(p).cpm!.times[by(p, code).id]
type Tables = Record<string, Record<string, string | number>[]>
/** Two 40 h tasks on the 5x8 calendar, A then B, from Mon 5 Jan 2026. */
const small = (over: Tables = {}): Tables => ({
  CALENDAR: [{ ...FIVE, default_flag: 'Y' }, TEN],
  PROJECT: [{ proj_id: 1, proj_short_name: 'P1', clndr_id: 1, plan_start_date: '2026-01-05 08:00', last_recalc_date: '2026-01-05 08:00' }],
  TASK: ['A', 'B'].map((c, i) => ({ task_id: 10 + i, proj_id: 1, clndr_id: 1, task_code: c, task_name: c, task_type: 'TT_Task', status_code: 'TK_NotStart', target_drtn_hr_cnt: 40, remain_drtn_hr_cnt: 40, early_start_date: '', external_early_start_date: '' })),
  TASKPRED: [{ task_pred_id: 1, task_id: 11, pred_task_id: 10, proj_id: 1, pred_proj_id: 1, pred_type: 'PR_FS', lag_hr_cnt: 0 }],
  ...over,
})
const changed = (t: Tables, table: string, row: number, x: Record<string, string | number>): Tables => ({ ...t, [table]: t[table].map((r, i) => (i === row ? { ...r, ...x } : r)) })

describe('a cut-off XER', () => {
  const whole = fixture('sample.xer')
  const task = whole.indexOf('%T\tTASK\r'), preds = whole.indexOf('%T\tTASKPRED'), rows = [...whole.matchAll(/\r\n/g)].map(m => m.index! + 2)
  it.each([
    ['inside TASK', task + 1500, 'TASK'], ['inside TASKPRED', preds + 140, 'TASKPRED'], ['exactly between two rows', rows.filter(r => r > preds)[4], 'TASKPRED'], ['just before the end marker', whole.indexOf('%E'), 'TASKPRED'],
  ])('%s is refused with the last table read', (_, cut, table) => {
    expect(() => parseXER(whole.slice(0, cut), 's')).toThrow(`This XER is cut off: the end marker (%E) is missing. The last table read was ${table}. Export it from P6 again.`)
    expect(() => parseXER(whole.slice(0, cut), 's')).toThrow(XerCutOffError)
  })
  it('is read when that is allowed, and says so before anything else', () => {
    const p = parseXER(whole.slice(0, rows.filter(r => r > preds)[4]), 's', { allowIncomplete: true })
    expect(p.incomplete).toBe(true)
    expect(p.relationships.length).toBeLessThan(8)
    expect(p.warnings[0]).toMatch(/^This XER is cut off/)
    expect(p.exceptions!.records.find(r => r.field === '%E')).toMatchObject({ severity: 'loss' })
  })
  it('short rows inside a complete file are not a cut, and a file without tables is not an XER', () => {
    expect(parseXER(whole.replace(/\t+\r\n/g, '\r\n'), 's').incomplete).toBeUndefined()
    expect(() => parseXER('hello', 's', { allowIncomplete: true })).toThrow(/not a Primavera P6 XER/)
  })
})

describe('numbers in the P6 installation’s own form', () => {
  it('decimal commas and group symbols', () => {
    expect(xerNumber('12,5', null)).toBe('12.5')
    expect(xerNumber('-0,5', { decimal: ',', group: '.' })).toBe('-0.5')
    expect(xerNumber('1.234,5', { decimal: ',', group: '.' })).toBe('1234.5')
    expect(xerNumber('1,234.5', { decimal: '.', group: ',' })).toBe('1234.5')
    expect(xerNumber('1,234', { decimal: '.', group: ',' })).toBe('1234')
    expect(xerNumber('12.5', { decimal: ',', group: '.' })).toBe('12.5') // the file writes points whatever its currency says
    expect(xerNumber('north, east', null)).toBe('north, east')
  })
  const comma = changed(changed(small({ CURRTYPE: [{ curr_id: 1, curr_short_name: 'USD', decimal_symbol: ',', digit_group_symbol: '.' }] }), 'TASK', 0, { target_drtn_hr_cnt: '12,5', remain_drtn_hr_cnt: '12,5' }), 'TASKPRED', 0, { lag_hr_cnt: '4,5' })
  it('durations and lags are read whole', () => {
    const p = parseXER(xerOf(comma), 's')
    expect(by(p, 'A').durationMinutes).toBe(750)
    expect(p.relationships[0].lagMinutes).toBe(270)
  })
  it('an edited duration is written back with the file’s decimal comma', () => {
    const file = xerOf(comma), p = parseXER(file, 's'), done = run(p)
    const edits = xerEditsFrom(done.activities, [{ status: 'applied', change: { kind: 'duration', activityId: by(p, 'A').id, remaining: 2.5625 } }])
    expect(exportXerFromOriginal(file, xerUpdatesFrom(done.activities, done.cpm!), { edits })).toContain('\t20,5\t')
  })
  it('text in a number field is reported, not guessed', () => {
    const p = parseXER(xerOf(changed(small(), 'TASK', 0, { target_drtn_hr_cnt: 'forty' })), 's')
    expect(p.warnings.join(' ')).toMatch(/1 activity has a value in target_drtn_hr_cnt that is not a number \(A\)/)
  })
})

describe('the file’s scheduling options', () => {
  const withOptions = (o: Record<string, string>) => small({ SCHEDOPTIONS: [{ schedoptions_id: 1, proj_id: 1, sched_retained_logic: 'Y', sched_progress_override: 'N', ...o }] })
  it('lag calendar: days are shown on the calendar the lag is counted on', () => {
    const lag = (o: string) => { const p = parseXER(xerOf(changed(withOptions({ sched_calendar_on_relationship_lag: o }), 'TASKPRED', 0, { lag_hr_cnt: 48 })), 's'); return [p.options!.lagCalendar, p.relationships[0].lag, timesOf(p, 'B').earlyStart] }
    expect(lag('rcal_Predecessor')).toEqual([undefined, 6, '2026-01-20'])
    expect(lag('rcal_24Hour')).toEqual(['24h', 2, '2026-01-12']) // Fri 17:00 + 48 h = Sun 17:00
    expect(lag('rcal_Successor')[0]).toBe('successor')
  })
  it('critical: P6’s float threshold or longest path', () => {
    const rule = (x: Record<string, string | number>) => parseXER(xerOf(changed(small(), 'PROJECT', 0, x)), 's').options!.criticalRule
    expect(rule({ critical_drtn_hr_cnt: 0, critical_path_type: 'CT_TotFloat' })).toBeUndefined()
    expect(rule({ critical_drtn_hr_cnt: 40, critical_path_type: 'CT_TotFloat' })).toEqual({ kind: 'float', maxHours: 40 })
    expect(rule({ critical_drtn_hr_cnt: 40, critical_path_type: 'CT_DrivPath' })).toEqual({ kind: 'longest_path' })
    const c = parseXER(xerOf({ ...CORPUS[0].tables, PROJECT: CORPUS[0].tables.PROJECT.map(p => ({ ...p, critical_drtn_hr_cnt: 20 })) }), 's')
    expect(run(c).activities.find(a => a.activityId === 'C')!.isCritical).toBe(true) // 20 h of float
  })
})

describe('work driven by other projects', () => {
  const link = { task_pred_id: 2, task_id: 10, pred_task_id: 90, proj_id: 1, pred_proj_id: 2, pred_type: 'PR_FS', lag_hr_cnt: 8 }
  const linked = (t: Tables): Tables => ({ ...t, TASKPRED: [...t.TASKPRED, link] })
  const other = { task_id: 90, proj_id: 2, clndr_id: 1, task_code: 'X9', task_name: 'Theirs', task_type: 'TT_Task', status_code: 'TK_NotStart', target_drtn_hr_cnt: 8, remain_drtn_hr_cnt: 8, early_start_date: '2026-03-30 08:00', early_end_date: '2026-03-31 17:00', external_early_start_date: '' }
  it('the file’s external early start holds it', () => {
    const p = parseXER(xerOf(linked(changed(small(), 'TASK', 0, { external_early_start_date: '2026-04-01 08:00', early_start_date: '2026-04-01 08:00' }))), 's')
    expect(timesOf(p, 'A').earlyStart).toBe('2026-04-01')
    expect(p.warnings[0]).toMatch(/1 relationship comes from work in other projects \(90 → A\)\. The work after them is held at the external early start in the file\./)
  })
  it('a date at the end of a shift means the next work day', () => {
    const p = parseXER(xerOf(changed(small(), 'TASK', 0, { external_early_start_date: '2026-03-31 17:00' })), 's')
    expect(timesOf(p, 'A').earlyStartAt).toBe('2026-04-01T08:00')
  })
  it('without one, the other project’s dates and the lag when it is in the file', () => {
    const t = linked(small())
    const p = parseXER(xerOf({ ...t, PROJECT: [...t.PROJECT, { proj_id: 2, proj_short_name: 'P2', last_recalc_date: '2026-01-01 08:00' }], TASK: [...t.TASK, other] }), 's', { projectId: '1' })
    // Tue 31 Mar 17:00 + 8 h = Wed 1 Apr 17:00
    expect(by(p, 'A').externalEarlyStart).toBe('2026-04-01T17:00')
    expect(timesOf(p, 'A').earlyStart).toBe('2026-04-02')
    expect(p.warnings.join(' ')).toMatch(/held at the dates of those projects in this file/)
  })
  it('else the early start P6 gave the activity itself', () => {
    const p = parseXER(xerOf(linked(changed(small(), 'TASK', 0, { early_start_date: '2026-04-01 08:00' }))), 's')
    expect(timesOf(p, 'A').earlyStart).toBe('2026-04-01')
    expect(p.warnings.join(' ')).toMatch(/does not start before the early start P6 gave it/)
    expect(by(p, 'A').constraintType).toBeNull() // not one of the scheduler's own constraints
  })
  it('not for work that has started, nor when the file ignores other projects', () => {
    const started = parseXER(xerOf(linked(changed(small(), 'TASK', 0, { external_early_start_date: '2026-04-01 08:00', status_code: 'TK_Active', act_start_date: '2026-01-05 08:00' }))), 's')
    expect(timesOf(started, 'A').earlyFinish).toBe('2026-01-09')
    const ignored = parseXER(xerOf({ ...linked(changed(small(), 'TASK', 0, { external_early_start_date: '2026-04-01 08:00' })), SCHEDOPTIONS: [{ schedoptions_id: 1, proj_id: 1, sched_retained_logic: 'Y', sched_outer_depend_type: 'SD_None' }] }), 's')
    expect(timesOf(ignored, 'A').earlyStart).toBe('2026-01-05')
    expect(ignored.warnings.join(' ')).toMatch(/left out, as the file's scheduling options say/)
  })
})

describe('work other projects wait for', () => {
  // A (5d) is needed by B1 in P2; B (45d) and C (5d) set the finish of P1.
  const two = (a: Record<string, string | number> = {}, options: Tables = {}): Tables => {
    const t = small(options)
    return {
      ...t, PROJECT: [...t.PROJECT, { proj_id: 2, proj_short_name: 'P2', last_recalc_date: '2026-01-05 08:00' }],
      TASK: [{ ...t.TASK[0], external_late_end_date: '', ...a }, { ...t.TASK[1], target_drtn_hr_cnt: 360, remain_drtn_hr_cnt: 360 }, { ...t.TASK[1], task_id: 12, task_code: 'C' }, { ...t.TASK[1], task_id: 90, proj_id: 2, task_code: 'B1', late_start_date: '2026-01-12 08:00' }],
      TASKPRED: [{ ...t.TASKPRED[0], task_id: 12, pred_task_id: 11 }, { task_pred_id: 5, task_id: 90, pred_task_id: 10, proj_id: 2, pred_proj_id: 1, pred_type: 'PR_FS', lag_hr_cnt: 0 }],
    }
  }
  const read = (t: Tables) => parseXER(xerOf(t), 's', { projectId: '1' })
  it('without an external late finish the link is not followed, and the upload says float may be larger', () => {
    const p = read(two())
    expect(timesOf(p, 'A').totalFloat).toBe(45)
    expect(p.warnings).toContain('1 relationship leads to work in other projects (A → B1). It is not followed and the file gives no external late finish, so float before it can be larger than in P6.')
    expect(p.exceptions!.records.find(r => r.field === 'TASKPRED (to other projects)')).toMatchObject({ count: 1, examples: ['A -> B1'] })
  })
  it('with one, it limits the float', () => {
    const p = read(two({ external_late_end_date: '2026-01-09 17:00' }))
    expect(timesOf(p, 'A').totalFloat).toBe(0)
    expect(p.warnings.join(' ')).toMatch(/\(A → B1\)\. The work before them is limited by the external late finish in the file\./)
  })
  it('nothing is said to be overstated for finished work or when the file ignores other projects', () => {
    const done = read(two({ status_code: 'TK_Complete', act_start_date: '2025-12-01 08:00', act_end_date: '2025-12-05 17:00', remain_drtn_hr_cnt: 0 }))
    expect(done.warnings.join(' ')).not.toMatch(/lead/)
    const ignored = read(two({}, { SCHEDOPTIONS: [{ schedoptions_id: 1, proj_id: 1, sched_retained_logic: 'Y', sched_outer_depend_type: 'SD_None' }] }))
    expect(ignored.warnings.join(' ')).toMatch(/1 relationship to other projects is left out, as the file's scheduling options say \(A → B1\)/)
  })
  it('P6 XML says the same', () => {
    const act = (oid: number, id: string) => `<Activity><ObjectId>${oid}</ObjectId><Id>${id}</Id><Name>${id}</Name><PlannedDuration>8</PlannedDuration><RemainingDuration>8</RemainingDuration><Type>Task Dependent</Type><Status>Not Started</Status></Activity>`
    const p = parseP6Xml(`<?xml version="1.0"?><APIBusinessObjects><Project><Id>P1</Id><ObjectId>1</ObjectId>${act(10, 'A')}</Project><Project><Id>P2</Id><ObjectId>2</ObjectId>${act(90, 'B1')}</Project><Relationship><PredecessorActivityObjectId>10</PredecessorActivityObjectId><SuccessorActivityObjectId>90</SuccessorActivityObjectId><Type>Finish to Start</Type><Lag>0</Lag></Relationship></APIBusinessObjects>`, 's')
    expect(p.warnings.join(' ')).toMatch(/1 relationship leads to work in other projects \(A → B1\)\. It is not followed/)
  })
})

describe('messages', () => {
  const t = changed(small(), 'TASK', 0, { complete_pct_type: 'CP_Drtn', phys_complete_pct: 0, target_drtn_hr_cnt: 80, remain_drtn_hr_cnt: 120, status_code: 'TK_Active', act_start_date: '2026-01-05 08:00' })
  it('remaining longer than original is 0% by duration, with nothing to report', () => {
    const p = parseXER(xerOf(t), 's')
    expect(by(p, 'A').percentComplete).toBe(0)
    expect(p.warnings).toEqual([])
    expect(p.exceptions!.records.some(r => r.field === 'TASK.complete_pct_type' || r.field === 'TASK.phys_complete_pct')).toBe(false)
  })
  it('repeated ones are one line, and what moves dates comes first', () => {
    const p = parseXER(xerOf({ ...small(), TASK: small().TASK.map(r => ({ ...r, phys_complete_pct: 140, complete_pct_type: 'CP_Phys', cstr_type: 'CS_ALAP' })), MEMOTYPE: [{ memo_type_id: 1, memo_type: 'x' }] }), 's')
    expect(p.warnings).toEqual([
      'As Late As Possible is not modeled; 2 activities are scheduled as soon as possible (A, B).',
      '2 activities have a percent complete outside 0–100 in the file; set to 100 (A, B).',
      expect.stringMatching(/^Not used in RunF9/),
    ])
  })
  it('suspended with no resume date', () => {
    const p = parseXER(xerOf(changed(t, 'TASK', 0, { suspend_date: '2026-01-08 17:00' })), 's')
    expect(p.warnings[0]).toBe('1 activity is suspended with no resume date; its remaining work is scheduled from the data date (A).')
  })
  it('a calendar set to other hours than it works is explained', () => {
    expect(parseXER(xerOf(small()), 's').exceptions!.records.find(r => r.field === 'CALENDAR.day_hr_cnt')).toMatchObject({ severity: 'info', examples: ['4x10: works 10 h, set to 8 h/day'] })
  })
})

describe('work breakdown structure and projects', () => {
  const xer = parseXER(fixture('p6-equivalence.xer'), 's')
  it('keeps the nodes in P6’s order and names each activity’s node', () => {
    expect(xer.wbsNodes).toEqual([
      { id: '11', parentId: null, code: 'SITE', name: 'Sitework', seq: 0 }, { id: '12', parentId: '11', code: 'FDN', name: 'Foundations', seq: 1 }, { id: '13', parentId: null, code: 'STR', name: 'Structure', seq: 2 },
    ])
    expect(by(xer, 'A1030')).toMatchObject({ wbsId: '12', wbs: 'SITE.FDN Foundations' })
    expect(by(xer, 'A1000').wbsId).toBeNull() // on the project itself
  })
  it('orders by sequence, and survives a loop or a missing parent', () => {
    const n = (id: string, parentId: string | null, seq: number) => ({ id, parentId, code: id, name: id, seq })
    expect(orderWbs([n('b', null, 2), n('b1', 'b', 1), n('a', null, 1), n('a2', 'a', 9), n('a1', 'a', 3)]).map(x => x.id)).toEqual(['a', 'a1', 'a2', 'b', 'b1'])
    expect(orderWbs([n('x', 'y', 1), n('y', 'x', 2), n('z', 'gone', 3)]).map(x => [x.id, x.parentId])).toEqual([['z', null], ['x', null], ['y', 'x']])
  })
  it('MS Project outline', () => {
    const p = parseMSProjectXML(fixture('sample-msp.xml'), 's')
    expect(p.wbsNodes!.length).toBeGreaterThan(0)
    const ids = new Set(p.wbsNodes!.map(n => n.id))
    const work = p.activities.filter(a => a.activityType !== 'summary' && a.wbsId)
    expect(work.length).toBeGreaterThan(0)
    for (const a of work) { expect(ids.has(a.wbsId!)).toBe(true); expect(a.wbs).toContain(p.wbsNodes!.find(n => n.id === a.wbsId)!.name) }
  })
  it('lists every project of a P6 file, and imports the one asked for by its id', () => {
    const t = small()
    const two = xerOf({ ...t, PROJECT: [...t.PROJECT, { proj_id: 2, proj_short_name: 'P2', last_recalc_date: '2026-02-01 08:00' }, { proj_id: 3, proj_short_name: 'P1-B1', orig_proj_id: 1 }], TASK: [...t.TASK, { ...t.TASK[0], task_id: 90, proj_id: 2, task_code: 'Z' }] })
    expect(parseXER(two, 's').projectsInFile).toEqual([
      { id: '1', code: 'P1', name: 'P1', activityCount: 2, dataDate: '2026-01-05', baseline: false, imported: true },
      { id: '2', code: 'P2', name: 'P2', activityCount: 1, dataDate: '2026-02-01', baseline: false, imported: false },
      { id: '3', code: 'P1-B1', name: 'P1-B1', activityCount: 0, dataDate: null, baseline: true, imported: false },
    ])
    expect(parseXER(two, 's', { projectId: '2' }).activities.map(a => a.activityId)).toEqual(['Z'])
    for (const projectId of [' 2 ', 'p2', ' P2']) expect(parseXER(two, 's', { projectId }).activities.map(a => a.activityId), projectId).toEqual(['Z'])
    // An ID wins over the name of a project listed before it.
    const named = xerOf({ ...t, PROJECT: [{ ...t.PROJECT[0], proj_short_name: '2' }, { proj_id: 2, proj_short_name: 'P2', last_recalc_date: '2026-02-01 08:00' }], TASK: [...t.TASK, { ...t.TASK[0], task_id: 90, proj_id: 2, task_code: 'Z' }] })
    expect(parseXER(named, 's', { projectId: '2' }).activities.map(a => a.activityId)).toEqual(['Z'])
    expect(parseP6Xml(fixture('p6-equivalence.xml'), 's').projectsInFile).toEqual([{ id: '1', code: 'EQ-1', name: 'Equivalence Warehouse', activityCount: 9, dataDate: '2026-03-16', baseline: false, imported: true }])
  })
})

describe('P6 XML', () => {
  const text = fixture('p6-equivalence.xml')
  it('reads holidays under Oracle’s names, and still under the ones older files here used', () => {
    expect(text).toContain('<HolidayOrException>')
    const p = parseP6Xml(text, 's'), older = parseP6Xml(text.replace(/HolidayOrException/g, 'HolidayException'), 's')
    expect(p.calendars.find(c => c.id === '100')).toMatchObject({ holidays: ['2026-05-15', '2026-07-03'], extraWorkDays: ['2026-03-14'] })
    expect(older.calendars).toEqual(p.calendars)
  })
  it('a calendar section it does not know is said, not skipped', () => {
    const p = parseP6Xml(text.replace('</StandardWorkWeek>', '</StandardWorkWeek><ShiftPatterns><Shift><Name>N</Name></Shift></ShiftPatterns>'), 's')
    expect(p.warnings.join(' ')).toMatch(/has a section RunF9 does not read \(ShiftPatterns\)/)
    expect(p.exceptions!.records.find(r => r.field === 'Calendar.ShiftPatterns')).toMatchObject({ entity: 'calendar', severity: 'warning' })
  })
  it('suspended work, dates from other projects and the scheduling options', () => {
    const p = parseP6Xml(text
      .replace('<Id>A1040</Id>', '<Id>A1040</Id><ExternalEarlyStartDate>2026-04-20T08:00:00</ExternalEarlyStartDate><ExternalLateFinishDate>2026-04-21T17:00:00</ExternalLateFinishDate>')
      .replace('<Id>A1020</Id>', '<Id>A1020</Id><SuspendDate>2026-03-13T17:00:00</SuspendDate><ResumeDate>2026-03-23T07:00:00</ResumeDate>')
      .replace('<ScheduleOptions>', '<ScheduleOptions><RelationshipLagCalendar>24 Hour Calendar</RelationshipLagCalendar><CriticalActivityPathType>Longest Path</CriticalActivityPathType>')
      .replace(/<RelationshipLagCalendar>Predecessor[^<]*<\/RelationshipLagCalendar>/, ''), 's')
    expect(by(p, 'A1040')).toMatchObject({ externalEarlyStart: '2026-04-20T08:00', externalLateFinish: '2026-04-21T17:00', constraint2Type: 'FNLT', constraint2Date: '2026-04-20' })
    expect(by(p, 'A1020')).toMatchObject({ suspendDate: '2026-03-13T17:00', resumeDate: '2026-03-23T07:00' })
    expect(p.options).toMatchObject({ timeUnit: 'minute', lagCalendar: '24h', criticalRule: { kind: 'longest_path' } })
    expect(timesOf(p, 'A1040').earlyStart).toBe('2026-04-20')
  })
})

describe('MS Project XML', () => {
  const day = (n: number, times: string[]) => `<WeekDay><DayType>${n}</DayType><DayWorking>${times.length ? 1 : 0}</DayWorking>${times.length ? `<WorkingTimes>${times.map(t => `<WorkingTime><FromTime>${t.split('-')[0]}:00</FromTime><ToTime>${t.split('-')[1]}:00</ToTime></WorkingTime>`).join('')}</WorkingTimes>` : ''}</WeekDay>`
  const nine = ['07:00-12:00', '12:30-16:30']
  const doc = (tasks: string) => `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><Name>P</Name><StartDate>2026-01-05T07:00:00</StartDate><StatusDate>2026-01-05T16:30:00</StatusDate><CalendarUID>1</CalendarUID><MinutesPerDay>480</MinutesPerDay>
    <Calendars><Calendar><UID>1</UID><Name>9/80</Name><IsBaseCalendar>1</IsBaseCalendar><WeekDays>${day(1, [])}${[2, 3, 4, 5].map(n => day(n, nine)).join('')}${day(6, ['07:00-11:00'])}${day(7, [])}</WeekDays>
      <Exceptions><Exception><TimePeriod><FromDate>2026-01-13T00:00:00</FromDate><ToDate>2026-01-13T23:59:00</ToDate></TimePeriod><Type>1</Type><DayWorking>1</DayWorking><WorkingTimes><WorkingTime><FromTime>07:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime></WorkingTimes></Exception></Exceptions></Calendar></Calendars>
    <Tasks>${tasks}</Tasks></Project>`
  const t = (uid: number, name: string, hours: number, more = '') => `<Task><UID>${uid}</UID><ID>${uid}</ID><Name>${name}</Name><OutlineLevel>1</OutlineLevel><Duration>PT${hours}H0M0S</Duration><DurationFormat>7</DurationFormat>${more}</Task>`
  const after = (uid: number, lag = 0, format = 7) => `<PredecessorLink><PredecessorUID>${uid}</PredecessorUID><Type>1</Type><LinkLag>${lag}</LinkLag><LagFormat>${format}</LagFormat></PredecessorLink>`
  it('each weekday and exception has its own hours, and the status date its time', () => {
    const p = parseMSProjectXML(doc(t(1, 'A', 31) + t(2, 'B', 14, after(1))), 's')
    expect(p.calendars[0]).toMatchObject({ hoursPerDay: 8, exceptions: [{ date: '2026-01-13', times: [{ from: '07:00', to: '12:00' }] }] })
    // Status Mon 16:30: A's 31 h are 9 + 9 + 9 on Tue to Thu and Friday's 4. B: Mon 9, the short Tuesday's 5.
    expect(timesOf(p, 'A1')).toMatchObject({ earlyStartAt: '2026-01-06T07:00', earlyFinishAt: '2026-01-09T11:00' })
    expect(timesOf(p, 'A2').earlyFinishAt).toBe('2026-01-13T12:00')
  })
  it('elapsed lags run around the clock', () => {
    const p = parseMSProjectXML(doc(t(1, 'A', 31) + t(2, 'B', 5, after(1, 7 * 24 * 600, 8))), 's')
    expect(p.relationships[0]).toMatchObject({ lag: 7, lagMinutes: 10080, lagCalendar: '24h' })
    expect(timesOf(p, 'A2').earlyStartAt).toBe('2026-01-19T07:00') // Fri 9 Jan 11:00 + 7 days = Fri 16 Jan 11:00
    expect(p.warnings.join(' ')).not.toMatch(/elapsed/)
  })
  it('a deadline beside a constraint is a second constraint', () => {
    const p = parseMSProjectXML(doc(t(1, 'A', 9, '<ConstraintType>4</ConstraintType><ConstraintDate>2026-01-07T07:00:00</ConstraintDate><Deadline>2026-01-06T16:30:00</Deadline>') + t(2, 'B', 9, after(1))), 's')
    expect(by(p, 'A1')).toMatchObject({ constraintType: 'SNET', constraintAt: '2026-01-07T07:00', constraint2Type: 'FNLT', constraint2At: '2026-01-06T16:30' })
    expect(timesOf(p, 'A1').totalFloatMinutes).toBe(-540)
  })
})
