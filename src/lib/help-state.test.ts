import { describe, expect, it } from 'vitest'
import { firstSteps, hasUnread, updateKey } from './help-state'

const updates = [{ date: '2026-12-11', title: 'B' }, { date: '2026-12-11', title: 'A' }, { date: '2026-11-20', title: 'Old' }]

describe('what\'s new', () => {
  it('a new account starts without a dot; one that was here before the update gets it', () => {
    expect(hasUnread(updates, {}, '2026-12-12T09:00:00.000Z')).toBe(false)
    expect(hasUnread(updates, {}, '2026-12-11T09:00:00.000Z')).toBe(false)
    expect(hasUnread(updates, {}, '2026-12-01T09:00:00.000Z')).toBe(true)
    expect(hasUnread(updates, {}, null)).toBe(false)
  })
  it('stays quiet once read, until something newer ships, even on the same day', () => {
    const state = { updateSeen: updateKey(updates[0]) }
    expect(hasUnread(updates, state, '2026-01-01')).toBe(false)
    expect(hasUnread([{ date: '2026-12-11', title: 'C' }, ...updates], state, '2026-01-01')).toBe(true)
    expect(hasUnread([], state, '2026-01-01')).toBe(false)
  })
})

describe('first steps', () => {
  it('ticks each step from what is already there', () => {
    const none = firstSteps({ questionsLeft: 3, checksSeen: false, uploads: 1, exported: false, feedback: false })
    expect(none.map(s => s.id)).toEqual(['questions', 'checks', 'compare', 'export', 'feedback'])
    expect(none.some(s => s.done)).toBe(false)
    expect(none[0].note).toBe('3 left')
    expect(firstSteps({ questionsLeft: 0, checksSeen: true, uploads: 2, exported: true, feedback: true }).every(s => s.done)).toBe(true)
  })
})
