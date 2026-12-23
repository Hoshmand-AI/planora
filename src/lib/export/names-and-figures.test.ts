import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { PDFParse } from 'pdf-parse'
import type { Activity, Relationship, Schedule } from '@/lib/db'
import { compareSchedules } from '@/lib/analysis/compare'
import { runDcma } from '@/lib/analysis/dcma'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { hideEscapes, mdText, showEscapes } from '@/lib/md-text'
import { makeActivity } from '@/lib/parsers/types'
import { parseScheduleFile } from '@/lib/parsers'
import { defaultCalendar } from '@/lib/planning/calendar'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { analyzableFromDb } from '@/lib/planning/service'
import type { ScheduleOptions } from '@/lib/planning/types'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { exportComparisonXlsx, exportLookaheadXlsx, lookaheadRows } from './analysis-xlsx'
import { exportComparisonCsv, exportScheduleCsv } from './csv'
import { renderDocument } from './doc'
import { inlineRuns, plain, tableCells } from './doc/blocks'
import { exportExceptions } from './exceptions'
import { leavesOut, toWinAnsi } from './latin'
import { filterForGantt, pdfSafe } from './pdf'
import { calculationSettings } from './provenance'
import { buildReport } from './reports'
import { exportUploadGantt } from './upload-gantt'
import { exportImportXlsx } from './xlsx'

const cal = defaultCalendar()
const STAR = 'Rough-in *starred* _under_ `code` a|b [x](y) \\_ 149'
const LONG = 'Furnish and install underground electrical ductbank and manholes from the utility vault to the main switchgear room'

/** A small upload: A100 → A200 (FS + 3 days) → A300, optionally with lags on a 24-hour calendar and a longest-path rule. */
function upload(o: { names?: [string, string, string]; options?: ScheduleOptions; lag?: number; tf?: number; name?: string } = {}) {
  const names = o.names ?? [STAR, 'Übergabe Łódź façade', LONG]
  const act = (code: string, i: number, f: Partial<Activity> = {}) => makeActivity('s', { activityId: code, name: names[i], calendarId: cal.id, duration: 5, wbs: 'Site', ...f })
  const list = [act('A100', 0), act('A200', 1), act('A300', 2, { duration: 7.5 })]
  const link = (p: Activity, s: Activity, lag = 0): Relationship => ({ id: p.id + s.id, scheduleId: 's', predecessorId: p.id, successorId: s.id, type: 'FS', lag })
  const rels = [link(list[0], list[1], o.lag ?? 3), link(list[1], list[2])]
  const options = o.options ?? null
  const schedule = { id: 's', name: o.name ?? 'Tower Ł', version: 'Update 3', fileName: 'x.xer', sourceType: 'p6_xer', dataDate: '2026-03-09', projectStart: '2026-03-09', uploadedAt: '2026-03-10T00:00:00Z', calendars: [cal], defaultCalendarId: cal.id, warnings: [], options } as unknown as Schedule
  const done = completeSchedule({ activities: list, relationships: rels, calendars: [cal], defaultCalendarId: cal.id, projectStart: '2026-03-09', projectFinish: null, dataDate: '2026-03-09', options })
  const analysis = analyzeSchedule({ activities: done.activities, links: rels.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: null })
  const dcma = runDcma(analyzableFromDb(schedule, done.activities, rels))
  return { schedule, activities: done.activities, relationships: rels, analysis, dcma, cpm: done.cpm, linkFloat: done.cpm?.linkFloat, g: uploadedToGenerated(schedule, done.activities, rels, done.cpm, analysis) }
}
const pdfTextOf = async (b: Uint8Array) => (await new PDFParse({ data: new Uint8Array(b) }).getText()).text
const flat = (s: string) => s.replace(/\s+/g, ' ')

