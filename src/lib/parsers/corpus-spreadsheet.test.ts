// A corpus of the spreadsheets schedulers really send: day/month dates, decimal commas, weeks, MS Project and P6
// layouts with summary rows, two-row headers, several sheets. Each case asserts the exact activities, dates,
// durations and logic, and that every guess is reported.
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { parseDateCell, parseDurationDays, parseSpreadsheet, predCandidates } from './excel-parser'
import { elapsedLagDays, readDateStyle, weekdaysInclusive } from './field-values'
import type { ParsedSchedule } from './types'

type Row = (string | number | boolean | Date | null)[]
const csv = (rows: string[], name = 't.csv') => parseSpreadsheet(Buffer.from(rows.join('\n')), name, 's')
const d = (iso: string) => new Date(iso + 'T00:00:00Z')
async function xlsx(sheets: Record<string, Row[]>, edit?: (wb: ExcelJS.Workbook) => void) {
  const wb = new ExcelJS.Workbook()
  for (const [name, rows] of Object.entries(sheets)) { const ws = wb.addWorksheet(name); for (const r of rows) ws.addRow(r) }
  edit?.(wb)
  return parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()), 'book.xlsx', 's')
}
const by = (p: ParsedSchedule, code: string) => { const a = p.activities.find(x => x.activityId === code); if (!a) throw new Error(`missing ${code}: ${p.activities.map(x => x.activityId)}`); return a }
const dates = (p: ParsedSchedule) => p.activities.map(a => [a.activityId, a.earlyStart, a.earlyFinish])
const links = (p: ParsedSchedule) => { const c = new Map(p.activities.map(a => [a.id, a.activityId])); return p.relationships.map(r => `${c.get(r.predecessorId)} ${r.type}${r.lag ? (r.lag > 0 ? '+' : '') + r.lag : ''} ${c.get(r.successorId)}`).sort() }
const record = (p: ParsedSchedule, field: string | RegExp) => p.exceptions!.records.find(r => (typeof field === 'string' ? r.field === field : field.test(r.field)))
const finish = (p: ParsedSchedule) => completeSchedule({ activities: p.activities, relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, projectFinish: p.projectFinish, dataDate: p.dataDate })

