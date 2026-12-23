import { describe, expect, it, vi } from 'vitest'
import type { Schedule } from '@/lib/db'
import { FIVE, xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { parseScheduleFile } from '@/lib/parsers'
import { loadScheduleResources } from './resource-service'

// Two projects in one file, the crew on the smaller one.
const task = (id: number, proj: number, code: string) => ({ task_id: id, proj_id: proj, clndr_id: 1, task_code: code, task_name: code, task_type: 'TT_Task', status_code: 'TK_NotStart', target_drtn_hr_cnt: 40, remain_drtn_hr_cnt: 40 })
const project = (id: number, name: string) => ({ proj_id: id, proj_short_name: name, clndr_id: 1, plan_start_date: '2026-03-02 08:00', last_recalc_date: '2026-03-02 08:00' })
const file = Buffer.from(xerOf({
  CALENDAR: [FIVE], PROJECT: [project(1, 'TOWER'), project(2, 'GARAGE')],
  RSRC: [{ rsrc_id: 9, rsrc_short_name: 'CREW', rsrc_name: 'Crew', rsrc_type: 'RT_Labor' }],
  TASK: [task(101, 1, 'A1'), task(102, 1, 'A2'), task(103, 1, 'A3'), task(201, 2, 'A1')],
  TASKRSRC: [{ taskrsrc_id: 1, task_id: 201, proj_id: 2, rsrc_id: 9, target_qty: 80, remain_qty: 80 }],
}))
vi.mock('@/lib/db', () => ({ getScheduleFileMeta: async () => ({ sha256: 'x' }), getScheduleFile: async () => ({ fileName: 'two.xer', content: file }) }))

describe('resources of a project chosen from a file with several', () => {
  it.each(['garage', 'garage#0123456789ab', 'another-project'])('are its own, whatever series it is filed under (%s)', async projectKey => {
    const p = await parseScheduleFile('two.xer', file, 's', { projectId: '2' })
    const r = await loadScheduleResources({ id: `s-${projectKey}`, sourceType: 'p6_xer', projectKey } as Schedule, 'org', p.activities)
    expect(r?.assignments.map(a => [a.activityId, a.budgetUnits])).toEqual([[p.activities[0].id, 80]])
  })
})