describe('names print as the file writes them', () => {
  it('Markdown characters survive the renderer, alone and in a table row', () => {
    for (const n of [STAR, '__TBD__ Cure 1h', '__init__', '___', 'a__b __c', '*HOLD* Pour slab', '_TEMP_ power', 'A_100_B', '5 * 3 * 2', 'C:\\_x\\', '<https://x.y>']) {
      expect(plain(inlineRuns(mdText(n)))).toBe(n)
      expect(tableCells(`| A1 | ${mdText(n)} | 5 |`).map(c => plain(inlineRuns(c)))).toEqual(['A1', n, '5'])
      expect(showEscapes(hideEscapes(mdText(n)))).toBe(n)
    }
    // A name that ends in a backslash leaves the formatting around it alone.
    expect(plain(inlineRuns(`**${mdText('Pour A\\')}** next`))).toBe('Pour A\\ next')
    expect(mdText('Form & pour slab, A_100 (Level 2)')).toBe('Form & pour slab, A_100 (Level 2)')
  })
  it('in the PDF and the Word file of a report', async () => {
    const u = upload()
    const md = buildReport('critical_path', u)
    expect(flat(await pdfTextOf((await renderDocument('pdf', md, { title: 'x' })).body))).toContain('Rough-in *starred* _under_ `code` a|b')
    const xml = await (await JSZip.loadAsync((await renderDocument('docx', md, { title: 'x' })).body)).file('word/document.xml')!.async('string')
    expect(xml).toContain('Rough-in *starred* _under_ `code` a|b [x](y) \\_ 149')
    // RunF9's own bold still is bold.
    expect(xml).toMatch(/<w:b\/><\/w:rPr><w:t xml:space="preserve">Baseline: none/)
  })
})

describe('letters the PDF fonts lack', () => {
  it('lose their accent the same way in the Gantt and the reports, composed or not', () => {
    expect(pdfSafe('Tower Ł, Übergabe Łódź façade')).toBe('Tower L, Übergabe Lódz façade')
    expect(toWinAnsi('Cafe\u0301 Ħal Ġdid')).toBe('Café Hal Gdid')
    expect(pdfSafe('Œuvre Šd ≥ 5 → ok')).toBe('Œuvre Šd >= 5 -> ok')
  })
  it('fractions, degrees and powers keep their meaning, and any other "?" is said', async () => {
    expect(toWinAnsi('⅜ in. bolts, 1⅜ in. rod, curing at 10 ℃, 10⁶ m⁴, CO₂')).toBe('3/8 in. bolts, 1 3/8 in. rod, curing at 10 °C, 10^6 m4, CO2')
    expect(pdfSafe('⅜ at 10 ℃')).toBe('3/8 at 10 °C')
    expect([leavesOut('⅜ at 10 ℃'), leavesOut('Crane 🏗 pick'), leavesOut('≥ 5 ✓?', pdfSafe('≥ 5 ✓?'))]).toEqual([false, true, false])
    const said = 'Some characters in this schedule are not in the fonts of a PDF'
    const text = async (name: string) => { const u = upload({ names: [name, 'B', 'C'] }); return [flat(await pdfTextOf(await exportUploadGantt(u.g, 'P', u.analysis))), flat(await pdfTextOf((await renderDocument('pdf', buildReport('critical_path', u), { title: 'x' })).body))] }
    for (const t of await text('Crane 🏗 pick')) expect(t).toContain(said)
    for (const t of await text('⅜ bolts ≥ 5 at 10 ℃')) { expect(t).toContain('3/8 bolts'); expect(t).toContain('10 °C'); expect(t).not.toContain(said) }
  })
  it('a script they cannot print is said, not left as unexplained question marks', async () => {
    expect([leavesOut('Łódź façade?'), leavesOut('基礎工事')]).toEqual([false, true])
    const u = upload({ names: ['基礎工事', 'B', 'C'] })
    const said = 'Some characters in this schedule are not in the fonts of a PDF'
    expect(flat(await pdfTextOf(await exportUploadGantt(u.g, 'P', u.analysis)))).toContain(said)
    expect(flat(await pdfTextOf((await renderDocument('pdf', buildReport('critical_path', u), { title: 'x' })).body))).toContain(said)
    const latin = upload()
    const text = await pdfTextOf(await exportUploadGantt(latin.g, 'Tower Ł', latin.analysis, { preparedBy: 'Ana Łukasz' }))
    expect(text).toContain('Ana Lukasz')
    expect(text).toContain('Übergabe Lódz façade')
    expect(text).not.toContain('?')
  })
  it('the name beside a bar ends inside the chart', async () => {
    const u = upload({ names: [LONG, LONG, LONG] })
    const parser = new PDFParse({ data: new Uint8Array(await exportUploadGantt(u.g, 'P', u.analysis)) })
    const doc = await (parser as unknown as { load(): Promise<{ getPage(n: number): Promise<{ getTextContent(): Promise<{ items: { str: string; transform: number[]; width: number }[] }> }> }> }).load()
    const items = (await (await doc.getPage(1)).getTextContent()).items.filter(i => i.str.startsWith('Furnish'))
    expect(items.length).toBeGreaterThan(3) // the table's and at least one beside a bar
    for (const i of items) expect(i.transform[4] + i.width).toBeLessThanOrEqual(1224 - 28 + 0.5)
  })
})

