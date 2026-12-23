import { describe, expect, it } from 'vitest'
import { exportStep, firstSteps, hasUnread, isProjectPath, updateKey, whereItGoes } from './help-state'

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
    const none = firstSteps({ questionsLeft: 3, checksSeen: false, uploads: 1, compared: false, exported: false, feedback: false })
    expect(none.map(s => s.id)).toEqual(['questions', 'checks', 'compare', 'export', 'feedback'])
    expect(none.some(s => s.done)).toBe(false)
    expect(none[0].note).toBe('3 left')
    expect(firstSteps({ questionsLeft: 0, checksSeen: true, uploads: 2, compared: true, exported: true, feedback: true }).every(s => s.done)).toBe(true)
  })  // A second upload only makes the comparison possible: the step is done once it has been opened.
  it('offers the comparison once there are two uploads, and ticks it when it was opened', () => {
    const at = (uploads: number, compared: boolean) => firstSteps({ questionsLeft: 0, checksSeen: true, uploads, compared, exported: true, feedback: true }).find(s => s.id === 'compare')
    expect(at(1, true)).toMatchObject({ done: false, ready: false })
    expect(at(2, false)).toMatchObject({ done: false, ready: true })
    expect(at(2, true)).toMatchObject({ done: true })
  })
})

describe('the export step fits the program the file came from', () => {
  it('names it, and counts the format it reads', () => {
    expect(exportStep('ms_xml')).toEqual({ to: 'Microsoft Project', formats: ['xml'] })
    for (const s of ['p6_xer', 'p6_xml']) { expect(exportStep(s).to).toBe('P6'); expect(exportStep(s).formats).toEqual(expect.arrayContaining(['xer', 'xlsx-p6'])) }
    // The monthly package holds the P6 file; a spreadsheet can go anywhere, so any export counts.
    for (const s of ['p6_xer', 'p6_xml']) expect(exportStep(s).formats).toContain('package')
    for (const s of ['csv', 'xlsx', 'pdf']) expect(exportStep(s)).toEqual({ formats: null })
    const f = { questionsLeft: 0, checksSeen: true, uploads: 1, compared: false, exported: false, feedback: false }
    expect(firstSteps({ ...f, exportTo: 'Microsoft Project' }).find(s => s.id === 'export')).toEqual({ id: 'export', done: false, to: 'Microsoft Project' })
    expect(firstSteps(f).find(s => s.id === 'export')).toEqual({ id: 'export', done: false })
  })
})

describe('where feedback goes, in the dialog', () => {
  const cloud = { emailed: true, address: 'support@x.test', deployment: 'commercial_cloud' as const, readable: true }
  const clear = { restricted: false, because: null }
  it('never says a message is emailed before the marking is known, or when it could not be', () => {
    expect(whereItGoes(cloud, clear, 'ada@acme.test')).toBe('Emailed to support@x.test. The reply goes to ada@acme.test.')
    for (const c of [null, 'failed' as const, { restricted: true, because: 'This plan is marked CUI.' }]) {
      const t = whereItGoes(cloud, c, 'ada@acme.test')
      expect(t).not.toMatch(/^Emailed/)
      expect(t).not.toContain('The reply goes')
      expect(t).toContain('Do not write controlled information here.')
    }
    expect(whereItGoes(cloud, { restricted: true, because: 'This plan is marked CUI.' }, null)).toMatch(/^This plan is marked CUI\. .*your text is not emailed/)
  })
  it('says so when a self-hosted install has nobody to read it', () => {
    const own = { emailed: false, address: null, deployment: 'airgapped' as const, readable: true }
    expect(whereItGoes(own, clear, null)).toMatch(/kept here for the person who runs it/)
    expect(whereItGoes({ ...own, readable: false }, clear, null)).toMatch(/Nobody is set up to read feedback/)
    expect(whereItGoes({ ...own, readable: false }, { restricted: true, because: null }, null)).toMatch(/Nobody is set up to read feedback/)
  })
  it('knows which pages are about one project', () => {
    for (const p of ['/dashboard/project', '/dashboard/quality', '/dashboard/tools']) expect(isProjectPath(p), p).toBe(true)
    for (const p of ['/dashboard', '/dashboard/help', '/dashboard/plan/x', '/dashboard/programs', '/dashboard/org', '/dashboard/account', null]) expect(isProjectPath(p), String(p)).toBe(false)
  })
})
