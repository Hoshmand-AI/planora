// Ordinary files that a more capable reader must not misread: sheet titles above the table, WBS levels, three-decimal
// lags, baseline and hidden sheets, rows with a missing cell, several data dates, unusual IDs in a print, and RunF9's
// own exports read back.
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import type { AnswerValue } from '@/lib/planning/types'
import { generateSchedule } from '@/lib/planning/generator'
import { exportImportXlsx, exportP6LayoutXlsx } from '@/lib/export/xlsx'
import { exportPdf } from '@/lib/export/pdf'
import { parseSpreadsheet, predCandidates } from './excel-parser'
import { agreedDataDate, calendarSpanWorkDays, findDataDates, parseDateCell, parseDurationDays, parseNumber, readDateStyle } from './field-values'
import { parsePDF, parsePdfText } from './pdf-parser'
import { parseScheduleFile } from './index'
import { sniffFile } from './text-decode'
import { zip } from './__fixtures__/zip'
import type { ParsedSchedule } from './types'

type Row = (string | number | Date | null)[]
const csv = (...rows: string[]) => parseSpreadsheet(Buffer.from(rows.join('\n')), 't.csv', 's')
const d = (iso: string) => new Date(iso + 'T00:00:00Z')
async function xlsx(sheets: Record<string, Row[]>, edit?: (wb: ExcelJS.Workbook) => void) {
  const wb = new ExcelJS.Workbook()
  for (const [name, rows] of Object.entries(sheets)) { const ws = wb.addWorksheet(name); for (const r of rows) ws.addRow(r) }
  edit?.(wb)
  return parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()), 'book.xlsx', 's')
}
const ids = (p: ParsedSchedule) => p.activities.map(a => a.activityId)
const by = (p: ParsedSchedule, code: string) => { const a = p.activities.find(x => x.activityId === code); if (!a) throw new Error(`missing ${code}: ${ids(p)}`); return a }
const links = (p: ParsedSchedule) => { const c = new Map(p.activities.map(a => [a.id, a.activityId])); return p.relationships.map(r => `${c.get(r.predecessorId)} ${r.type}${r.lag ? `+${r.lag}` : ''} ${c.get(r.successorId)}`).sort() }
const record = (p: ParsedSchedule, field: string) => p.exceptions!.records.find(r => r.field === field)

describe('a sheet title above the header', () => {
  const HEAD = ['Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish', 'Predecessors']
  const BODY = [['A1000', 'Mobilize', 5, '2026-03-02', '2026-03-06', null], ['A1010', 'Dig', 5, '2026-03-09', '2026-03-13', 'A1000']]
  const check = (p: ParsedSchedule, title: string) => {
    expect(by(p, 'A1000'), title).toMatchObject({ earlyStart: '2026-03-02', earlyFinish: '2026-03-06', baselineStart: null, baselineFinish: null, lateStart: null, actualStart: null, duration: 5 })
    expect(p.relationships, title).toHaveLength(1)
    expect(p.warnings.join(' '), title).not.toMatch(/Baseline Duration/)
    expect(record(p, 'Two-row header'), title).toBeUndefined()
  }
  const TITLES = ['Riverside Tower - Baseline Schedule', 'Original Contract Schedule', 'Target Milestone Schedule', 'Late Shift Works', 'Actual Progress Report', 'Current Schedule']
  it('merged over the table, or over part of it, does not name the columns', async () => {
    for (const title of TITLES) for (const over of ['A1:F1', 'C1:E1', 'B1:F1', 'C1:F1']) {
      check(await xlsx({ S: [[], HEAD, ...BODY] }, wb => { const ws = wb.getWorksheet('S')!; ws.mergeCells(over); ws.getCell(over.split(':')[0]).value = title }), `${title} over ${over}`)
    }
  })
  it('centred in a CSV, alone or next to a revision', async () => {
    for (const title of TITLES) for (const row of [`,,${title},,,`, `${title},,,,,`, `,,${title},,,Rev 3`]) {
      check(await csv(row, HEAD.join(','), ...BODY.map(r => r.map(c => c ?? '').join(','))), row)
    }
  })
  it('above a real two-row header, both are read', async () => {
    const p = await csv('Baseline Schedule,,,,,,', 'ID,Name,Duration,Baseline,,Current,', ',,,Start,Finish,Start,Finish', 'A1,Dig,5,2026-02-02,2026-02-06,2026-03-02,2026-03-06')
    expect(by(p, 'A1')).toMatchObject({ earlyStart: '2026-03-02', baselineStart: '2026-02-02', baselineFinish: '2026-02-06' })
  })
})

