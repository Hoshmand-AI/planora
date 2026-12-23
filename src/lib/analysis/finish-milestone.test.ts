import { describe, it, expect } from 'vitest'
import { pickFinishCandidate, type FinishCandidate } from '@/lib/analysis/finish-milestone'

const c = (code: string, name: string, extra: Partial<FinishCandidate> = {}): FinishCandidate =>
  ({ id: code, code, name, isMilestone: true, hasSuccessor: false, finish: '2026-06-30', ...extra })

describe('pickFinishCandidate', () => {
  it('prefers Substantial Completion with a finish constraint over Final Completion and over an MFO interim milestone', () => {
    const pick = pickFinishCandidate([
      c('M2000', 'Dry-In', { constraintType: 'MFO', finish: '2027-01-01' }),
      c('M9000', 'Substantial Completion', { constraintType: 'CS_MEOB', hasSuccessor: true }),
      c('M9100', 'Final Completion', { finish: '2026-08-01' }),
    ])
    expect(pick?.pick.code).toBe('M9000')
  })
  it('never lets interim milestones (topping out, enclosure, mobilization, NTP) win over a completion milestone', () => {
    const interim = ['Topping Out', 'Building Enclosed', 'Mobilization', 'NTP', 'Notice to Proceed'].map((n, i) => c(`I${i}`, n, { constraintType: 'MFO', finish: '2028-01-01' }))
    expect(pickFinishCandidate([...interim, c('F', 'Project Completion', { hasSuccessor: true })])?.pick.code).toBe('F')
  })
  it('uses the P6 milestone type: a finish milestone beats a start milestone at the end of the network', () => {
    expect(pickFinishCandidate([c('S1', 'Milestone 1', { milestoneKind: 'start', finish: '2026-07-01' }), c('F1', 'Milestone 2', { milestoneKind: 'finish' })])?.pick.code).toBe('F1')
  })
  it('a second finish constraint on an open-ended task does not replace the finish milestone, beside a mandatory start or not', () => {
    const end = c('C', 'Building Complete', { milestoneKind: 'finish', finish: '2026-05-22' })
    for (const constraintType of ['SNET', 'CS_MSOA', 'MSO', 'CS_MANDSTART', null])
      expect(pickFinishCandidate([c('S', 'Order spare parts', { isMilestone: false, constraintType, constraint2Type: 'FNLT', finish: '2026-01-16' }), end])?.pick.code).toBe('C')
  })
  it('between two like milestones, the one its second constraint limits is the finish, unless the first is mandatory', () => {
    const two = (constraintType: string) => pickFinishCandidate([c('A', 'Area A done', { constraintType, constraint2Type: 'FNLT', finish: '2026-05-01' }), c('B', 'Area B done', { finish: '2026-05-22' })])?.pick.code
    expect([two('SNET'), two('MSO')]).toEqual(['A', 'B'])
    const task = c('T', 'Order spare parts', { isMilestone: false, constraintType: 'SNET', constraint2Type: 'FNLT', finish: '2026-01-16' })
    expect(pickFinishCandidate([task, c('W', 'Paint', { isMilestone: false, finish: '2026-05-22' })])?.pick.code).toBe('W')
  })
  it('the project milestone comes before a tower with its own finish constraint or an open end', () => {
    const job = (a: Partial<FinishCandidate>, project = 'Project Substantial Completion') => [
      c('A-90', 'Substantial Completion - Tower A', { hasSuccessor: true, finish: '2027-06-04', ...a }), c('B-90', 'Substantial Completion - Tower B', { hasSuccessor: true }),
      c('MS-90', project, { hasSuccessor: true, finish: '2027-07-06' }), c('MS-99', 'Final Completion', { finish: '2027-08-03' })]
    const links = [{ from: 'A-90', to: 'MS-90' }, { from: 'B-90', to: 'MS-90' }, { from: 'MS-90', to: 'MS-99' }]
    for (const a of [{ constraintType: 'FNLT' }, { hasSuccessor: false }, { constraintType: 'FNLT', isMilestone: false }]) {
      expect(pickFinishCandidate(job(a), null, a.hasSuccessor === false ? links.slice(1) : links)?.pick.code).toBe('MS-90')
      expect(pickFinishCandidate(job(a), 'A-90', links)?.pick.code).toBe('A-90')
    }
    // Not named for the project, but after both towers.
    expect(pickFinishCandidate(job({ constraintType: 'FNLT' }, 'Substantial Completion'), null, links)?.pick.code).toBe('MS-90')
    // A handover of one tower is a part too.
    expect(pickFinishCandidate([...job({}), c('H', 'Tower A Handover', { constraintType: 'MFO' })], null, links)?.pick.code).toBe('MS-90')
  })
  it('beside a single part, "Project Completion" may be the end of closeout and does not replace it', () => {
    const one = [c('B', 'Building Substantial Completion', { constraintType: 'FNLT', hasSuccessor: true }), c('P', 'Project Completion', { finish: '2026-09-01' })]
    expect(pickFinishCandidate(one, null, [{ from: 'B', to: 'P' }])?.pick.code).toBe('B')
  })
  it('phases in sequence: the project milestone wins without a link from the phases', () => {
    const all = [c('A', 'Substantial Completion - Tower A', { hasSuccessor: true, finish: '2026-05-01' }), c('B', 'Substantial Completion - Tower B', { hasSuccessor: true }), c('P', 'Project Substantial Completion', { hasSuccessor: true })]
    const links = [{ from: 'A', to: 'x' }, { from: 'x', to: 'B' }, { from: 'y', to: 'P' }]
    expect(pickFinishCandidate(all, null, links)?.pick.code).toBe('P')
    // Tied with a single part: the name is compared before the logic.
    expect(pickFinishCandidate([all[1], c('Q', 'Project Completion', { hasSuccessor: true })], null, [{ from: 'Q', to: 'B' }])?.pick.code).toBe('Q')
  })
  it('honours a designated milestone by id or code', () => {
    const list = [c('M9000', 'Substantial Completion'), c('M5000', 'Owner move-in', { hasSuccessor: true })]
    expect(pickFinishCandidate(list, 'M5000')).toMatchObject({ pick: { code: 'M5000' }, designated: true })
    expect(pickFinishCandidate(list, 'nope')).toMatchObject({ pick: { code: 'M9000' }, designated: false })
  })
})
