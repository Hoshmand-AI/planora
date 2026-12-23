import { describe, expect, it } from 'vitest'
import { parseXER } from '@/lib/parsers/xer-parser'
import { xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { nameWithId, onePerProject, projectIdOf, projectNames, toldApartBy } from './project-id'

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

describe('recent projects', () => {
  const up = (id: string, projectKey: string | null, dataDate: string, projectCode: string | null = 'HTM-BL', name = 'Harbor Towers') => ({ id, name, projectCode, projectKey, workspaceId: null, dataDate })
  it('lists every project once, also those that share a P6 name and ID', () => {
    const list = [up('d', 'htm-u03', '2026-12-01', 'HTM-U03'), up('c', 'htm-bl#ce467c1df5db', '2026-11-02'), up('b2', 'htm-bl', '2026-10-01'), up('b1', 'htm-bl', '2026-09-01'), up('a', 'htm-bl#7396a51895b3', '2026-04-06')]
    const recent = onePerProject(list)
    expect(recent.map(x => x.id)).toEqual(['d', 'c', 'b2', 'a'])
    expect(toldApartBy(recent[0], recent)).toEqual({ projectCode: 'HTM-U03', dataDate: null })
    expect(toldApartBy(recent[1], recent)).toEqual({ projectCode: 'HTM-BL', dataDate: '2026-11-02' })
    // A name of its own needs nothing beside it.
    expect(toldApartBy(recent[0], [recent[0]])).toEqual({ projectCode: null, dataDate: null })
  })
  it('one Project ID in two workspaces is two projects; uploads filed under none go by name and ID', () => {
    expect(onePerProject([up('a', 'k', '2026-01-01'), { ...up('b', 'k', '2026-01-01'), workspaceId: 'w' }])).toHaveLength(2)
    expect(onePerProject([up('a', null, '2026-02-01', null), up('b', null, '2026-01-01', null), up('c', null, '2026-01-01', null, 'Pier')]).map(x => x.id)).toEqual(['a', 'c'])
  })
})