describe('levels that are not an outline', () => {
  const body = ['A1,Mobilize,2,5,', 'A2,Dig footings,3,10,A1', 'A3,Permit,2,5,A2', 'A4,Steel,3,20,A3']
  it('WBS Level and Task Level say nothing about summaries', async () => {
    for (const title of ['WBS Level', 'Task Level', 'Indent Level']) {
      const p = await csv(`Activity ID,Activity Name,${title},Duration,Predecessors`, ...body)
      expect(ids(p), title).toEqual(['A1', 'A2', 'A3', 'A4'])
      expect(links(p), title).toEqual(['A1 FS A2', 'A2 FS A3', 'A3 FS A4'])
    }
  })
  it('an Outline Level without dates does not remove rows with a duration and logic of their own', async () => {
    const p = await csv('Activity ID,Activity Name,Outline Level,Duration,Predecessors', ...body)
    expect(ids(p)).toEqual(['A1', 'A2', 'A3', 'A4'])
    expect(p.relationships).toHaveLength(3)
  })
  it('one row that does not span the rows under it is enough to reject the outline', async () => {
    const p = await csv('Activity ID,Activity Name,Outline Level,Duration,Start,Finish,Predecessors', 'A1,Mobilize,1,5,2026-03-02,2026-03-06,', 'A2,Dig,2,10,2026-03-09,2026-03-20,A1', 'A3,Pour,2,5,2026-03-23,2026-03-27,A2')
    expect(ids(p)).toEqual(['A1', 'A2', 'A3'])
    expect(links(p)).toEqual(['A1 FS A2', 'A2 FS A3'])
    expect(p.warnings[0]).toMatch(/outline levels do not fit/)
  })
  it('an MS Project outline without dates keeps its summaries as the WBS', async () => {
    const p = await csv('ID,Name,Outline Level,Duration,Predecessors', '1,Bldg,1,10 days,', '2,Dig,2,5 days,', '3,Pour,2,5 days,2')
    expect(ids(p)).toEqual(['2', '3'])
    expect(p.activities[0].wbs).toBe('1 Bldg')
  })
})

describe('numbers with three decimals', () => {
  it('a point stays a decimal point in lags, durations and float', async () => {
    const p = await csv('Activity ID,Activity Name,Duration,Predecessors', 'A1,Dig,5,', 'A2,Pour,2.125,A1FS+0.125d', 'A3,Cure,5,A2 FS+2.375 d', 'A4,Strip,5,A3FS+1.250d')
    expect(links(p)).toEqual(['A1 FS+0.13 A2', 'A2 FS+2.38 A3', 'A3 FS+1.25 A4'])
    expect(by(p, 'A2').duration).toBeCloseTo(2.13, 1)
    expect(predCandidates('A3FS+1.250d')[0].lag).toBe(1.25)
  })
  it('a semicolon alone does not make a point a thousands separator', async () => {
    const p = await csv('ID;Name;Duration;Total Float', 'A;Dig;2.125;0.125', 'B;Pour;10;1')
    expect(by(p, 'A')).toMatchObject({ duration: 2.13, totalFloat: 0.13 })
  })
  it('a proven decimal comma does, never for 0.125, and it is reported', async () => {
    const p = await csv('ID;Name;Duration;Total Float', 'A;Dig;2,5;0.125', 'B;LOE;1.250;1')
    expect(p.activities.map(a => [a.duration, a.totalFloat])).toEqual([[2.5, 0.13], [1250, 1]])
    expect(p.warnings.join(' ')).toMatch(/1\.250 were read with the point as a thousands separator/)
    expect(record(p, 'Point as thousands')).toMatchObject({ severity: 'warning', count: 1, examples: ['B (1.250)'] })
    expect([parseNumber('0,125'), parseNumber('1,250'), parseNumber('1.234.567', { decimalComma: true })]).toEqual([0.125, 1250, 1234567])
  })
})

