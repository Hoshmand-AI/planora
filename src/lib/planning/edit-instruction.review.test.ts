import { describe, it, expect } from 'vitest'
import { readClause, readInstruction, type RefActivity } from './edit-instruction'
import { interpretInstruction } from '@/lib/server/edit-interpret'

// Misreads found by a line-by-line review: each showed the wrong activity or constraint in the preview.
const acts: RefActivity[] = [
  { id: 'a1', code: '1', name: 'Mobilize' }, { id: 'a2', code: '2', name: 'Excavate' }, { id: 'a3', code: '3', name: 'Level 2 Framing' },
  { id: 'a4', code: '4', name: 'Slab' }, { id: 'a5', code: '5', name: 'Roof Framing' }, { id: 'a6', code: '6', name: 'Roofing' },
  { id: 'a7', code: '15', name: 'Drywall' }, { id: 'a8', code: '8', name: 'Interior Finishes' }, { id: 'a9', code: '9', name: 'Backfill after waterproofing' },
  { id: 'b1', code: 'A1010', name: 'Steel erection' },
]
const step = (t: string, o = {}) => { const r = readClause(t, acts, o); return r && 'step' in r ? r.step : r }

describe('plain-English edits: names, numbers and negation', () => {
  it('a number inside a name is not an activity ID', () => {
    expect(step('extend Level 2 Framing by 5 days')).toEqual({ op: 'duration', activityId: 'a3', delta: 5 })
    expect(step('extend 2 by 5 days')).toEqual({ op: 'duration', activityId: 'a2', delta: 5 })
    expect(step('extend activity #15 by 2 days')).toEqual({ op: 'duration', activityId: 'a7', delta: 2 })
    expect(step('extend A1010 steel by 2 days')).toEqual({ op: 'duration', activityId: 'b1', delta: 2 })
    const r = readClause('Mobilize must finish before March 15', acts)
    expect(r && 'step' in r).toBe(false)
  })
  it('a multi-word name before "N days after" is kept whole', () => {
    expect(step('Roof Framing 5 days after Slab')).toEqual({ op: 'link', from: 'a4', to: 'a5', type: 'FS', lag: 5 })
    expect(step('start Roof Framing 3 days after Slab starts')).toEqual({ op: 'link', from: 'a4', to: 'a5', type: 'SS', lag: 3 })
    expect(step('Roofing after Roof Framing')).toEqual({ op: 'link', from: 'a5', to: 'a6', type: 'FS', lag: 0 })
    expect(step('Interior Finishes after Drywall')).toEqual({ op: 'link', from: 'a7', to: 'a8', type: 'FS', lag: 0 })
    expect(step('Roofing finishes 2 days after Roof Framing finishes')).toEqual({ op: 'link', from: 'a5', to: 'a6', type: 'FF', lag: 2 })
  })
  it('a negated "after" or "before" sets the right constraint', () => {
    expect(step('Roofing cannot finish after 03/15/2027')).toMatchObject({ type: 'FNLT', date: '2027-03-15' })
    expect(step('Roofing must not start after 03/15/2027')).toMatchObject({ type: 'SNLT' })
    expect(step('Roofing must not start before 03/15/2027')).toMatchObject({ type: 'SNET' })
    expect(step('Roofing must start after 03/15/2027')).toMatchObject({ type: 'SNET' })
    expect(step('Roofing must finish by 03/15/2027')).toMatchObject({ type: 'FNLT' })
    expect(step('Roofing must finish no later than 03/15/2027')).toMatchObject({ type: 'FNLT' })
    expect(step('Roofing must start no earlier than 03/15/2027')).toMatchObject({ type: 'SNET' })
    expect(step('Backfill after waterproofing must finish on 03/15/2027')).toMatchObject({ activityId: 'a9', type: 'MFO' })
  })
  it('lateness is not a duration, and days can be taken off without deleting the activity', () => {
    expect(readClause('A1010 is 5 days late', acts)).toBeNull()
    expect(step('remove 5 days from A1010', { allowStructural: true })).toEqual({ op: 'duration', activityId: 'b1', delta: -5 })
    expect(step('remove A1010', { allowStructural: true })).toEqual({ op: 'remove', activityId: 'b1' })
    expect(readClause('delay A1010 by 5 days', acts)).toBeNull()
  })
  it('two edits joined by "and" are both read or the clause is refused, never half applied', () => {
    const r = readInstruction('extend A1010 by 5 days and shorten Slab by 3 days', acts)
    const steps = r.filter(x => x.step)
    expect(steps.length === 2 || steps.length === 0).toBe(true)
  })
})

