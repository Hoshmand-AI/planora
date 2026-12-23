import { describe, expect, it } from 'vitest'
import { refusalFor, type SeriesChoice } from '@/lib/server/upload-series'
import { choiceNote, seriesQuestionText } from './upload-questions'

const choice = (o: Partial<SeriesChoice>): SeriesChoice => ({ scheduleId: 's', name: 'Tower', projectCode: null, version: 'Update 2', codes: 1, covered: 1, names: 1, shared: 30, fileSize: 30, uploadSize: 30, sameId: false, ...o })

describe('the question which project a file updates', () => {
  it('says a share of what it was measured on', () => {
    expect(choiceNote(choice({}))).toBe('100% of the file’s activity IDs are in Update 2.')
    expect(choiceNote(choice({ codes: 0.95, sameId: true }))).toBe('95% of the file’s activity IDs are in Update 2. Same Project ID.')
    expect(choiceNote(choice({ codes: 0.2, covered: 1 }))).toBe('The file holds 100% of the activity IDs in Update 2.')
    expect(choiceNote(choice({ names: 0 }))).toMatch(/most names differ\.$/)
    expect(choiceNote(choice({ codes: 0, covered: 0, names: 0 }))).toBe('0% of the file’s activity IDs are in Update 2.')
    // One in 3,000 is neither all nor none, and nearly all is not all.
    expect(choiceNote(choice({ codes: 1 / 3000, covered: 0.05, names: 0.1 }))).toMatch(/^under 1%/)
    expect(choiceNote(choice({ codes: 0.999 }))).toMatch(/^99%/)
  })
  it('names the Project ID and the project the person chose', () => {
    expect(seriesQuestionText({ reason: 'other_project', fileProject: 'BRG', choices: [] }, { name: 'TWR' })).toBe('The file’s Project ID, BRG, belongs to another project, not to TWR.')
    expect(seriesQuestionText({ reason: 'id_in_use', fileProject: 'BRG', choices: [] })).toBe('The file’s Project ID, BRG, is already in use.')
  })
  it('tells two projects with one P6 name apart by their Project ID', () => {
    const a = { id: 'a', name: 'Harbor Towers', projectCode: 'HTM-BL' }, other = choice({ scheduleId: 'b', name: 'Harbor Towers', projectCode: 'HTM-U03', sameId: true })
    const q = { reason: 'other_project' as const, fileProject: 'HTM-U03', choices: [other, choice({ scheduleId: 'a', name: a.name, projectCode: a.projectCode })], suggested: 'b' }
    expect(seriesQuestionText(q, a)).toBe('The file’s Project ID, HTM-U03, belongs to another project, not to Harbor Towers (HTM-BL).')
    expect(seriesQuestionText({ ...q, reason: 'low_match' })).toContain('matches Harbor Towers (HTM-U03), so')
    expect(refusalFor(q, a).error).toContain('belongs to Harbor Towers (HTM-U03), upload b, not to Harbor Towers (HTM-BL). ')
    expect(refusalFor(q, a).error).toContain('to add it to Harbor Towers (HTM-BL) anyway.')
    expect(refusalFor({ ...q, reason: 'low_match' }, a).error).toContain('Harbor Towers (HTM-BL)')
  })
})