describe('dates', () => {
  it('reads the whole file as day/month when some dates can only be that, and says so first', async () => {
    const p = await csv(['ID,Name,Duration,Start,Finish,Predecessors', 'A1,Mobilize,5,05/01/2026,09/01/2026,', 'A2,Excavate,10,12/01/2026,23/01/2026,A1', 'A3,Pour,10,26/01/2026,06/02/2026,A2'])
    expect(dates(p)).toEqual([['A1', '2026-01-05', '2026-01-09'], ['A2', '2026-01-12', '2026-01-23'], ['A3', '2026-01-26', '2026-02-06']])
    expect(p.warnings[0]).toMatch(/read as day\/month\/year.*23\/01\/2026 = January 23, 2026/)
    expect(record(p, 'Date order')).toMatchObject({ severity: 'warning', disposition: 'converted' })
    expect(finish(p).projectFinish).toBe('2026-02-06')
  })
  it('keeps month/day without a word when some dates can only be that', async () => {
    const p = await csv(['ID,Name,Duration,Start,Finish', 'A1,Mobilize,5,01/05/2026,01/09/2026', 'A2,Excavate,10,01/12/2026,01/23/2026'])
    expect(dates(p)[0]).toEqual(['A1', '2026-01-05', '2026-01-09'])
    expect(record(p, 'Date order')).toBeUndefined()
    expect(p.warnings.join(' ')).not.toMatch(/Dates were read|could be month/)
  })
  it('when every date could be either, the order that fits the durations wins and is named', async () => {
    const uk = await csv(['ID,Name,Duration,Start,Finish', 'A1,Mobilize,5,05/01/2026,09/01/2026', 'A2,Set out,4,06/01/2026,09/01/2026'])
    expect(dates(uk)).toEqual([['A1', '2026-01-05', '2026-01-09'], ['A2', '2026-01-06', '2026-01-09']])
    expect(uk.warnings[0]).toMatch(/read as day\/month\/year.*fits the durations/)
    const us = await csv(['ID,Name,Duration,Start,Finish', 'A1,Mobilize,5,01/05/2026,01/09/2026'])
    expect(dates(us)[0]).toEqual(['A1', '2026-01-05', '2026-01-09'])
    expect(us.warnings[0]).toMatch(/read as month\/day\/year/)
    const open = await csv(['ID,Name,Start', 'A1,Mobilize,01/05/2026'])
    expect(open.activities[0].earlyStart).toBe('2026-01-05')
    expect(open.warnings[0]).toMatch(/nothing in the file shows which/)
  })
  it('says when a file mixes both orders', () => {
    const r = readDateStyle([{ texts: ['13/01/2026', '01/14/2026'] }])
    expect(r.style.order).toBe('mdy')
    expect(r.note).toMatch(/mixes day\/month and month\/day/)
  })
  it('reads dd.mm.yyyy and n-n-yyyy', async () => {
    const p = await csv(['ID;Name;Duration;Start;Finish', 'A1;Aushub;5;05.01.2026;09.01.2026', 'A2;Beton;10;12.01.2026;23.01.2026'])
    expect(dates(p)).toEqual([['A1', '2026-01-05', '2026-01-09'], ['A2', '2026-01-12', '2026-01-23']])
    expect(p.warnings[0]).toMatch(/day\.month\.year/)
    expect(parseDateCell('11-02-2026')).toBe('2026-11-02')
    expect(parseDateCell('11-02-2026', { order: 'dmy', dots: 'dmy' })).toBe('2026-02-11')
  })
  it('never blanks an unreadable date without saying so', async () => {
    const p = await csv(['ID,Name,Duration,Start,Finish', 'A1,Mobilize,5,2026-01-05,TBD', 'A2,Order,5,Q3 2026,2026-08-07', 'A3,Later,5,N/A,-', 'A4,Bad,5,2026-02-30,2026-03-06'])
    expect(p.activities).toHaveLength(4)
    expect(record(p, 'Start')).toMatchObject({ severity: 'loss', count: 2, examples: ['A2 (Q3 2026)', 'A4 (2026-02-30)'] })
    expect(record(p, 'Finish')).toMatchObject({ severity: 'loss', count: 1, examples: ['A1 (TBD)'] })
    expect(p.warnings[0]).toMatch(/3 dates could not be read/)
  })
  it('warns when a column mixes real Excel dates and dates typed as text', async () => {
    const p = await xlsx({ S: [['ID', 'Name', 'Duration', 'Start'], ['A1', 'x', 5, d('2026-05-01')], ['A2', 'y', 5, '13/01/2026']] })
    expect(p.warnings.join(' ')).toMatch(/Start column mixes 1 real Excel date with 1 date typed as text/)
  })
})