describe('days, lags and the critical definition', () => {
  const H24: ScheduleOptions = { timeUnit: 'minute', lagCalendar: '24h' }
  it('a lag on a 24-hour calendar is shown in elapsed days everywhere, any other in days', async () => {
    const wd = upload(), ed = upload({ options: H24 })
    expect(buildReport('critical_path', wd)).toContain('FS +3d')
    expect(buildReport('critical_path', wd)).not.toContain('elapsed days')
    const md = buildReport('critical_path', ed)
    expect(md).toContain('FS +3ed')
    expect(md).toContain('ed = elapsed days')
    expect(exportScheduleCsv(ed.g)).toContain('A100 FS+3ed')
    expect(lookaheadRows(ed.activities, ed.relationships, '2026-03-09', 21, ed.schedule.options).find(r => r.code === 'A200')?.predecessors).toBe('A100 FS+3ed (open)')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await exportImportXlsx(ed.g, 'P') as unknown as ArrayBuffer)
    expect(wb.getWorksheet('TASKPRED')!.getRow(3).getCell(4).value).toBe('3 edays')
    expect(JSON.stringify(wb.getWorksheet('MS Project Import')!.getSheetValues())).toMatch(/FS\+3 edays/)
    expect(exportExceptions(ed.g, 'csv').records.map(r => r.field)).toContain('Elapsed lags')
    expect(calculationSettings(ed.schedule, ed.analysis).join('\n')).toMatch(/relationship lag on a 24-hour calendar[\s\S]*Critical: total float of 0 or less/)
  })
  it('a duration for MS Project is in elapsed days only on work that never stops, 24 hours each', async () => {
    const seven = { workDays: [0, 1, 2, 3, 4, 5, 6] as (typeof cal)['workDays'], hoursPerDay: 8, holidays: [] }
    const always = { ...seven, id: 'x', name: '24x7', workTimes: [{ from: '00:00', to: '24:00' }] }, shift = { ...seven, id: 'y', name: '7x8', workTimes: [{ from: '08:00', to: '16:00' }] }, review = { ...seven, id: 'z', name: 'Calendar days' }
    const written = async (minute: boolean) => {
      const { g } = upload({ options: minute ? { timeUnit: 'minute' } : undefined })
      const acts = [always, shift, review].map((c, i) => ({ ...g.activities[i], calendarId: c.id, duration: 4.13, durationMinutes: 33 * 60 }))
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(await exportImportXlsx({ ...g, calendars: [cal, always, shift, review], activities: acts }, 'P') as unknown as ArrayBuffer)
      return Object.fromEntries((wb.getWorksheet('MS Project Import')!.getSheetValues() as unknown[][]).filter(r => /^A\d00$/.test(String(r?.[7]))).map(r => [r[9], r[4]]))
    }
    expect(await written(true)).toEqual({ '24x7': '1.38 edays', '7x8': '4.13 days', 'Calendar days': '4.13 days' })
    // A RunF9 plan counts an agency review in whole calendar days.
    expect(await written(false)).toMatchObject({ '24x7': '1.38 edays', 'Calendar days': '4.13 edays' })
  })
  it('a change of part of a day is a change, printed with its decimals', async () => {
    const u = upload({ options: { timeUnit: 'minute' } })
    const at = (d: [number, number]) => ({ schedule: { ...u.schedule, forecastFinish: null }, relationships: [], activities: u.activities.slice(0, 2).map((a, i) => ({ ...a, duration: d[i], durationMinutes: Math.round(d[i] * 480) })) })
    const c = compareSchedules(at([3.46, 10]), at([5.16, 10.4]))
    expect(c.changes.filter(x => x.field === 'duration').map(x => x.delta)).toEqual([1.7, 0.4])
    expect(buildReport('variance', { ...u, comparison: c })).toMatch(/\| duration \| 3\.46 \| 5\.16 \| \+1\.7 \|/)
    expect(exportComparisonCsv(c)).toMatch(/3\.46,5\.16,1\.7\b/)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await exportComparisonXlsx(c, await provenance(u)) as unknown as ArrayBuffer)
    expect(JSON.stringify(wb.getWorksheet('Durations')!.getSheetValues())).toContain('3.46,5.16,1.7')
  })
  it('the second constraint is in the critical path report and the look-ahead, also without a first one', () => {
    const u = upload()
    const acts = u.activities.map((a, i) => ({ ...a, ...(i === 0 ? { constraintType: 'SNET', constraintDate: '2026-03-09', constraint2Type: 'FNLT', constraint2Date: '2026-03-11' } : i === 1 ? { constraint2Type: 'FNLT', constraint2Date: '2026-03-20' } : {}) }) as Activity)
    const md = buildReport('critical_path', { ...u, activities: acts }), five = md.slice(md.indexOf('## 5.'), md.indexOf('## 6.'))
    expect(five).toMatch(/\| A100 \|.*\| SNET \| 03\/09\/2026 \|/)
    expect(five).toMatch(/\| A100 \|.*\| FNLT \(second\) \| 03\/11\/2026 \|/)
    expect(five).toMatch(/\| A200 \|.*\| FNLT \(second\) \| 03\/20\/2026 \|/)
    expect(md.slice(md.indexOf('## 2.'), md.indexOf('## 3.'))).toContain('SNET 03/09/2026 and FNLT 03/11/2026')
    expect(lookaheadRows(acts, u.relationships, '2026-03-09', 60).map(r => r.constraint).slice(0, 2)).toEqual(['SNET 03/09/2026 and FNLT 03/11/2026', 'FNLT 03/20/2026'])
  })
  it('the elapsed lag of a CSV and of an import workbook is read back as elapsed', async () => {
    const ed = upload({ options: H24, names: ['One', 'Two', 'Three'] })
    for (const [file, body] of [['x.csv', Buffer.from(exportScheduleCsv(ed.g))], ['x.xlsx', await exportImportXlsx(ed.g, 'P')]] as const) {
      const back = await parseScheduleFile(file, body, 's')
      // Three days around the clock from a Friday finish: the weekend, so the next task starts on Tuesday.
      const lag = back.relationships.find(r => r.lag !== 0)!
      // A CSV says it is elapsed and gets the work days it covers; RunF9's own workbook keeps the three elapsed days.
      if (file === 'x.csv') { expect(JSON.stringify(back)).toMatch(/elapsed lag/i); expect(lag.lag).toBeLessThan(3) }
      else expect(lag).toMatchObject({ lag: 3, lagCalendar: '24h' })
    }
  })
  it('the comparison labels them, and reports a lag that only changed its calendar', async () => {
    const side = (u: ReturnType<typeof upload>) => ({ schedule: { ...u.schedule, forecastFinish: u.analysis.forecastFinish }, activities: u.activities, relationships: u.relationships, options: u.schedule.options })
    const c = compareSchedules(side(upload()), side(upload({ options: H24 })))
    expect(c.lagChanged).toEqual([{ pred: 'A100', succ: 'A200', type: 'FS', before: 3, after: 3, elapsed: true }])
    expect(exportComparisonCsv(c)).toMatch(/Lag changed,A200,,A100 -> A200 FS,3,3ed,\r/)
    expect(buildReport('variance', { ...upload(), comparison: c })).toContain('| lag changed | A100 | A200 | FS | 3 → 3ed |')
  })
  it('no figure prints floating point noise', async () => {
    const u = upload()
    const acts = u.activities.map(a => ({ ...a, totalFloat: 0.3 }))
    const c = compareSchedules({ schedule: { ...u.schedule, forecastFinish: null }, activities: u.activities.map(a => ({ ...a, totalFloat: 8.7 })), relationships: [] }, { schedule: { ...u.schedule, forecastFinish: null }, activities: acts, relationships: [] })
    c.floatErosion.forEach(f => { f.delta = 0.3 - 8.7 }) // -8.399999999999999
    const noise = /\d\.\d{3,}/
    expect(buildReport('variance', { ...u, activities: acts, comparison: c }).replace(/v?\d+\.\d+\.\d+/g, '')).not.toMatch(noise)
    expect(exportComparisonCsv(c)).not.toMatch(noise)
    const prov = await provenance(u)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await exportComparisonXlsx(c, prov) as unknown as ArrayBuffer)
    expect(wb.getWorksheet('Float erosion')!.getRow(2).getCell(5).value).toBe(-8.4)
  })
  it('critical follows the schedule’s own rule in the reports, the look-ahead and the Gantt filter', () => {
    const u = upload({ options: { timeUnit: 'minute', criticalRule: { kind: 'float', maxHours: 40 } } })
    const acts = u.activities.map(a => ({ ...a, totalFloat: 4, isCritical: a.activityId !== 'A300' }))
    const md = buildReport('critical_path', { ...u, activities: acts })
    expect(md).toContain('Critical (total float of 40 hours or less): 2 of 3 open activities')
    expect(md).toContain('Near-critical (more than 0, up to 10 work days of float): 1.')
    expect(lookaheadRows(acts, u.relationships, '2026-03-09', 60, u.schedule.options).map(r => r.critical)).toEqual([true, true, false])
    const times = Object.fromEntries(Object.entries(u.g.cpm!.times).map(([id, t]) => [id, { ...t, totalFloat: 4, critical: id === acts[0].id }]))
    expect(filterForGantt({ ...u.g, cpm: { ...u.g.cpm!, times } }, 'critical').activities.map(a => a.code)).toEqual(['A100'])
  })
})

