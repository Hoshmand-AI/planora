import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import ExcelJS from 'exceljs'
import { PDFDocument, PDFPage } from 'pdf-lib'
import type { Schedule } from '@/lib/db'
import { parseScheduleFile } from '@/lib/parsers'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { confidenceOfDate, dateAtConfidence, riskCurve } from '@/lib/planning/risk-curve'
import { toDayNumber } from '@/lib/planning/calendar'
import { reportSealValid, sealReport } from '@/lib/server/report-service'
import { exportUploadGantt, uploadFacts } from './upload-gantt'
import { filterForGantt } from './pdf'
import { exportRecalcXlsx, recalcRows } from './recalc-xlsx'
import { combineReports, packageCover } from './update-narrative'
import type { Provenance } from './provenance'

const src = await parseScheduleFile('sample.xer', readFileSync(path.join(__dirname, '../parsers/__fixtures__/evm-costs.xer')), 's')
const done = completeSchedule({ activities: src.activities, relationships: src.relationships, calendars: src.calendars, defaultCalendarId: src.defaultCalendarId, projectStart: src.projectStart, projectFinish: src.projectFinish, dataDate: src.dataDate, mustFinishBy: null, progressMode: 'retained' })
const analysis = analyzeSchedule({ activities: done.activities, links: src.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: null, dataDate: src.dataDate, fileValues: done.fileValues ?? null })
const schedule = { id: 's', name: 'Tower B', version: 'Update 4', fileName: 'b.xer', projectStart: done.projectStart, dataDate: src.dataDate, calendars: src.calendars, defaultCalendarId: src.defaultCalendarId } as unknown as Schedule
const g = uploadedToGenerated(schedule, done.activities, src.relationships, done.cpm, analysis)
const prov: Provenance = { sources: [{ scheduleName: 'Tower B', version: 'Update 4', fileName: 'b.xer', sha256: 'abc123', dataDate: src.dataDate, progressMode: 'retained' }], release: 't', settings: ['CPM'], generatedAt: '2026-04-01T00:00:00Z' }

describe('PDF Gantt of an uploaded schedule', () => {
  it('filters: critical and look-ahead hold open work only', () => {
    for (const f of ['critical', 'lookahead'] as const) expect(filterForGantt(g, f).activities.every(a => !a.actualFinish && a.status !== 'complete')).toBe(true)
    expect(filterForGantt(g, 'all')).toBe(g)
  })
  it('draws what remains of work in progress from the day logic lets it go on, with a thin line where it waits', async () => {
    const a = { ...g.activities.find(x => x.type === 'task')!, id: 'w', actualStart: '2026-03-02', actualFinish: null, status: 'in_progress' as const, percentComplete: 20 }
    const bars = async (remainingStart: string) => {
      const draw = vi.spyOn(PDFPage.prototype, 'drawRectangle')
      await exportUploadGantt({ ...g, dataDate: '2026-03-11', activities: [a], links: [], cpm: { ...g.cpm!, times: { w: { ...g.cpm!.times[g.activities[0].id], earlyStart: '2026-03-02', earlyFinish: '2026-05-01', remainingStart } } } }, 'Tower B', analysis)
      const calls = draw.mock.calls.map(c => c[0]!); draw.mockRestore()
      return { full: calls.filter(c => c.height === 5.7), thin: calls.filter(c => c.height === 0.8) }
    }
    const waits = await bars('2026-04-20T08:00'), runs = await bars('2026-03-11')
    expect([waits.full.length, waits.thin.length, runs.full.length, runs.thin.length]).toEqual([2, 1, 2, 0])
    const [done, rest] = waits.full, [line] = waits.thin
    expect(line.x).toBeCloseTo(done.x! + done.width!); expect(rest.x).toBeCloseTo(line.x! + line.width!)
    expect(rest.width!).toBeLessThan(runs.full[1].width! / 3)
  })
  it('states the data date (not the project start) and renders every filter, even an empty one', async () => {
    expect(uploadFacts(g, analysis)[0]).toEqual(['Data date', expect.stringMatching(/^\d\d\/\d\d\/\d{4}$/)])
    for (const filter of ['all', 'critical', 'lookahead'] as const) {
      const doc = await PDFDocument.load(await exportUploadGantt(g, 'Tower B', analysis, { filter }))
      // The chart starts on the first page, under the figures.
      expect(doc.getPageCount()).toBe(1)
    }
    await expect(exportUploadGantt({ ...g, activities: [], links: [] }, 'Empty', analysis)).resolves.toBeTruthy()
  })
})