describe('durations and units', () => {
  it('reads a decimal comma as a decimal', async () => {
    for (const [t, n] of [['2,5', 2.5], ['10,0', 10], ['1,5 days', 1.5], ['12,5', 12.5], ['1,250', 1250], ['1,234.5', 1234.5], ['1.234,5', 1234.5], ['10d 4h', 10.5], ['1,2,3', null]] as const) expect(parseDurationDays(t), t).toBe(n)
    const p = await csv(['ID;Name;Duration;Predecessors', 'A;Dig;2,5;', 'B;Pour;10,0;A', 'C;Cure;1,250;B'])
    expect(p.activities.map(a => a.duration)).toEqual([2.5, 10, 1.25])
    expect(record(p, 'Decimal comma')).toMatchObject({ severity: 'warning', count: 2 })
    expect(p.warnings.join(' ')).toMatch(/1,250 were read with a decimal comma \(1\.25\)/)
  })
  it('keeps 1,250 as a thousand where nothing uses a decimal comma', async () => {
    const p = await csv(['ID,Name,Duration', 'A,LOE,"1,250"', 'B,Pour,10'])
    expect(p.activities.map(a => a.duration)).toEqual([1250, 10])
  })
  it('reads weeks, months, hours, minutes and calendar days named in the title', async () => {
    const cases: [string, number, number][] = [['Duration (weeks)', 4, 20], ['Duration weeks', 4, 20], ['Duration in weeks', 4, 20], ['Duration [wks]', 4, 20], ['Duration (months)', 2, 40], ['Duration (hrs)', 40, 5], ['Duration (min)', 960, 2], ['Duration (calendar days)', 28, 20], ['Duration (days)', 4, 4]]
    for (const [title, n, days] of cases) {
      const p = await csv([`ID,Name,${title},Predecessors`, `A1,Dig,${n},`, `A2,Pour,${n},A1`])
      expect(p.activities.map(a => a.duration), title).toEqual([days, days])
      if (title !== 'Duration (days)') expect(record(p, `Column "${title}"`), title).toMatchObject({ disposition: 'converted', count: 2 })
    }
  })
  it('a value with its own unit keeps it, and the weeks file finishes on its own date', async () => {
    const p = await csv(['ID,Name,Duration (weeks),Start,Finish,Predecessors', 'A1,Dig,4,2026-03-02,2026-03-27,', 'A2,Pour,6,2026-03-30,2026-05-08,A1', 'A3,Strip,3d,2026-05-11,2026-05-13,A2'])
    expect(p.activities.map(a => a.duration)).toEqual([20, 30, 3])
    expect(finish(p).projectFinish).toBe('2026-05-13')
    expect(p.warnings[0]).toMatch(/is in weeks/)
  })
  it('names a unit it does not know instead of guessing quietly', async () => {
    const p = await csv(['ID,Name,Duration (shifts)', 'A1,Dig,4'])
    expect(p.activities[0].duration).toBe(4)
    expect(p.warnings[0]).toMatch(/"Duration \(shifts\)" is not one RunF9 knows/)
  })
  it('uses Baseline Duration only when there is no other duration', async () => {
    const both = await csv(['ID,Name,Baseline Duration,Duration', 'A1,Dig,10,30'])
    expect(both.activities[0].duration).toBe(30)
    const only = await csv(['ID,Name,Baseline Duration', 'A1,Dig,10'])
    expect(only.activities[0].duration).toBe(10)
    expect(only.warnings[0]).toMatch(/only duration column is Baseline Duration/)
  })
  it('converts elapsed durations, and says the durations look like weeks when the dates show it', async () => {
    expect(parseDurationDays('28 edays')).toBe(20)
    expect(parseDurationDays('4 ewks')).toBe(20)
    expect(parseDurationDays('1 emon')).toBe(21)
    const p = await csv(['ID,Name,Duration', 'A1,Cure,28 edays'])
    expect(record(p, 'Duration (elapsed)')!.examples).toEqual(['A1 (28 edays = 20 work days)'])
    const w = await csv(['ID,Name,Duration,Start,Finish', 'A1,Dig,4,2026-03-02,2026-03-27', 'A2,Pour,6,2026-03-30,2026-05-08'])
    expect(w.activities.map(a => a.duration)).toEqual([4, 6])
    expect(w.warnings[0]).toMatch(/2 of 2 durations do not fit.*look like weeks/)
  })
  it('a blank duration between two dates is their span, reported', async () => {
    const p = await csv(['ID,Name,Duration,Start,Finish', 'A1,Dig,,2026-03-02,2026-03-13', 'A2,Pour,??,2026-03-16,2026-03-20'])
    expect(p.activities.map(a => a.duration)).toEqual([10, 5])
    expect(record(p, 'Duration')).toMatchObject({ severity: 'warning', count: 2 })
  })
})

