// An uploaded schedule (its own IDs, WBS, progress and level-of-effort rows) exported as the P6 layout workbook and
// the PDF report, and read back: exactly the exported activities, no WBS band among them.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import type { Schedule } from '@/lib/db'
import { parseScheduleFile } from '@/lib/parsers'
import { leanXer } from '@/lib/parsers/__fixtures__/lean-schedule'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { exportP6LayoutXlsx } from './xlsx'
import { exportPdf } from './pdf'

const fx = (f: string) => readFileSync(path.join(__dirname, '../parsers/__fixtures__', f))

describe.each([['sample.xer', () => fx('sample.xer')], ['sample-msp.xml', () => fx('sample-msp.xml')], ['lean.xer', () => Buffer.from(leanXer())]] as const)('%s', (name, file) => {
  it('gives back the same activities', async () => {
    const p = await parseScheduleFile(name, file(), 's')
    const done = completeSchedule({ activities: p.activities.filter(a => a.activityType !== 'summary'), relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, projectFinish: p.projectFinish, dataDate: p.dataDate })
    const an = analyzeSchedule({ activities: done.activities, links: p.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: null, mustFinishBy: null })
    const g = uploadedToGenerated({ id: 's', name: 'RT', projectStart: done.projectStart, dataDate: p.dataDate, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, analysis: an } as unknown as Schedule, done.activities, p.relationships, done.cpm, an)
    const codes = g.activities.map(a => a.code).sort()
    for (const [ext, body] of [['xlsx', await exportP6LayoutXlsx(g, 'Harbor Tower')], ['pdf', Buffer.from(await exportPdf(g, 'Harbor Tower', null))]] as const) {
      const q = await parseScheduleFile(`rt.${ext}`, body, 'r')
      expect(q.activities.map(a => a.activityId).sort(), ext).toEqual(codes)
      const days = new Map(g.activities.map(a => [a.code, a.duration]))
      expect(q.activities.filter(a => a.duration !== days.get(a.activityId)).map(a => `${a.activityId} ${a.duration}`), ext).toEqual([])
    }
  })
})
