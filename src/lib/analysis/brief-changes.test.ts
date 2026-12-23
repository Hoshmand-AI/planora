import { describe, expect, it } from 'vitest'
import { changedMeta, sinceText } from './brief-changes'

const since = { version: 'Job (Update 3)', finishMovedDays: 0 as number | null, added: 0, deleted: 0, logicChanges: 0, durationChanges: 0, actualsRewritten: 0 }
const edit = { what: '', before: '', after: '', by: '', at: '', reason: '', source: '' }

describe('What changed', () => {
  it('leads with the finish movement, never "None" when the last update moved it', () => {
    expect(changedMeta({ edits: [], sinceLastUpdate: { ...since, finishMovedDays: 12, durationChanges: 1 } })).toBe('Finish 12 days later')
    expect(changedMeta({ edits: [edit, edit], sinceLastUpdate: { ...since, finishMovedDays: -1 } })).toBe('Finish 1 day earlier · 2 edits in RunF9')
  })
  it('then the counts, then the honest nothing', () => {
    expect(changedMeta({ edits: [], sinceLastUpdate: { ...since, added: 2, durationChanges: 1 } })).toBe('2 activities added, 1 duration changed')
    expect(changedMeta({ edits: [], sinceLastUpdate: since })).toBe('None')
    expect(changedMeta({ edits: [], sinceLastUpdate: { ...since, finishMovedDays: null } })).toBe('Finish not comparable')
    expect(changedMeta({ edits: [], sinceLastUpdate: null })).toBe('No earlier update')
  })
  it('says what the movement is measured on and does not claim a finish that cannot be compared', () => {
    expect(sinceText({ ...since, finishMovedDays: 12, finishOf: 'M200 Substantial Completion', durationChanges: 1, actualsRewritten: 57 })).toBe('M200 Substantial Completion moved 12 days later; 1 duration changed, 57 actual dates rewritten')
    expect(sinceText({ ...since, finishMovedDays: null })).toMatch(/^the finish cannot be compared/)
  })
})