describe('logic written in cells', () => {
  it('splits lists without breaking decimal lags', async () => {
    const p = await csv(['ID,Name,Duration,Predecessors', '1,A,10,', '2,B,5,"1FS+1,5d"', '3,C,5,"1FS+2,2"', '4,D,5,"1FS+2,5;2SS"', '5,E,5,"1, 2; 3"'])
    expect(links(p)).toEqual(['1 FS+1.5 2', '1 FS+2 3', '1 FS+2.5 4', '1 FS 5', '2 FS 3', '2 FS 5', '2 SS 4', '3 FS 5'].sort())
    expect(p.warnings.join(' ')).not.toMatch(/Unresolved/)
  })
  it('converts percentage and elapsed lags, with the result in the report', async () => {
    const p = await csv(['ID,Name,Duration,Start,Finish,Predecessors', '1,Pour,10,2026-03-02,2026-03-13,', '2,Strip,5,,,1FS+50%', '3,Load,5,,,1FS+28 edays', '4,Fit,5,,,1SS+7ed'])
    expect(links(p)).toEqual(['1 FS+20 3', '1 FS+5 2', '1 SS+5 4'])
    expect(record(p, /percent lag/)!.examples).toEqual(['2: 1FS+50% = 5 work days'])
    expect(record(p, /elapsed lag/)!.examples).toEqual(['3: 1FS+28 edays = 20 work days', '4: 1SS+7ed = 5 work days'])
    const r = finish(p)
    expect(r.activities.find(a => a.activityId === '3')!.earlyStart).toBe('2026-04-13')
  })
  it('counts an elapsed lag from the predecessor date', () => {
    const cal = { id: 'c', name: 'c', workDays: [1, 2, 3, 4, 5] as (1 | 2 | 3 | 4 | 5)[], hoursPerDay: 8, holidays: [] }
    expect(elapsedLagDays(3, 'FS', { start: null, finish: '2026-03-13' }, cal)).toBe(1) // Friday + 3 = Monday evening
    expect(elapsedLagDays(3, 'FS', { start: null, finish: '2026-03-11' }, cal)).toBe(2) // Wednesday + 3 = Saturday
    expect(elapsedLagDays(-7, 'FS', { start: null, finish: '2026-03-13' }, cal)).toBe(-5)
    expect(elapsedLagDays(7, 'SS', { start: null, finish: null }, cal)).toBe(5)
  })
  it('reads P6 Predecessor Details and Successor Details', async () => {
    const p = await csv(['Activity ID,Activity Name,Original Duration,Predecessors,Predecessor Details,Successor Details', 'A1,Dig,5,,,A3: SS', 'A2,Pour,5,A1,"A1: FS 5",', 'A3,Cure,5,A2,"A2: FF 2, A1: SS",'])
    expect(links(p)).toEqual(['A1 FS+5 A2', 'A1 SS A3', 'A2 FF+2 A3'])
    expect(p.warnings.join(' ')).not.toMatch(/no logic/)
    const only = await csv(['Activity ID,Activity Name,Original Duration,Predecessor Details', 'A1,Dig,5,', 'A2,Pour,5,A1: FS 5'])
    expect(links(only)).toEqual(['A1 FS+5 A2'])
  })
  it('an unreadable lag is reported, not zeroed quietly', async () => {
    expect(predCandidates('1FS+3 foo')[0]).toMatchObject({ ref: '1', lag: 0, unreadable: true })
    const p = await csv(['ID,Name,Duration,Predecessors', '1,A,10,', '2,B,5,1FS+3 foo'])
    expect(record(p, 'Predecessors (lag)')).toMatchObject({ severity: 'warning', count: 1 })
  })
})

const MSP_HEAD = ['ID', 'Active', 'Task Mode', 'Name', 'Duration', 'Start', 'Finish', 'Predecessors', 'Outline Level']
describe('MS Project export with summary and inactive rows', () => {
  const rows: Row[] = [MSP_HEAD,
    [1, 'Yes', 'Auto Scheduled', 'Bldg', '15 days', d('2026-03-02'), d('2026-03-20'), '', 1],
    [2, 'Yes', 'Auto Scheduled', 'Excavate', '5 days', d('2026-03-02'), d('2026-03-06'), '', 2],
    [3, 'Yes', 'Auto Scheduled', 'Structure', '10 days', d('2026-03-09'), d('2026-03-20'), '2', 2],
    [4, 'Yes', 'Auto Scheduled', 'Footings', '5 days', d('2026-03-09'), d('2026-03-13'), '', 3],
    [5, 'Yes', 'Auto Scheduled', 'Columns', '5 days', d('2026-03-16'), d('2026-03-20'), '4', 3],
    [6, 'No', 'Auto Scheduled', 'Dropped option', '60 days', d('2026-03-09'), d('2026-05-29'), '2', 2],
    [7, 'Yes', 'Auto Scheduled', 'Handover', '0 days', d('2026-03-20'), d('2026-03-20'), '1,6', 1],
  ]
  it('imports only the work, with its WBS path and the summary logic applied to it', async () => {
    const p = await xlsx({ Task_Table1: rows })
    expect(p.activities.map(a => [a.activityId, a.name, a.wbs, a.duration])).toEqual([['2', 'Excavate', '1 Bldg', 5], ['4', 'Footings', '1.1 Structure', 5], ['5', 'Columns', '1.1 Structure', 5], ['7', 'Handover', '', 0]])
    expect(links(p)).toEqual(['2 FS 4', '2 FS 5', '2 FS 7', '4 FS 5', '4 FS 7', '5 FS 7'])
    const r = finish(p)
    expect(r.projectFinish).toBe('2026-03-20')
    expect(r.activities.every(a => a.totalFloat === 0)).toBe(true)
    expect(p.warnings.join(' ')).toMatch(/2 summary rows \(Bldg, Structure\)/)
    expect(p.warnings.join(' ')).toMatch(/1 inactive task was left out.*Dropped option/)
    expect(p.warnings.join(' ')).not.toMatch(/Unresolved/)
    expect(record(p, 'Grouping rows')).toMatchObject({ severity: 'warning', count: 2 })
  })
  it('without an ID column, logic still points at the MS Project row numbers', async () => {
    const p = await xlsx({ T: rows.map(r => r.slice(1)) })
    expect(p.activities.map(a => a.activityId)).toEqual(['2', '4', '5', '7'])
    expect(links(p)).toContain('4 FS 5')
  })
  it('does not trust the outline of a sorted sheet, and says so', async () => {
    const p = await xlsx({ T: [rows[0], rows[4], rows[1], rows[5], rows[2], rows[3], rows[7]] })
    expect(p.activities).toHaveLength(6)
    expect(p.warnings[0]).toMatch(/sorted or filtered/)
  })
  it('a Summary column of yes and no marks the summaries; one of text is the name', async () => {
    const p = await csv(['ID,Name,Duration,Summary,Predecessors', '1,Bldg,10,Yes,', '2,Dig,5,No,', '3,Pour,5,No,2'])
    expect(p.activities.map(a => a.name)).toEqual(['Dig', 'Pour'])
    const jira = await csv(['ID,Summary,Duration', 'A1,Dig footings,5', 'A2,Pour footings,5'])
    expect(jira.activities.map(a => a.name)).toEqual(['Dig footings', 'Pour footings'])
  })
})

