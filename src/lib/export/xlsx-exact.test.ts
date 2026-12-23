// The "Excel for import" workbook of a schedule calculated to the minute gives the same dates when it is uploaded again.
import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import { CORPUS, xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { parseSpreadsheet } from '@/lib/parsers/excel-parser'
import { parseXER } from '@/lib/parsers/xer-parser'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { network } from '@/lib/planning/test-helpers/random-networks'
import { runCpm } from '@/lib/planning/cpm'
import type { CpmInput, GeneratedSchedule } from '@/lib/planning/types'
import { exportXer } from './xer'
import { exportImportXlsx } from './xlsx'

const exactPlan = (n: CpmInput) => ({
  generatedAt: '2026-03-02', projectStart: n.projectStart.slice(0, 10), dataDate: n.dataDate!.slice(0, 10), mustFinishBy: n.mustFinishBy?.slice(0, 10), progressMode: n.progressMode,
  options: { timeUnit: 'minute', lagCalendar: n.lagCalendar, projectStartAt: n.projectStart, dataDateAt: n.dataDate, mustFinishByAt: n.mustFinishBy },
  calendars: n.calendars, defaultCalendarId: n.defaultCalendarId!, assumptions: [], cpm: runCpm(n),
  activities: n.activities.map(a => ({ ...a, category: 'other', phase: 'sitework', rationale: { summary: '', sources: [], confidence: 'low' }, baselineStart: null })),
  links: n.links.map((l, i) => ({ ...l, id: `l${i}`, rationale: { summary: '', sources: [], confidence: 'low' } })),
} as unknown as GeneratedSchedule)

const calc = (p: ParsedSchedule) => completeSchedule({ ...p, progressMode: p.progressMode ?? undefined, mustFinishBy: p.mustFinishBy ?? null, options: p.options ?? null })
const dates = (p: ParsedSchedule) => { const { cpm } = calc(p); return Object.fromEntries(p.activities.filter(a => cpm!.times[a.id]).map(a => { const t = cpm!.times[a.id]; return [a.activityId, [t.earlyStartAt, t.earlyFinishAt, t.lateStartAt, t.lateFinishAt, t.totalFloatMinutes, t.critical]] })) }
const workbook = (p: ParsedSchedule) => {
  const done = calc(p)
  return exportImportXlsx(uploadedToGenerated({ ...p, id: 's', uploadedAt: '2026-01-05', fileName: 'x.xer' } as never, done.activities, p.relationships, done.cpm, { mustFinishBy: p.mustFinishBy ?? null } as never), 'Corpus', { progressMode: p.progressMode })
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
  it('a worked Saturday taken out of the CALENDARS sheet is a day off, and one left in keeps its hours', async () => {
    const p = parseXER(xerOf(CORPUS.find(c => c.name === 'a day off and a half Saturday')!.tables), 's')
    const edited = async (cells: number[]) => {
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(await workbook(p) as unknown as ArrayBuffer)
      const row = wb.getWorksheet('CALENDARS')!.getRow(2)
      expect([row.getCell(4).value, row.getCell(5).value]).toEqual(['2026-01-09', '2026-01-10'])
      for (const n of cells) row.getCell(n).value = ''
      return parseSpreadsheet(Buffer.from(await wb.xlsx.writeBuffer()), 'i.xlsx', 's')
    }
    // 36 hours: Monday to Friday noon once the holiday is gone, so B runs from Friday noon to Monday noon.
    expect(dates(await edited([4, 5])).B.slice(0, 2)).toEqual(['2026-01-09T13:00', '2026-01-12T12:00'])
    expect(dates(await edited([4])).B.slice(0, 2)).toEqual(['2026-01-09T13:00', '2026-01-10T12:00'])
  })
  it('the default calendar comes back when no activity uses it and lag is counted on it', async () => {
    const lagged = (seed: number, o: object): ParsedSchedule => {
      const n = network(seed, o)
      return parseXER(exportXer(exactPlan({ ...n, lagCalendar: 'project' }), 'P', { progressMode: n.progressMode }), 's')
    }
    let unused = 0
    for (let i = 1; i <= Number(process.env.CPM_SEEDS ?? 60); i++) for (const o of [{}, { progress: true, constraints: true }]) {
      const p = lagged(i * 104_729, o)
      if (!p.relationships.length) continue
      const again = await parseSpreadsheet(await workbook(p), 'i.xlsx', 's')
      expect(dates(again), `seed ${i * 104_729}`).toEqual(dates(p))
      expect(again.calendars.find(c => c.id === again.defaultCalendarId)?.name).toBe('5x8')
      if (!p.activities.some(a => a.calendarId === p.defaultCalendarId)) unused++
    }
    expect(unused).toBeGreaterThan(3)
  }, 60_000)
  it('no cell of a calendar with hours given day by day is longer than Excel takes', async () => {
    const p = parseXER(xerOf(CORPUS[0].tables), 's'), c = p.calendars[0], from = Date.UTC(2026, 0, 5)
    const days = Array.from({ length: 1500 }, (_, i) => new Date(from + i * 86_400_000)).filter(d => c.workDays.includes(d.getUTCDay() as never)).map(d => d.toISOString().slice(0, 10))
    c.exceptions = days.map(date => ({ date, times: [{ from: '08:00', to: '12:00' }, { from: '13:00', to: '15:00' }] }))
    const file = await workbook(p), wb = new ExcelJS.Workbook()
    await wb.xlsx.load(file as unknown as ArrayBuffer)
    let longest = 0
    wb.eachSheet(s => s.eachRow(r => r.eachCell(x => { longest = Math.max(longest, String(x.value ?? '').length) })))
    expect(longest).toBeGreaterThan(20_000)
    expect(longest).toBeLessThanOrEqual(32_767)
    expect((await parseSpreadsheet(file, 'i.xlsx', 's')).calendars.find(x => x.name === c.name)!.exceptions).toEqual(c.exceptions)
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
