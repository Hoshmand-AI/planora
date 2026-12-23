// Ordinary contractor files that were read as the wrong schedule: an extract instead of the full sheet, the previous
// update's dates instead of the current ones, a floor number as a duration, and WBS headings as work.
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { parseSpreadsheet } from './excel-parser'
import { parsePdfText } from './pdf-parser'
import { isOldCopyName } from './sheet-pick'
import type { ParsedSchedule } from './types'

type Row = (string | number | Date | null)[]
const d = (iso: string) => new Date(iso + 'T00:00:00Z')
const csv = (...rows: string[]) => parseSpreadsheet(Buffer.from(rows.join('\n')), 't.csv', 's')
async function xlsx(sheets: Record<string, Row[]>) {
  const wb = new ExcelJS.Workbook()
  for (const [name, rows] of Object.entries(sheets)) { const ws = wb.addWorksheet(name); for (const r of rows) ws.addRow(r) }
  return parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()), 'book.xlsx', 's')
}
const record = (p: ParsedSchedule, field: string) => p.exceptions!.records.find(r => r.field === field)
const dates = (p: ParsedSchedule) => p.activities.map(a => [a.earlyStart, a.earlyFinish])

describe('the full schedule wins over an extract of it, whatever its name', () => {
  const HEAD: Row = ['Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish']
  const rows = (n: number, step = 1, prefix = 'A'): Row[] => Array.from({ length: n }, (_, i): Row => [`${prefix}${1000 + i * step * 10}`, `${prefix} work ${i * step}`, 5, d('2026-03-02'), d('2026-03-06')])
  const list = (n: number, step = 1, prefix = 'A'): Row[] => [HEAD, ...rows(n, step, prefix)]
  const logic = (n: number): Row[] => [[...HEAD, 'Predecessors'], ...rows(n).map((r, i): Row => [...r, i ? `A${1000 + (i - 1) * 10}` : null])]

  it('Baseline Schedule and Milestones', async () => {
    expect((await xlsx({ 'Baseline Schedule': list(40), Milestones: list(10, 4) })).activities).toHaveLength(40)
  })
  it('BL01 Schedule with logic and Critical Path without', async () => {
    const p = await xlsx({ 'BL01 Schedule': logic(40), 'Critical Path': list(12, 3) })
    expect([p.activities.length, p.relationships.length]).toEqual([40, 39])
  })
  it('Baseline and Three week lookahead', async () => {
    expect((await xlsx({ Baseline: list(40), 'Three week lookahead': list(9) })).activities).toHaveLength(40)
  })
  it('Schedule w BL and Look Ahead; the current dates are read', async () => {
    const full: Row[] = [[...HEAD, 'BL Start', 'BL Finish'], ...rows(20).map((r): Row => [...r, d('2026-02-02'), d('2026-02-06')])]
    const p = await xlsx({ 'Schedule w BL': full, 'Look Ahead': list(4) })
    expect(p.activities).toHaveLength(20)
    expect(p.activities[0]).toMatchObject({ earlyStart: '2026-03-02', baselineStart: '2026-02-02' })
  })
  it('Backup Power and Lookahead', async () => {
    expect((await xlsx({ 'Backup Power': list(20), Lookahead: list(4) })).activities).toHaveLength(20)
  })
  it('also when the extract is long, comes first, or holds other work', async () => {
    expect((await xlsx({ Baseline: list(40), 'Critical Path': list(26) })).activities).toHaveLength(40)
    expect((await xlsx({ 'Critical Path': list(26), 'Baseline Schedule': list(40) })).activities).toHaveLength(40)
    expect((await xlsx({ Baseline: list(40), 'Longest path': list(36) })).activities).toHaveLength(40)
    expect((await xlsx({ Baseline: list(40), Procurement: list(30, 1, 'P') })).activities).toHaveLength(40)
  })
  it('a current sheet of about the same schedule still replaces the baseline', async () => {
    const start = async (sheets: Record<string, Row[]>) => (await xlsx(sheets)).activities.length
    expect(await start({ Baseline: list(40), 'Update 5': list(38) })).toBe(38)
    expect(await start({ Baseline: list(40), Current: list(24) })).toBe(24)
    expect(await start({ Baseline: list(40), Sheet2: list(44) })).toBe(44)
    expect(await start({ Baseline: list(40), 'Current Schedule': list(39, 1, 'NEW-') })).toBe(39)
    expect(await start({ 'Schedule backup': list(40), Schedule: list(39) })).toBe(39)
  })
  it('tells an old copy from a comparison and from a building', () => {
    for (const n of ['Baseline', 'BL01 Schedule', 'Old_v1', 'Prior Update', 'Backup', 'Schedule backup', 'Backup 03-02', 'Backup copy']) expect(isOldCopyName(n), n).toBe(true)
    for (const n of ['Schedule w BL', 'Schedule w/ BL', 'Update with Baseline', 'Current vs Baseline', 'Update vs. BL1', 'Baseline vs Current', 'Baseline Comparison', 'Backup Power', 'Backup Generator', 'Schedule']) expect(isOldCopyName(n), n).toBe(false)
  })
})

