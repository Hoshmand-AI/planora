// Printed schedules: PDFs printed from Chromium (__fixtures__/print-*.pdf; narrow columns break names and dates over
// lines), long PDFs made with pdf-lib, and text layers with nothing but single spaces between the cells.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { parsePDF, parsePdfText } from './pdf-parser'
import { parseScheduleFile } from './index'
import type { ParsedSchedule } from './types'

const fixture = (n: string) => readFileSync(path.join(__dirname, '__fixtures__', n))
const rows = (p: ParsedSchedule) => p.activities.map(a => [a.activityId, a.name, a.duration, a.earlyStart, a.earlyFinish, a.totalFloat])
const field = (p: ParsedSchedule, f: string) => p.exceptions!.records.find(r => r.field === f)

const P6_ROWS = [
  ['CIV-10100', 'Notice to Proceed', 0, '2026-11-02', '2026-11-02', 0],
  ['CIV-10110', 'Level 2 dig', 10, '2026-11-03', '2026-11-16', 5],
  ['CIV-10120', 'Pour footings at Level 2 and the utility trenches along the northern boundary of the site', 12, '2026-11-17', '2026-12-02', 0],
  ['CIV-10130', 'Substantial Completion', 0, '2026-12-02', '2026-12-02', 0],
]

describe('PDFs printed from a browser', () => {
  for (const name of ['print-p6-narrow.pdf', 'print-p6-nowrap.pdf']) {
    it(`${name}: IDs, whole names, durations, dates, actuals and float`, async () => {
      const p = await parsePDF(fixture(name), 's')
      expect(rows(p)).toEqual(P6_ROWS)
      expect(p.activities[1]).toMatchObject({ remainingDuration: 4, actualStart: '2026-11-03', actualFinish: null, status: 'in_progress' })
      expect(p.activities.every(a => a.wbs === 'Sitework')).toBe(true)
      expect(p.projectName).toBe('Harbor Tower Update 3')
      expect(p).toMatchObject({ dataDate: '2026-11-09', needsDataDate: false, projectStart: '2026-11-02', projectFinish: '2026-12-02' })
      expect(field(p, 'Grouping rows')!.examples).toEqual(['Sitework'])
    })
  }
  it('an MS Project print: row numbers as IDs, and a predecessor number is not float', async () => {
    const p = await parsePDF(fixture('print-msp.pdf'), 's')
    expect(rows(p)).toEqual([['1', 'Mobilize', 5, '2026-03-02', '2026-03-06', 0], ['2', 'Excavate level 2', 10, '2026-03-09', '2026-03-20', 0], ['3', 'Pour slab 4', 3, '2026-03-23', '2026-03-25', 0]])
    expect(p.activities.some(a => a.totalFloat !== 0)).toBe(false)
  })
})

describe('a long PDF', () => {
  it('reads every row, on every page, and no page header as an activity', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    for (let page = 0; page < 18; page++) {
      const pg = doc.addPage([612, 792])
      const line = (s: string, i: number) => pg.drawText(s, { x: 30, y: 760 - i * 13, size: 9, font })
      line('Activity ID Activity Name Original Duration Start Finish Total Float', 0)
      for (let i = 0; i < 50; i++) line(`A${1000 + page * 50 + i} Install duct bank section ${i} 5 02-Mar-26 06-Mar-26 12`, i + 1)
      line(`Page ${page + 1} of 18`, 52)
    }
    const p = await parsePDF(Buffer.from(await doc.save()), 's')
    expect(p.activities).toHaveLength(900)
    expect(rows(p)[0]).toEqual(['A1000', 'Install duct bank section 0', 5, '2026-03-02', '2026-03-06', 12])
    expect(rows(p)[899]).toEqual(['A1899', 'Install duct bank section 49', 5, '2026-03-02', '2026-03-06', 12])
    expect(p.exceptions!.records.some(r => /limit/.test(r.field))).toBe(false)
  })
})

describe('text layers', () => {
  it('without printed durations, uses the weekdays between the dates and says so', () => {
    const p = parsePdfText('Task Name Start Finish\nMobilize 03/02/2026 03/06/2026\nLevel 2 dig 03/09/2026 03/20/2026', 's')
    expect(rows(p)).toEqual([['PDF-1', 'Mobilize', 5, '2026-03-02', '2026-03-06', 0], ['PDF-2', 'Level 2 dig', 10, '2026-03-09', '2026-03-20', 0]])
    expect(p.warnings.join(' ')).toMatch(/No durations are printed/)
    expect(field(p, 'Activity ID')).toMatchObject({ disposition: 'defaulted', count: 2 })
  })
  it('a name that ends in a number keeps it', () => {
    const p = parsePdfText('A100 Dig 10 02-Mar-26 13-Mar-26\nA110 Pour level 2 5 16-Mar-26 20-Mar-26\nA120 Strip 5 23-Mar-26 27-Mar-26', 's')
    expect(p.activities.map(a => [a.name, a.duration])).toEqual([['Dig', 10], ['Pour level 2', 5], ['Strip', 5]])
  })
  it('reads day/month prints as day/month', () => {
    const p = parsePdfText('A100 Dig 10 12/01/2026 23/01/2026\nA110 Pour 5 26/01/2026 30/01/2026', 's')
    expect(rows(p).map(r => r.slice(3, 5))).toEqual([['2026-01-12', '2026-01-23'], ['2026-01-26', '2026-01-30']])
    expect(p.warnings[0]).toMatch(/day\/month\/year/)
  })
  it('reads baseline columns by their titles, and percent complete', () => {
    const p = parsePdfText('Activity ID Activity Name Original Duration Activity % Complete Start Finish BL Start BL Finish Total Float\nA100 Dig 10 50% 02-Mar-26 A 13-Mar-26 23-Feb-26 06-Mar-26 -3\nA110 Pour 5 0% 16-Mar-26 20-Mar-26 09-Mar-26 13-Mar-26 -3', 's')
    expect(p.activities[0]).toMatchObject({ duration: 10, percentComplete: 50, remainingDuration: 5, actualStart: '2026-03-02', earlyFinish: '2026-03-13', baselineStart: '2026-02-23', baselineFinish: '2026-03-06', totalFloat: -3, isCritical: true })
    expect(p.needsDataDate).toBe(true)
  })
  it('prose and meeting notes are not a schedule', async () => {
    const p = parsePdfText('Minutes of meeting 03/02/2026\nThe contractor said that work from 03/02/2026 to 03/06/2026 was delayed by rain and will be recovered next month.\nNext meeting 03/09/2026', 's')
    expect(p.activities).toEqual([])
    const doc = await PDFDocument.create(); doc.addPage()
    await expect(parseScheduleFile('scan.pdf', Buffer.from(await doc.save()), 's')).rejects.toThrow(/No activities were found in this PDF.*scan/)
  })
})