describe('which sheet is the schedule', () => {
  const HEAD: Row = ['Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish']
  const list = (n: number): Row[] => [HEAD, ...Array.from({ length: n }, (_, i): Row => [`A${1000 + i * 10}`, `Work ${i}`, 5, d('2026-03-02'), d('2026-03-06')])]
  it('a longer baseline, hidden or old copy does not replace the current sheet, in either order', async () => {
    expect((await xlsx({ Current: list(6), Baseline: list(7) })).activities).toHaveLength(6)
    expect((await xlsx({ Update: list(6), 'Sheet 2': list(7) })).activities).toHaveLength(6)
    expect((await xlsx({ Baseline: list(7), Current: list(6) })).activities).toHaveLength(6)
    expect((await xlsx({ 'Old_v1': list(7), Current: list(6) })).activities).toHaveLength(6)
    for (const state of ['hidden', 'veryHidden'] as const) for (const order of [['Plan', 'Copy'], ['Copy', 'Plan']]) {
      const p = await xlsx(Object.fromEntries(order.map(n => [n, list(n === 'Plan' ? 6 : 60)])), wb => { wb.getWorksheet('Copy')!.state = state })
      expect(p.activities, `${state} ${order}`).toHaveLength(6)
    }
  })
  it('a short extract before the schedule still gives way to it, also when the schedule is named Baseline', async () => {
    expect((await xlsx({ Milestones: list(3), Schedule: list(40) })).activities).toHaveLength(40)
    expect((await xlsx({ Milestones: list(3), 'Baseline schedule': list(40) })).activities).toHaveLength(40)
  })
  it('a hidden sheet is read when it is the only one', async () => {
    expect((await xlsx({ Notes: [['Hello']], Plan: list(4) }, wb => { wb.getWorksheet('Plan')!.state = 'hidden' })).activities).toHaveLength(4)
  })
})

describe('rows with a missing cell', () => {
  const HEAD = 'Activity ID,Activity Name,Duration,Start,Finish'
  it('stay activities unless their dates sum up the rows below', async () => {
    const p = await csv(HEAD, 'A1000,Dig,5,3/2/2026,3/6/2026', 'A1010,Pour,10,3/9/2026,3/20/2026', 'MS-100,,15,3/23/2026,4/10/2026', 'A1020,Strip,10,4/13/2026,4/24/2026', ',Closeout permit,10,4/13/2026,4/24/2026', 'A1030,Paint,10,4/13/2026,4/24/2026')
    expect(p.activities).toHaveLength(6)
    expect(by(p, 'MS-100').duration).toBe(15)
    expect(p.activities.some(a => a.name === 'Closeout permit')).toBe(true)
    expect(by(p, 'A1020').wbs).toBe('')
    const q = await csv(HEAD, 'A1,Dig,5,3/2/2026,3/6/2026', ',Inspection,1,3/9/2026,3/9/2026', 'A2,Pour,1,3/9/2026,3/9/2026', 'A3,Cure,5,3/10/2026,3/16/2026')
    expect(q.activities).toHaveLength(4)
  })
  it('a guessed title is reported as a loss', async () => {
    const p = await csv(HEAD, ',Foundations,10,2026-03-02,2026-03-13', 'A1,Dig,5,2026-03-02,2026-03-06', 'A2,Pour,5,2026-03-09,2026-03-13')
    expect(ids(p)).toEqual(['A1', 'A2'])
    expect(record(p, 'Rows taken as group titles')).toMatchObject({ severity: 'loss', count: 1, examples: ['Foundations'] })
  })
  it('one activity under a title is enough when the title is indented or bold', async () => {
    const rows: Row[] = [['Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish'], ['Foundations', null, 5, '2026-03-02', '2026-03-06'], ['A1', 'Dig', 5, '2026-03-02', '2026-03-06'], ['A2', 'Pour', 5, '2026-03-09', '2026-03-13'], ['A3', 'Cure', 5, '2026-03-16', '2026-03-20']]
    expect((await xlsx({ S: rows })).activities).toHaveLength(4)
    expect(ids(await xlsx({ S: rows }, wb => { wb.getWorksheet('S')!.getRow(2).font = { bold: true } }))).toEqual(['A1', 'A2', 'A3'])
  })
  it('an activity with only its duration missing keeps its place', async () => {
    const p = await csv(HEAD, 'A1,Dig,5,2026-03-02,2026-03-06', 'MS-01,Turnover,,2026-03-06,2026-03-06', 'LOE-1,Site management,,2026-03-02,2026-04-30', 'A2,Pour,5,2026-03-09,2026-03-13', 'A3,Cure,5,2026-03-16,2026-03-20')
    expect(ids(p)).toEqual(['A1', 'MS-01', 'LOE-1', 'A2', 'A3'])
  })
})