async function provenance(u: ReturnType<typeof upload>) {
  return { sources: [], release: 'x', settings: calculationSettings(u.schedule, u.analysis), generatedAt: '2026-03-10T00:00:00Z' }
}

describe('workbooks and long reports', () => {
  it('long text wraps inside its column, so a sheet fitted to one page wide stays readable', async () => {
    const u = upload(), side = { schedule: { ...u.schedule, forecastFinish: null }, activities: u.activities, relationships: u.relationships }
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await exportComparisonXlsx(compareSchedules(side, side), await provenance(u)) as unknown as ArrayBuffer)
    const summary = wb.getWorksheet('Summary')!
    expect(summary.getRow(2).getCell(2).alignment).toMatchObject({ wrapText: true, vertical: 'top' })
    const la = new ExcelJS.Workbook()
    await la.xlsx.load(await exportLookaheadXlsx(lookaheadRows(u.activities, u.relationships, '2026-03-09'), await provenance(u), { project: 'P', dataDate: '2026-03-09' }) as unknown as ArrayBuffer)
    expect(la.worksheets[0].getRow(3).getCell(2).alignment).toMatchObject({ wrapText: true })
    expect(la.worksheets[0].getRow(1).getCell(1).alignment?.wrapText ?? false).toBe(false)
  })
  it('a report lists at most 10,000 activities and says where the rest are', () => {
    const u = upload()
    const many = Array.from({ length: 10_050 }, (_, i) => ({ ...u.activities[0], id: `x${i}`, activityId: `X${i}`, baselineFinish: '2026-03-13' }))
    const md = buildReport('variance', { ...u, activities: many })
    expect(md).toContain('(first 10000 of 10050 activities, by finish variance)')
    expect(md).toContain('The Excel downloads of this schedule have all 10050')
    expect(md.split('\n').filter(l => /^\| X\d+ \|/.test(l))).toHaveLength(10_000)
  })
})