describe('P6 layout with WBS bands', () => {
  it('reads bands with rolled-up values as the WBS, nested by their indentation', async () => {
    const p = await xlsx({ Activities: [
      ['Activity ID', 'Activity Name', 'Original Duration', 'Remaining Duration', 'Start', 'Finish', 'Total Float', 'Predecessors'],
      ['Harbor Tower', null, 20, 20, '02-Mar-26', '27-Mar-26', 0],
      ['  Foundations', null, 10, 10, '02-Mar-26', '13-Mar-26', 0],
      ['A1000', 'Excavate', 5, 5, '02-Mar-26', '06-Mar-26', 0, ''],
      ['A1010', 'Footings', 5, 5, '09-Mar-26', '13-Mar-26', 0, 'A1000'],
      ['  Structure', null, 10, 10, '16-Mar-26', '27-Mar-26', 0],
      ['A2000', 'Columns', 5, 5, '16-Mar-26', '20-Mar-26', 0, 'A1010'],
      ['A2010', 'Slab', 5, 5, '23-Mar-26', '27-Mar-26', 0, 'A2000'],
    ] })
    expect(p.activities.map(a => [a.activityId, a.wbs])).toEqual([['A1000', '1.1 Foundations'], ['A1010', '1.1 Foundations'], ['A2000', '1.2 Structure'], ['A2010', '1.2 Structure']])
    expect(links(p)).toEqual(['A1000 FS A1010', 'A1010 FS A2000', 'A2000 FS A2010'])
    expect(finish(p).projectFinish).toBe('2026-03-27')
    expect(p.warnings.join(' ')).toMatch(/3 rows without a name.*read as group titles/)
  })
  it('an activity that only lacks its name stays an activity', async () => {
    const p = await csv(['ID,Name,Duration,Predecessors', 'A1000,Dig,5,', 'A1010,,5,A1000', 'A1020,Pour,5,A1010'])
    expect(p.activities.map(a => a.activityId)).toEqual(['A1000', 'A1010', 'A1020'])
    expect(p.relationships).toHaveLength(2)
  })
})