describe('the data date among other dates', () => {
  const HEAD = 'ID,Name,Duration,Actual Start', ROWS = ['A1,Dig,10,2026-02-02', 'A2,Pour,5,']
  it('skips previous, baseline and contract dates', async () => {
    for (const title of ['Previous Data Date: 01-Feb-26,Data Date: 01-Mar-26', 'Previous Data Date: 01-Feb-26  Data Date: 01-Mar-26', 'Previous Data Date:,01-Feb-26,Data Date:,01-Mar-26', 'Data Date: 01-Mar-26,Baseline Data Date: 01-Jan-26', 'Contract 123 Data Date: 01-Mar-26', 'Last updated as of 01-Mar-26', 'Schedule Update 3 as of 01-Mar-26', 'As of 01-Mar-26']) {
      expect((await csv(title, HEAD, ...ROWS)).dataDate, title).toBe('2026-03-01')
    }
    for (const title of ['Contract as of 01/15/2024', 'Run as of 03/01/2026', 'Previous Data Date: 01-Feb-26', 'Contract Schedule as of 01/15/2024']) {
      const p = await csv(title, HEAD, ...ROWS)
      expect([p.dataDate, p.needsDataDate], title).toEqual([null, true])
    }
  })
  it('uses none when two are stated, and says so', async () => {
    const p = await csv('Data Date: 01-Feb-26,Data Date: 01-Mar-26', HEAD, ...ROWS)
    expect([p.dataDate, p.needsDataDate]).toEqual([null, true])
    expect(p.warnings.join(' ')).toMatch(/different data dates \(02\/01\/2026, 03\/01\/2026\), so none was used/)
    expect(record(p, 'Data date')!.severity).toBe('loss')
    const same = findDataDates([['Data Date: 01-Mar-26'], ['Status Date: 3/1/2026']])
    expect(agreedDataDate(same, v => parseDateCell(v)).date).toBe('2026-03-01')
  })
  it('a print follows the same rules', () => {
    const p = parsePdfText('Tower\nPrevious Data Date: 01-Feb-26\nData Date: 01-Mar-26\nA100 Dig 10 02-Mar-26 13-Mar-26\nA110 Pour 5 16-Mar-26 20-Mar-26', 's')
    expect(p.dataDate).toBe('2026-03-01')
  })
})

describe('day/month order', () => {
  it('hours are converted before the durations are compared with the dates', async () => {
    const p = await csv('Activity ID,Activity Name,Duration (h),Start,Finish', '1,A,20,03/02/2026,03/03/2026', '2,B,20,04/01/2026,04/02/2026')
    expect(p.activities.map(a => [a.earlyStart, a.earlyFinish])).toEqual([['2026-03-02', '2026-03-03'], ['2026-04-01', '2026-04-02']])
    expect(p.warnings.join(' ')).not.toMatch(/do not fit/)
  })
  it('leaves month/day only when the rows clearly say so and the durations then fit', () => {
    const row = (start: string, finish: string, days: number) => ({ texts: [start, finish], start, finish, days })
    expect(readDateStyle([row('05/01/2026', '09/01/2026', 5)]).style.order).toBe('dmy')
    expect(readDateStyle([row('05/01/2026', '09/01/2026', 5), row('03/02/2026', '03/04/2026', 3)]).style.order).toBe('mdy')
    expect(readDateStyle([row('03/02/2026', '02/03/2026', 400), row('04/02/2026', '03/03/2026', 400)]).style.order).toBe('mdy')
  })
})

describe('notes that must not cry wolf', () => {
  it('a bracketed abbreviation of the field is no unit', async () => {
    const p = await csv('ID,Name,Original Duration (OD),Remaining Duration (RD),Total Float (TF),Free Float [FF]', 'A1,Dig,5,5,0,0')
    expect(p.activities[0].duration).toBe(5)
    expect(p.warnings.join(' ')).not.toMatch(/unit/)
  })
  it('an ambiguous date in the title alone is named alone', async () => {
    const p = await xlsx({ S: [['Data date 11/02/2026 · Finish 07/18/2029 · RunF9'], ['ID', 'Name', 'Duration', 'Start'], ['A1', 'Dig', 5, d('2026-11-02')]] })
    expect(p.dataDate).toBe('2026-11-02')
    expect(p.warnings.join(' ')).not.toMatch(/Every date/)
    expect(p.warnings.join(' ')).toMatch(/date above the table, 11\/02\/2026 = November 2, 2026, was read as month\/day\/year/)
  })
})