describe('two groups of dates', () => {
  const book = (a: string, b: string) => xlsx({ S: [[null, null, null, a, null, b, null], ['ID', 'Task', 'Duration', 'Start', 'Finish', 'Start', 'Finish'], ['A1', 'Dig', 5, d('2026-03-02'), d('2026-03-06'), d('2026-03-09'), d('2026-03-13')]] })
  const OLD = [['2026-03-02', '2026-03-06']], NEW = [['2026-03-09', '2026-03-13']]
  it('the current ones are read, on either side, in Excel and CSV', async () => {
    for (const [prev, now] of [['Previous Update', 'Current Update'], ['Prior Forecast', 'Current Forecast'], ['Last Update', 'This Update'], ['Last Month', 'This Month'], ['Previous Schedule', 'Current Schedule'], ['Previous', 'Revised'], ['Old', 'New'], ['Prior Update', 'March']]) {
      const p = await book(prev, now)
      expect(dates(p), prev).toEqual(NEW)
      expect(p.warnings.join(' '), prev).not.toMatch(/do not say which dates/)
      expect(dates(await book(now, prev)), now).toEqual(OLD)
      expect(dates(await csv(`ID,Task,Duration,${prev},,${now},`, ',,,Start,Finish,Start,Finish', 'A1,Dig,5,2026-03-02,2026-03-06,2026-03-09,2026-03-13')), `CSV ${prev}`).toEqual(NEW)
    }
  })
  it('a previous baseline does not replace the baseline', async () => {
    const p = await csv('ID,Task,Duration,Previous Baseline,,Baseline,,Current,', ',,,Start,Finish,Start,Finish,Start,Finish', 'A1,Dig,5,2026-01-05,2026-01-09,2026-02-02,2026-02-06,2026-03-02,2026-03-06')
    expect(p.activities[0]).toMatchObject({ baselineStart: '2026-02-02', earlyStart: '2026-03-02' })
  })
  it('previous dates next to a baseline are still better than none', async () => {
    const p = await csv('ID,Task,Duration,Baseline,,Previous Update,', ',,,Start,Finish,Start,Finish', 'A1,Dig,5,2026-02-02,2026-02-06,2026-03-02,2026-03-06')
    expect(p.activities[0]).toMatchObject({ baselineStart: '2026-02-02', earlyStart: '2026-03-02' })
  })
  it('when the titles do not tell, the first warning names the group used and the one left out', async () => {
    for (const [a, b] of [['Rev 1', 'Rev 2'], ['February Update', 'March Update']]) {
      const p = await book(a, b)
      expect(dates(p)).toEqual(OLD)
      expect(p.warnings[0]).toBe(`The titles "${a}" and "${b}" do not say which dates are the current ones. The dates under "${a}" were used; those under "${b}" were not imported. If that is wrong, keep only the current dates and upload again.`)
      expect(record(p, 'Which dates are current')).toMatchObject({ severity: 'loss', examples: [b] })
    }
  })
})