describe('header on two rows', () => {
  const body = [['A1', 'Dig', '5', '2026-02-02', '2026-02-06', '2026-03-02', '2026-03-06', ''], ['A2', 'Pour', '5', '2026-02-09', '2026-02-13', '2026-03-09', '2026-03-13', 'A1']]
  const check = (p: ParsedSchedule) => {
    expect(p.activities.map(a => [a.activityId, a.baselineStart, a.baselineFinish, a.earlyStart, a.earlyFinish])).toEqual([['A1', '2026-02-02', '2026-02-06', '2026-03-02', '2026-03-06'], ['A2', '2026-02-09', '2026-02-13', '2026-03-09', '2026-03-13']])
    expect(links(p)).toEqual(['A1 FS A2'])
    expect(record(p, 'Two-row header')!.examples).toContain('Baseline Start')
  }
  it('CSV: group titles over blank cells', async () => {
    check(await csv([['Activity ID,Activity Name,Duration,Baseline,,Current,,Predecessors'], [',,,Start,Finish,Start,Finish,'], ...body.map(r => r.join(','))].flat()))
  })
  it('Excel: merged across and merged down', async () => {
    check(await xlsx({ S: [['Program'], ['Activity ID', 'Activity Name', 'Duration', 'Baseline', null, 'Current', null, 'Predecessors'], [null, null, null, 'Start', 'Finish', 'Start', 'Finish', null], ...body] }, wb => {
      const ws = wb.getWorksheet('S')!
      for (const m of ['D2:E2', 'F2:G2', 'A2:A3', 'B2:B3', 'C2:C3', 'H2:H3']) ws.mergeCells(m)
    }))
  })
  it('Planned and Actual groups; without a live group the plain columns are used', async () => {
    const p = await csv(['ID,Name,Planned,,Actual,', ',,Start,Finish,Start,Finish', 'A1,Dig,2026-03-02,2026-03-06,2026-03-03,', 'A2,Pour,2026-03-09,2026-03-13,,'])
    expect(by(p, 'A1')).toMatchObject({ earlyStart: '2026-03-02', earlyFinish: '2026-03-06', actualStart: '2026-03-03', status: 'in_progress' })
    const q = await csv(['ID,Name,Start,Finish,Baseline,', ',,,,Start,Finish', 'A1,Dig,2026-03-02,2026-03-06,2026-02-02,2026-02-06'])
    expect(by(q, 'A1')).toMatchObject({ earlyStart: '2026-03-02', baselineStart: '2026-02-02' })
  })
})

describe('which sheet', () => {
  const schedule: Row[] = [['Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish', 'Predecessors'], ['A1', 'Dig', 5, d('2026-03-02'), d('2026-03-06'), ''], ['A2', 'Pour', 5, d('2026-03-09'), d('2026-03-13'), 'A1']]
  it('reads the schedule, not the short table before it', async () => {
    const p = await xlsx({ Key: [['Milestone', 'Description', 'Finish'], ['M1', 'Handover', d('2026-03-13')]], Sched: schedule })
    expect(p.activities.map(a => a.activityId)).toEqual(['A1', 'A2'])
    expect(p.relationships).toHaveLength(1)
    expect(p.warnings[0]).toMatch(/Only worksheet "Sched" \(2 rows\) was read. Not imported: "Key" \(1 row\)/)
  })
  it('a longer sheet of assignments does not replace the activities', async () => {
    const p = await xlsx({ TASKRSRC: [['Activity ID', 'Resource Name', 'Start', 'Finish'], ...Array.from({ length: 30 }, (_, i): Row => [`A${(i % 2) + 1}`, `Crew ${i}`, d('2026-03-02'), d('2026-03-06')])], Sched: schedule })
    expect(p.activities.map(a => a.name)).toEqual(['Dig', 'Pour'])
  })
  it('phases on their own sheets are not joined, and the way to join them is given', async () => {
    const two = schedule.map((r, i) => (i ? [`B${i}`, ...r.slice(1, 5), ''] : r))
    const p = await xlsx({ 'Bldg A': schedule, 'Bldg B': two })
    expect(p.activities.map(a => a.activityId)).toEqual(['A1', 'A2'])
    expect(p.warnings[0]).toMatch(/"Bldg B" has the same columns with different activities.*put all rows on one sheet/)
    const upd = await xlsx({ 'Update 1': schedule, 'Update 2': schedule })
    expect(upd.warnings[0]).toMatch(/lists the same activities.*upload each as its own file/)
  })
})