describe('calendar-day durations', () => {
  it('are the work days from the start when it is known', async () => {
    const p = await csv('ID,Name,Duration (Calendar Days),Start,Finish', 'A1,Dig,5,3/2/2026,3/6/2026', 'A2,Cure,14,3/9/2026,3/22/2026', 'A3,Weekend,2,3/14/2026,3/15/2026', 'A4,Later,28,,')
    expect(p.activities.map(a => [a.duration, a.remainingDuration])).toEqual([[5, 5], [10, 10], [1, 1], [20, 20]])
    const cal = { id: '', name: '', workDays: [1, 2, 3, 4, 5] as (1 | 2 | 3 | 4 | 5)[], hoursPerDay: 8, holidays: [] }
    expect([calendarSpanWorkDays(5, null, cal), calendarSpanWorkDays(5, '2026-03-02', cal), calendarSpanWorkDays(5, '2026-03-05', cal)]).toEqual([4, 5, 3])
    expect(parseDurationDays('28 edays')).toBe(20)
  })
})

describe('unusual IDs in a print', () => {
  const rows = Array.from({ length: 20 }, (_, i) => `A${1000 + i * 10} Activity number ${i} of the job 5 02-Jan-26 08-Jan-26 3`)
  it('a single milestone among many activities is imported', () => {
    for (const first of ['NTP-1 Notice to Proceed 0 01-Jan-26 01-Jan-26 0', 'NTP-1 Notice to Proceed 0 01-Jan-26 0']) {
      const p = parsePdfText([first, ...rows].join('\n'), 's')
      expect(p.activities, first).toHaveLength(21)
      expect(p.activities[0], first).toMatchObject({ activityId: 'NTP-1', name: 'Notice to Proceed', duration: 0, earlyStart: '2026-01-01' })
      expect(p.activities[1].wbs, first).toBe('')
    }
  })
  it('also with remaining duration and percent complete columns', () => {
    const p = parsePdfText(['NTP-1 Notice to Proceed 0 0 0% 01-Jan-26 01-Jan-26 0', ...rows.map(r => r.replace(' 5 02-', ' 5 5 0% 02-'))].join('\n'), 's')
    expect(p.activities).toHaveLength(21)
    expect(p.activities[0]).toMatchObject({ activityId: 'NTP-1', name: 'Notice to Proceed', duration: 0 })
    expect(p.activities[1]).toMatchObject({ wbs: '', duration: 5, percentComplete: 0 })
  })
  it('one that is not imported is named as a loss, not as a title', () => {
    const p = parsePdfText([...rows.slice(0, 5), 'ZX-77 Crane removal 02-Jan-26 note', ...rows.slice(5)].join('\n'), 's')
    expect(p.activities).toHaveLength(20)
    expect(p.activities.every(a => a.wbs === '')).toBe(true)
    expect(record(p, 'Rows not imported')).toMatchObject({ severity: 'loss', count: 1 })
    expect(p.warnings.join(' ')).toMatch(/NOT imported.*ZX-77/)
  })
  it('a word like an ID inside a wrapped name does not start a row', () => {
    const p = parsePdfText([...rows, 'A2000 Pour footings north of', 'B2 basement wall 7 12-Jan-26 20-Jan-26 0'].join('\n'), 's')
    expect(p.activities).toHaveLength(21)
    expect(by(p, 'A2000')).toMatchObject({ name: 'Pour footings north of B2 basement wall', duration: 7 })
  })
  it('prose with an ID-like first word is not a row, and WBS codes without a duration are bands', () => {
    const p = parsePdfText(['P50 / P80 (FORECAST)', 'QUALITY: assumptions and open items, not answered yet, and a great deal of other text on the cover page of this report.', 'Printed 12/23/2026', 'X.01 Design 01/02/2026 02/06/2026', ...rows.slice(0, 10), 'X.02 Level 2 01/02/2026 02/06/2026', ...rows.slice(10)].join('\n'), 's')
    expect(p.activities).toHaveLength(20)
    expect(p.activities[0].wbs).toBe('X.01 Design')
    expect(p.activities[19].wbs).toBe('X.02 Level 2')
  })
})