describe('File vs RunF9', () => {
  const s = (code: string, ff: string | null, rf: string | null, a: number | null, b: number | null) => ({ code, name: code, fileStart: null, runf9Start: null, fileFinish: ff, runf9Finish: rf, fileFloat: a, runf9Float: b }) as never
  const rc = { differing: 3, compared: 9, samples: [s('A', '2026-01-05', '2026-01-08', 0, 0), s('B', '2026-01-05', '2026-01-01', 5, 30), s('C', '2026-01-05', '2026-02-05', null, 2)] } as never
  it('largest difference first, signed, with calendar and constraint', async () => {
    expect(recalcRows(rc, [], schedule).map(r => [r.code, r.finishDiff, r.floatDiff])).toEqual([['C', 31, null], ['B', -4, 25], ['A', 3, 0]])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await exportRecalcXlsx(rc, [], schedule, prov) as unknown as ArrayBuffer)
    expect(wb.worksheets.map(w => w.name)).toEqual(['File vs RunF9', 'Notes', 'Provenance'])
    expect(wb.worksheets[0].getRow(2).getCell(1).value).toBe('C')
  })
})

describe('update narrative and cover', () => {
  const rep = (t: string) => `# ${t} — Tower B\n\n**Basis:** as submitted\n\n## Provenance\n\n| Item | Value |\n|---|---|\n| SHA-256 | abc123 |\n\n## 1. Summary\n\n${t} text\n\n### Detail\n\nmore`
  it('one title, numbered parts, one basis line and one provenance section', () => {
    const md = combineReports('Narrative — Tower B', [{ type: 'executive_summary', markdown: rep('Exec') }, { type: 'critical_path', markdown: rep('Path') }], prov)
    expect(md.match(/^#{1,2} .*/gm)).toEqual(['# Narrative — Tower B', '## 1. Executive Summary', '## 2. Critical Path Analysis', '## Provenance'])
    expect(md.match(/\*\*Basis/g)).toHaveLength(1)
    expect(md).toContain('### Summary'); expect(md).toContain('#### Detail'); expect(md).toContain('Path text')
  })
  it('the cover lists the source hash, the data date and every file', () => {
    const md = packageCover({ project: 'Tower B', version: 'Update 4', dataDate: '2026-03-16', finish: null, previous: null, prov, files: [{ name: 'a.pdf', what: 'x', sha256: 'ff' }], notes: ['No comparison.'] })
    expect(md).toContain('| Data date | 03/16/2026 |'); expect(md).toContain('| Source SHA-256 | abc123 |'); expect(md).toContain('| a.pdf | x | ff |')
    expect(md).toContain('| Compared with | No earlier update |')
    // A published plan is compared with nothing: the row is left out.
    expect(packageCover({ project: 'Elm Office', version: 'Plan v2', dataDate: null, finish: null, prov, files: [], notes: [] })).not.toContain('Compared with')
  })
})

describe('report seal', () => {
  const r = { orgId: 'o', scheduleId: 's', reportType: 'variance', content: 'text' }
  it('accepts the exact report only', () => {
    const seal = sealReport(r)
    expect(reportSealValid(r, seal)).toBe(true)
    for (const x of [{ content: 'text.' }, { orgId: 'p' }, { scheduleId: 't' }, { reportType: 'qa_qc' }]) expect(reportSealValid({ ...r, ...x }, seal)).toBe(false)
    for (const bad of [undefined, '', 5, seal.slice(1)]) expect(reportSealValid(r, bad)).toBe(false)
  })
})

describe('risk curve', () => {
  const d0 = toDayNumber('2027-01-01')
  const c = riskCurve(Array.from({ length: 1000 }, (_, i) => d0 + Math.floor(i / 10)))
  it('date to confidence and back', () => {
    expect(dateAtConfidence(c, 50)).toBe('2027-02-19')
    expect(confidenceOfDate(c, '2027-02-19')).toBe(50)
    expect(confidenceOfDate(c, '2026-12-31')).toBe(0)
    expect(confidenceOfDate(c, '2030-01-01')).toBe(100)
    expect(c.p80Range[0] < dateAtConfidence(c, 80) && dateAtConfidence(c, 80) < c.p80Range[1]).toBe(true)
  })
})
