import { describe, expect, it } from 'vitest'
import { parseXER } from '@/lib/parsers/xer-parser'
import { xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { nameWithId, projectIdOf, projectNames } from './project-id'

const file = (id: string, rootName: string | null) => parseXER(xerOf({
  PROJECT: [{ proj_id: 1, proj_short_name: id, clndr_id: 1, plan_start_date: '2026-01-05 00:00', last_recalc_date: '2026-01-05 00:00' }],
  PROJWBS: rootName === null ? [] : [{ wbs_id: 10, proj_id: 1, proj_node_flag: 'Y', wbs_short_name: id, wbs_name: rootName, parent_wbs_id: '' }],
  TASK: [{ task_id: 10, proj_id: 1, wbs_id: 10, clndr_id: 1, task_code: 'A', task_name: 'A', task_type: 'TT_Task', status_code: 'TK_NotStart', target_drtn_hr_cnt: 8, remain_drtn_hr_cnt: 8 }],
}), 's')

describe('project title and Project ID', () => {
  it('a new project from P6 has the name P6 shows, and keeps its Project ID for files and later uploads', () => {
    const p = file('HTM-BL', 'Harbor Towers  Mixed Use')
    const n = projectNames(p)
    expect(n).toEqual({ name: 'Harbor Towers Mixed Use', projectCode: 'HTM-BL' })
    expect(projectIdOf(n)).toBe('HTM-BL')
    expect(nameWithId(n)).toBe('Harbor Towers Mixed Use (HTM-BL)')
    expect(nameWithId({ name: 'HTM-BL', projectCode: null })).toBe('HTM-BL')
    // The series is still found by the Project ID.
    expect(p.projectKey).toBe('HTM-BL')
  })
  it('one name for both, or none on the WBS, is the Project ID as before', () => {
    for (const root of ['HTM-BL', '', null]) expect(projectNames(file('HTM-BL', root))).toEqual({ name: 'HTM-BL', projectCode: null })
    expect(projectNames({ projectName: 'schedule-export', projectsInFile: null })).toEqual({ name: 'schedule-export', projectCode: null })
  })
  it('an update never renames its project, also one uploaded before titles were kept', () => {
    expect(projectNames(file('HTM-U03', 'Harbor Towers Mixed Use'), { name: 'HTM-BL' })).toEqual({ name: 'HTM-BL', projectCode: null })
    expect(projectNames(file('HTM-U03', 'Renamed'), { name: 'Harbor Towers Mixed Use', projectCode: 'HTM-BL' })).toEqual({ name: 'Harbor Towers Mixed Use', projectCode: 'HTM-BL' })
  })
})