describe('RunF9\'s own exports read back', () => {
  const plan = (o: Record<string, AnswerValue>) => generateSchedule({
    answers: Object.fromEntries(Object.entries({ 'project.state': 'VA', 'project.scope': 'new_construction', 'project.gross_sqft': 80000, 'project.stories': 3, 'project.target_start': '2026-11-02', 'design.drawings': true, 'design.percent': 60, 'project.federal': false, ...o }).map(([id, value]) => [id, { status: 'known', value, answeredAt: '2026-01-01T00:00:00Z' }])),
    today: '2026-09-30',
  })
  const PLANS = {
    'Data center, 5x8 with holidays': plan({ 'project.type': 'data_center', 'project.gross_sqft': 200000, 'project.stories': 2 }),
    'Office renovation, 4x10 week': plan({ 'project.type': 'commercial_office', 'project.scope': 'renovation', 'calendar.workweek': '4x10' }),
    'Highway bridge': plan({ 'project.type': 'highway_bridge' }),
  }
  for (const [name, g] of Object.entries(PLANS)) {
    const codes = g.activities.map(a => a.code).sort(), total = g.activities.reduce((n, a) => n + (a.type === 'milestone' ? 0 : a.duration), 0)
    const same = (p: ParsedSchedule) => {
      expect(ids(p).sort()).toEqual(codes)
      expect(p.activities.reduce((n, a) => n + a.duration, 0)).toBe(total)
      expect(p.exceptions!.records.filter(r => r.severity === 'loss' && r.entity === 'activity')).toEqual([])
    }
    it(`${name}: P6 layout workbook`, async () => {
      const p = await parseSpreadsheet(await exportP6LayoutXlsx(g, name), 'l.xlsx', 's')
      same(p)
      expect(p.activities.every(a => /^\S+\.\d+ \S/.test(a.wbs ?? ''))).toBe(true)
      expect(p.warnings.join(' ')).not.toMatch(/Every date|blank or unreadable/)
    })
    it(`${name}: PDF report`, async () => {
      const p = await parsePDF(Buffer.from(await exportPdf(g, name, null)), 's')
      same(p)
      expect(p.activities.every(a => /^\S+\.\d+ \S/.test(a.wbs ?? ''))).toBe(true)
    })
    it(`${name}: import workbook`, async () => {
      const p = await parseSpreadsheet(await exportImportXlsx(g, name), 'i.xlsx', 's')
      same(p)
      expect(p.relationships).toHaveLength(g.links.length)
      expect(p.warnings.join(' ')).not.toMatch(/MS Project Import/)
    })
  }
})

describe('a workbook inside a Word or PowerPoint file', () => {
  const cell = (t: string) => `<w:tc><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`
  const body = `<w:document><w:body><w:tbl>${[['Activity ID', 'Activity Name', 'Duration', 'Start'], ['A1', 'Dig', '5', '03/02/2026'], ['A2', 'Pour', '5', '03/09/2026']].map(r => `<w:tr>${r.map(cell).join('')}</w:tr>`).join('')}</w:tbl></w:body></w:document>`
  const inside = zip({ 'xl/workbook.xml': '<workbook/>', 'xl/worksheets/sheet1.xml': '<worksheet/>' }).toString('latin1')
  it('does not turn it into an Excel file, compressed or not', async () => {
    const file = zip({ 'word/embeddings/Microsoft_Excel_Sheet.xlsx': inside, 'word/document.xml': body })
    expect(sniffFile(file)).toBe('docx')
    expect((await parseScheduleFile('plan.docx', file, 's')).activities).toHaveLength(2)
    expect(sniffFile(zip({ 'ppt/embeddings/a.xlsx': inside, 'ppt/slides/slide1.xml': '<p:sld/>' }))).toBe('pptx')
    expect(sniffFile(zip({ 'xl/embeddings/a.docx': zip({ 'word/document.xml': body }).toString('latin1'), 'xl/workbook.xml': '<workbook/>' }))).toBe('xlsx')
  })
})