describe('numbers in a print', () => {
  const TABLE = [
    'A1000 Pour Level 1 5 02-Jun-26 08-Jun-26 3', 'A1010 Pour Level 2 5 02-Jun-26 08-Jun-26 3', 'A1020 Pour Level 3 5 02-Jun-26 08-Jun-26 3', 'A1030 Pour Level 4 5 02-Jun-26 08-Jun-26 3',
    'A1040 Pour Level 5 5 02-Jun-26 08-Jun-26 3', 'A1050 Pour Level 6 5 02-Jun-26 08-Jun-26 3', 'A1060 Pour Level 7 5 02-Jun-26 08-Jun-26 3', 'A1070 Pour Level 8 5 02-Jun-26 08-Jun-26 3',
    'A1080 Strip forms 5 02-Jun-26 08-Jun-26 3', 'A1090 Clean up 5 02-Jun-26 08-Jun-26 3',
  ]
  const names = [...Array.from({ length: 8 }, (_, i) => `Pour Level ${i + 1}`), 'Strip forms', 'Clean up']
  it('a floor number stays in the name, with known, unknown or no titles', () => {
    for (const title of ['Activity ID Description Days Start Finish Float', 'Activity ID Activity Name Dur Start Finish Float', 'Activity ID Activity Name Duration (days) Start Finish Total Float (d)', 'Activity ID Activity Name Zeit Start Finish Float', '']) {
      const p = parsePdfText([title, ...TABLE].join('\n'), 's')
      expect(p.activities.map(a => a.name), title).toEqual(names)
      expect(p.activities.every(a => a.duration === 5 && a.remainingDuration === 5 && a.totalFloat === 3), title).toBe(true)
      expect(p.warnings.join(' '), title).not.toMatch(/do not fit|after the dates/)
    }
  })
  it('also for a single row', () => {
    const p = parsePdfText('A1010 Excavate Area 2 5 09-Mar-26 13-Mar-26 0', 's')
    expect(p.activities[0]).toMatchObject({ name: 'Excavate Area 2', duration: 5, remainingDuration: 5 })
  })
  it('original and remaining durations without titles are both read', () => {
    const p = parsePdfText(['A1 Pour Level 2 5 5 02-Mar-26 06-Mar-26 0', 'A2 Pour Level 3 5 5 09-Mar-26 13-Mar-26 0', 'A3 Pour Level 4 10 4 16-Mar-26 A 27-Mar-26 0', 'A4 Strip 5 0 02-Feb-26 A 06-Feb-26 A 0'].join('\n'), 's')
    expect(p.activities.map(a => [a.name, a.duration, a.remainingDuration])).toEqual([['Pour Level 2', 5, 5], ['Pour Level 3', 5, 5], ['Pour Level 4', 10, 4], ['Strip', 5, 0]])
  })
  it('without a duration column, the number at the end of a name is not one', () => {
    for (const title of ['Task Name Start Finish', '']) {
      const p = parsePdfText([title, 'A1 Mobilize 02-Mar-26 13-Mar-26', 'A2 Pour Level 2 16-Mar-26 27-Mar-26', 'A3 Pour Level 3 16-Mar-26 27-Mar-26'].join('\n'), 's')
      expect(p.activities.map(a => [a.name, a.duration]), title).toEqual([['Mobilize', 10], ['Pour Level 2', 10], ['Pour Level 3', 10]])
    }
  })
  it('a number column that is not read does not end up in the name', () => {
    const p = parsePdfText('Activity ID Activity Name Original Duration At Completion Duration Start Finish Total Float\nA1 Pour Level 2 5 6 02-Mar-26 06-Mar-26 1\nA2 Strip 5 6 09-Mar-26 13-Mar-26 1', 's')
    expect(p.activities.map(a => [a.name, a.duration, a.totalFloat])).toEqual([['Pour Level 2', 5, 1], ['Strip', 5, 1]])
  })
  it('durations that do not fit the printed dates are the first warning', () => {
    const p = parsePdfText('Activity ID Activity Name Dur Start Finish Float\nA1 Dig 2 02-Mar-26 13-Mar-26 0\nA2 Pour 4 16-Mar-26 10-Apr-26 0\nA3 Cure 3 13-Apr-26 01-May-26 0', 's')
    expect(p.warnings[0]).toMatch(/3 of 3 durations do not fit the file's own dates .*look like weeks/)
    expect(record(p, 'Duration against dates')).toMatchObject({ count: 3 })
  })
  it('numbers after the dates that nothing names are reported', () => {
    const p = parsePdfText('Activity ID Activity Name Dur Start Finish Puffer\nA1 Dig 5 02-Mar-26 06-Mar-26 7\nA2 Pour 5 09-Mar-26 13-Mar-26 7', 's')
    expect(p.activities.map(a => a.totalFloat)).toEqual([0, 0])
    expect(p.warnings.join(' ')).toMatch(/Numbers printed after the dates of 2 rows were not imported.*A1 \(7\)/)
    expect(record(p, 'Numbers after the dates')).toMatchObject({ severity: 'loss', count: 2 })
  })
})

describe('headings of a "WBS | Task Name" outline', () => {
  const HEAD: Row = ['WBS', 'Task Name', 'Duration', 'Start', 'Finish', 'Predecessors']
  const BODY: Row[] = [[1, 'Site', null, d('2026-03-02'), d('2026-03-13')], [1.1, 'Clear', 5, d('2026-03-02'), d('2026-03-06')], [1.2, 'Dig', 5, d('2026-03-09'), d('2026-03-13'), '2'], [2, 'Structure', null, d('2026-03-16'), d('2026-03-20')], [2.1, 'Steel', 5, d('2026-03-16'), d('2026-03-20'), '1']]
  it('are not work, and logic still points at the row numbers', async () => {
    const p = await xlsx({ S: [HEAD, ...BODY] })
    expect(p.activities.map(a => [a.name, a.duration, a.wbs])).toEqual([['Clear', 5, '1 Site'], ['Dig', 5, '1 Site'], ['Steel', 5, '2 Structure']])
    const name = new Map(p.activities.map(a => [a.id, a.name]))
    // Row 1 is the Site heading: a link to it is a link to the work under it.
    expect(p.relationships.map(r => `${name.get(r.predecessorId)} > ${name.get(r.successorId)}`).sort()).toEqual(['Clear > Dig', 'Clear > Steel', 'Dig > Steel'])
    expect(p.warnings.join(' ')).toMatch(/2 summary rows \(Site, Structure\)/)
  })
  it('nested, written 1.0, and without a duration column', async () => {
    const p = await csv('WBS,Task Name,Duration,Start,Finish', '1.0,Site,,2026-03-02,2026-03-13', '1.1,Earthwork,,2026-03-02,2026-03-13', '1.1.1,Clear,5,2026-03-02,2026-03-06', '1.1.2,Dig,5,2026-03-09,2026-03-13')
    expect(p.activities.map(a => [a.name, a.wbs])).toEqual([['Clear', '1.1 Earthwork'], ['Dig', '1.1 Earthwork']])
    const q = await csv('WBS,Task Name,Start,Finish', '1,Site,2026-03-02,2026-03-13', '1.1,Clear,2026-03-02,2026-03-06', '1.2,Dig,2026-03-09,2026-03-13')
    expect(q.activities.map(a => [a.name, a.duration])).toEqual([['Clear', 5], ['Dig', 5]])
  })
  it('whose dates do not sum up their rows stay, with no days of their own, and are named', async () => {
    const p = await csv('WBS,Task Name,Duration,Start,Finish', '1,Site,,2026-03-02,2026-03-27', '1.1,Clear,5,2026-03-02,2026-03-06', '1.2,Dig,5,2026-03-09,2026-03-13')
    expect(p.activities.map(a => [a.name, a.duration])).toEqual([['Site', 0], ['Clear', 5], ['Dig', 5]])
    expect(p.warnings.join(' ')).toMatch(/1 row without a duration \(Site\).*imported with 0 days/)
  })
  it('a P6 sheet, where the WBS cell is the activity\'s group, is not an outline', async () => {
    const p = await csv('Activity ID,Activity Name,WBS,Duration,Start,Finish', 'A0,Site management,1,,2026-03-02,2026-03-20', 'A1,Clear,1.1,5,2026-03-02,2026-03-06', 'A2,Dig,1.1,5,2026-03-09,2026-03-13', 'A3,Pour,1.1,5,2026-03-16,2026-03-20')
    expect(p.activities.map(a => [a.activityId, a.duration, a.wbs])).toEqual([['A0', 15, '1'], ['A1', 5, '1.1'], ['A2', 5, '1.1'], ['A3', 5, '1.1']])
  })
})
