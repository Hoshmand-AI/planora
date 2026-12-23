// "Excel for import" uploaded to RunF9 again must give the same schedule: finish, actual dates and
// remaining work. It used to lose calendars and progress and came back up to six months different.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import ExcelJS from 'exceljs'
import type { Schedule } from '@/lib/db'
import type { Answer, AnswerValue, GeneratedSchedule } from '@/lib/planning/types'
import { generateSchedule } from '@/lib/planning/generator'
import { parseScheduleFile } from '@/lib/parsers'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { exportImportXlsx } from './xlsx'

const k = (value: AnswerValue): Answer => ({ status: 'known', value, answeredAt: '2026-01-01T00:00:00Z' })
const calc = (p: ParsedSchedule) => completeSchedule({
  activities: p.activities.filter(a => a.activityType !== 'summary'), relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId,
  projectStart: p.projectStart, projectFinish: p.projectFinish, dataDate: p.dataDate, mustFinishBy: p.mustFinishBy ?? null, progressMode: p.progressMode ?? 'retained',
})
const again = async (g: GeneratedSchedule) => { const p = await parseScheduleFile('x.xlsx', await exportImportXlsx(g, 'RT'), 'r'); return { p, done: calc(p) } }

describe('Excel for import → RunF9', () => {
  it.each(['healthcare', 'data_center', 'commercial_office'] as const)('a generated %s plan keeps its finish', async type => {
    const g = generateSchedule({ answers: { 'project.type': k(type), 'project.state': k('CA'), 'project.scope': k('new_construction'), 'project.gross_sqft': k(110000), 'project.stories': k(3), 'project.target_start': k('2026-10-30') }, today: '2026-09-30' })
    const { p, done } = await again(g)
    expect(done.cpm!.projectFinish).toBe(g.cpm!.projectFinish)
    expect(p.warnings.join(' ')).not.toMatch(/inferred from names/)
    const byCode = new Map(p.activities.map(a => [a.activityId, a]))
    const start = g.activities.find(a => a.category === 'ntp')!
    expect(byCode.get(start.code)!.milestoneKind).toBe('start')
  })

  it.each(['evm-costs.xer', 'sample.xer', 'p6-equivalence.xer'])('%s keeps its finish, actual dates and remaining durations', async file => {
    const src = await parseScheduleFile(file, readFileSync(path.join(__dirname, '../parsers/__fixtures__', file)), 's')
    // Level of effort and the summary rows are not in the import workbook (reported as an export exception).
    const done = calc({ ...src, activities: src.activities.filter(a => a.activityType !== 'loe') })
    const s = { id: 's', name: 'RT', fileName: file, projectStart: done.projectStart, dataDate: src.dataDate, calendars: src.calendars, defaultCalendarId: src.defaultCalendarId } as unknown as Schedule
    const g = uploadedToGenerated(s, done.activities, src.relationships, done.cpm, { mustFinishBy: src.mustFinishBy ?? null } as never)
    const { p, done: back } = await again(g)
    expect(p.dataDate).toBe(src.dataDate)
    expect(back.cpm!.projectFinish).toBe(done.cpm!.projectFinish)
    const byCode = new Map(p.activities.map(a => [a.activityId, a]))
    for (const a of done.activities) {
      const b = byCode.get(a.activityId)!
      expect([a.activityId, b.actualStart, b.actualFinish, b.status]).toEqual([a.activityId, a.actualStart, a.actualFinish, a.status])
      if (a.status !== 'complete') expect(b.remainingDuration, a.activityId).toBeCloseTo(a.actualStart ? a.remainingDuration : a.remainingDuration, 0)
    }
  })

  it('says what P6 and MS Project do not take, first, and points progressed schedules elsewhere', async () => {
    const file = 'evm-costs.xer'
    const src = await parseScheduleFile(file, readFileSync(path.join(__dirname, '../parsers/__fixtures__', file)), 's')
    const done = calc(src)
    const g = uploadedToGenerated({ id: 's', name: 'RT', fileName: file, projectStart: done.projectStart, dataDate: src.dataDate, calendars: src.calendars, defaultCalendarId: src.defaultCalendarId } as unknown as Schedule, done.activities, src.relationships, done.cpm, null)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await exportImportXlsx(g, 'RT') as unknown as ArrayBuffer)
    const lines: string[] = []
    wb.getWorksheet('How to import')!.eachRow(r => lines.push(String(r.getCell(1).value ?? '')))
    expect(lines.findIndex(l => l === 'Read this first')).toBeLessThan(lines.findIndex(l => l === 'Microsoft Project'))
    expect(lines.join('\n')).toMatch(/This schedule has progress\. Use the \.xer export/)
    expect(wb.getWorksheet('TASK')!.getRow(2).values).toEqual(expect.arrayContaining(['Actual Start', 'Actual Finish', 'Remaining Duration (d)', 'Activity % Complete']))
  })
})