describe('plain-English edits: no amount is lost or turned around', () => {
  const two: RefActivity[] = [
    { id: 'x', code: 'A1030', name: 'Footings' }, { id: 'y', code: 'A1040', name: 'Walls' }, { id: 'c', code: 'A1050', name: 'Cure 7 days' },
    { id: 'l', code: 'A1060', name: 'Lead abatement' }, { id: 'f', code: 'A1070', name: 'Interior Finishes' },
  ]
  const read = (t: string) => { const r = readClause(t, two); return r && 'step' in r ? r.step : r }
  const link = (from: string, to: string, lag: number, type = 'FS') => ({ op: 'link', from, to, type, lag })

  it('a lead or a minus sign makes the lag negative', () => {
    for (const t of ['with 2 days lead', 'with a lead of 2 days', 'with lead 2 days', 'with -2 days lag', 'with \u22122 days lag', 'FS -2 days', 'lag -2 days', 'FS-2d', 'with minus two days lag']) expect([t, read(`link A1030 to A1040 ${t}`)]).toEqual([t, link('x', 'y', -2)])
    expect(read('link A1030 to A1040 SS-2d')).toEqual(link('x', 'y', -2, 'SS'))
    expect(read('link A1030 to A1040 with 2 days lag')).toEqual(link('x', 'y', 2))
    expect(read('link A1030 to A1040 FS +2 days')).toEqual(link('x', 'y', 2))
    // The word in an activity's name says nothing about the lag.
    expect(read('link Lead abatement to A1040 with 2 days lag')).toEqual(link('l', 'y', 2))
    expect(read('A1040 -2 days after A1030')).toBeNull()
    expect(read('A1040 2 days after A1030')).toEqual(link('x', 'y', 2))
  })
  it('a dash that may not be a minus sign is refused; an activity ID that looks like a type and a lag is an ID', () => {
    expect(read('link A1030 to A1040 (-2 days)')).toEqual(link('x', 'y', -2))
    expect(readClause('link A1030 to A1040 - 2 days lag', two)).toHaveProperty('error')
    expect(read('link A1030 to A1040 FF - 3 days')).toEqual(link('x', 'y', -3, 'FF'))
    const ids: RefActivity[] = [{ id: 'x', code: 'A1030', name: 'Footings' }, { id: 's', code: 'SS-2W', name: 'Panels' }, { id: 't', code: 'A-2D', name: 'Pour' }]
    expect(readClause('link A1030 to SS-2W', ids)).toEqual({ step: link('x', 's', 0) })
    expect(readClause('link SS-2W to A1030', ids)).toEqual({ step: link('s', 'x', 0) })
    expect(readClause('A-2D before A1030', ids)).toEqual({ step: link('t', 'x', 0) })
  })
  it('days before "before", and an overlap, are refused and not read as a plain link', () => {
    for (const t of ['start A1030 3 days before A1040', 'A1030 must start 2 weeks before A1040', 'A1040 starts 3 days before A1030 finishes', 'finish A1030 5 days before A1040', 'A1030 must finish 3 days before A1040 starts', 'A1040 starts before A1030 finishes']) expect([t, read(t)]).toEqual([t, null])
    expect(read('Cure 7 days before A1040')).toEqual(link('c', 'y', 0))
    expect(read('A1030 starts before A1040')).toEqual(link('x', 'y', 0))
    expect(read('A1030 before A1040 starts')).toEqual(link('x', 'y', 0))
    expect(read('start A1030 before Interior Finishes')).toEqual(link('x', 'f', 0))
  })
  it('a clause with two amounts is refused; one amount with words after it is read', () => {
    for (const t of ['extend A1030 by 5 days and A1040 by 3 days', 'shorten A1030 by 3 days, A1040 by 2 days', 'extend A1030 by 5 days and 3 hours', 'set A1030 to 12 days and A1040 to 5 days', 'A1030 takes 10 days and A1040 takes 5 days', 'extend A1030 by 1 week and 2 days']) expect([t, read(t)]).toEqual([t, null])
    expect(read('extend A1030 by 5 days due to rain')).toEqual({ op: 'duration', activityId: 'x', delta: 5 })
    expect(read('extend A1030 by about 5 work days')).toEqual({ op: 'duration', activityId: 'x', delta: 5 })
  })
  it('says how many changes past the limit were not read', async () => {
    const o = { role: 'admin', classification: null, structural: false, purpose: 'test' }
    const many = (n: number) => interpretInstruction(Array(n).fill('extend A1030 by 1 day').join('; '), two, o)
    expect(await many(25)).toMatchObject({ clauses: { length: 20 }, note: expect.stringMatching(/up to 20 changes at a time; the last 5 were left out/) })
    expect((await many(20)).note).toBeNull()
  })
})