describe('data date', () => {
  it('reads it above the table, in the same or the next cell, and from a column', async () => {
    const head = 'ID,Name,Duration,Actual Start,% Complete', row = 'A1,Dig,10,2026-03-02,50'
    for (const title of ['Data Date: 16-Mar-26', 'Data Date,2026-03-16', 'Status Date:,,3/16/2026', 'Schedule as of March 16; 2026'.replace(';', ' '), '"Progress as of March 16, 2026"']) {
      const p = await csv(['Clinic', title, head, row])
      expect(p.dataDate, title).toBe('2026-03-16')
      expect(p.needsDataDate).toBe(false)
    }
    const col = await csv([`${head},Data Date`, `${row},2026-03-16`, 'A2,Pour,5,,,2026-03-16'])
    expect(col.dataDate).toBe('2026-03-16')
  })
  it('asks for it when the sheet shows progress and has none', async () => {
    const p = await csv(['ID,Name,Duration,Actual Start', 'A1,Dig,10,2026-03-02', 'A2,Pour,5,'])
    expect(p.dataDate).toBeNull()
    expect(p.needsDataDate).toBe(true)
    expect(p.warnings[0]).toMatch(/progress but no data date/)
    for (const rows of [['A1,Dig,10,'], ['A1,Dig,10,2026-03-02,2026-03-13']]) expect((await csv(['ID,Name,Duration,Actual Start,Actual Finish', ...rows])).needsDataDate).toBe(false)
  })
  it('does not choose between different dates, and flags actual dates after it', async () => {
    const p = await csv(['ID,Name,Duration,Data Date', 'A1,Dig,10,2026-03-02', 'A2,Pour,5,2026-04-02'])
    expect(p.dataDate).toBeNull()
    expect(record(p, 'Data date')).toMatchObject({ severity: 'loss' })
    const late = await csv(['Data Date: 2026-03-01', 'ID,Name,Duration,Actual Start', 'A1,Dig,10,2026-03-09'])
    expect(late.warnings.join(' ')).toMatch(/data date is 03\/01\/2026, but the sheet has actual dates up to 03\/09\/2026/)
  })
})

describe('cells without a value', () => {
  it('errors and uncalculated formulas are reported, not read as blanks', async () => {
    const p = await xlsx({ S: [['ID', 'Name', 'Duration', 'Notes'], ['A1', 'Dig', null, null], ['A2', 'Pour', null, null], ['A3', 'Strip', null, null]] }, wb => {
      const ws = wb.getWorksheet('S')!
      ws.getCell('C2').value = { formula: 'B9*2', result: 4 }
      ws.getCell('C3').value = { formula: 'B9*2' } as ExcelJS.CellFormulaValue
      ws.getCell('C4').value = { error: '#REF!' }
      ws.getCell('D3').value = { error: '#N/A' }
    })
    expect(p.activities.map(a => a.duration)).toEqual([4, 0, 0])
    expect(record(p, 'Cells without a value')).toMatchObject({ severity: 'loss', count: 2, examples: ['row 3, Duration (formula not calculated)', 'row 4, Duration (#REF!)'] })
  })
})

describe('the import report', () => {
  it('lists losses first, then the guesses that change the whole file', async () => {
    const p = await csv(['ID,Name,Duration (weeks),Start,Calendar,Colour', 'A1,Dig,1,05/01/2026,5 Day,red', 'A2,Pour,1,TBD,5 Day,blue'])
    expect(p.exceptions!.records.slice(0, 3).map(r => r.field)).toEqual(['Start', 'Column "Duration (weeks)"', 'Date order'])
  })
})

describe('a clean conventional file', () => {
  it('imports without a single alarming message', async () => {
    const p = await csv(['Activity ID,Activity Name,Original Duration,Start,Finish,Total Float,Predecessors', 'A1000,Start,0,02-Mar-26,02-Mar-26,0,', 'A1010,Dig,10,02-Mar-26,13-Mar-26,0,A1000', 'A1020,Pour,5,16-Mar-26,20-Mar-26,0,A1010 FS'])
    expect(p.warnings).toEqual([])
    expect(p.exceptions!.records.map(r => r.severity)).toEqual(['info'])
    expect(dates(p)).toEqual([['A1000', '2026-03-02', '2026-03-02'], ['A1010', '2026-03-02', '2026-03-13'], ['A1020', '2026-03-16', '2026-03-20']])
  })
  it('counts weekdays like the calendar does', () => {
    expect(weekdaysInclusive('2026-03-02', '2026-03-13')).toBe(10)
    expect(weekdaysInclusive('2026-03-07', '2026-03-08')).toBe(0)
    expect(weekdaysInclusive('2026-03-06', '2026-03-09')).toBe(2)
  })
})
