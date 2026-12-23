// The "Excel for import" workbook of a schedule calculated to the minute gives the same dates when it is uploaded again.
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import { CORPUS, xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { parseSpreadsheet } from '@/lib/parsers/excel-parser'
import { parseXER } from '@/lib/parsers/xer-parser'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { exportImportXlsx } from './xlsx'

const calc = (p: ParsedSchedule) => completeSchedule({ ...p, progressMode: p.progressMode ?? undefined, mustFinishBy: p.mustFinishBy ?? null, options: p.options ?? null })
const dates = (p: ParsedSchedule) => { const { cpm } = calc(p); return Object.fromEntries(p.activities.filter(a => cpm!.times[a.id]).map(a => { const t = cpm!.times[a.id]; return [a.activityId, [t.earlyStartAt, t.earlyFinishAt, t.lateStartAt, t.lateFinishAt, t.totalFloatMinutes, t.critical]] })) }
const workbook = (p: ParsedSchedule) => {
  const done = calc(p)
  return exportImportXlsx(uploadedToGenerated({ ...p, id: 's', uploadedAt: '2026-01-05', fileName: 'x.xer' } as never, done.activities, p.relationships, done.cpm, null), 'Corpus', { progressMode: p.progressMode })
}

describe('Excel for import, uploaded again', () => {
  it.each(CORPUS.map(c => [c.name, c] as const))('%s', async (_, c) => {
    const p = parseXER(xerOf(c.tables), 's'), again = await parseSpreadsheet(await workbook(p), 'i.xlsx', 's')
    expect(dates(again)).toEqual(dates(p))
    expect(again.warnings.join(' ')).not.toMatch(/EXACT HOURS/)
  })
  it('a duration, lag or date changed in Excel wins over the exact hours', async () => {
    const p = parseXER(xerOf(CORPUS[0].tables), 's'), wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await workbook(p) as unknown as ArrayBuffer)
    const sheet = wb.getWorksheet('TASK')!, row = [3, 4, 5, 6].map(n => sheet.getRow(n)).find(r => r.getCell(1).value === 'A')!
    expect(row.getCell(7).value).toBe(10)
    row.getCell(7).value = 5
    row.getCell(15).value = 5
    const again = await parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()), 'i.xlsx', 's')
    // 5 days of 8 hours are 40 h, four ten-hour shifts: 5 to 8 January.
    expect(dates(again).A.slice(0, 2)).toEqual(['2026-01-05T07:00', '2026-01-08T17:30'])
  })
  it('a holiday added on the CALENDARS sheet is one', async () => {
    const p = parseXER(xerOf(CORPUS[0].tables), 's'), wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await workbook(p) as unknown as ArrayBuffer)
    wb.getWorksheet('CALENDARS')!.getRow(2).getCell(4).value = '2026-01-05'
    expect(dates(await parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()), 'i.xlsx', 's')).A[0]).toBe('2026-01-06T07:00')
  })
  it('damaged values are ignored', async () => {
    const p = parseXER(xerOf(CORPUS[0].tables), 's'), wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await workbook(p) as unknown as ArrayBuffer)
    const sheet = wb.getWorksheet('EXACT HOURS')!
    sheet.eachRow((r, n) => { if (n > 2) r.getCell(4).value = n % 2 ? '{"hours":8,"minutes":-5,"workTimes":[{"from":"x"}],"constraint2":{"type":"?"},"exceptions":[null]}' : '{broken' })
    const again = await parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()), 'i.xlsx', 's')
    expect(again.activities.map(a => a.durationMinutes ?? null)).toEqual(again.activities.map(() => null))
    expect(calc(again).cpm!.projectFinish).toMatch(/^2026-/)
  })
})
