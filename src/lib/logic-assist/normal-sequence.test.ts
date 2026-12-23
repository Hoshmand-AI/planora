// Ordinary building sequence must not be listed as logic to double-check, and a link that is wrong on every floor is
// one line with its count.
import { describe, expect, it } from 'vitest'
import { classifyName } from './categories'
import { suggestLogic, type LogicActivity, type LogicLink } from './suggest'
import { classifyActivity } from '@/lib/semantic/taxonomy'
import { outOfSequenceLines } from '@/lib/analysis/logic-lines'

const net = (chains: string[][]) => {
  const activities: LogicActivity[] = [], links: LogicLink[] = []
  chains.forEach((names, c) => names.forEach((name, i) => {
    activities.push({ id: `${c}-${i}`, activityId: `A${c}${i}`, name, activityType: 'task', status: 'not_started' })
    if (i) links.push({ predecessorId: `${c}-${i - 1}`, successorId: `${c}-${i}`, type: 'FS', lag: 0 })
  }))
  return outOfSequenceLines(suggestLogic(activities, links))
}

describe('normal construction sequence', () => {
  it('reads elevated concrete as structure, not footing cure', () => {
    for (const n of ['Place and cure concrete on metal deck', 'Pour and cure elevated slab', 'Pour concrete on deck', 'Place concrete on metal deck']) expect(classifyName(n).stage).toBe('structure')
    expect(classifyName('Cure footings').stage).toBe('cure')
  })
  it('reads trim-out as trim-out whatever trades it lists', () => {
    expect(classifyName('Plumbing, electrical and HVAC trim-out').stage).toBe('mepTrim')
    expect(classifyName('Plumbing, electrical and HVAC rough-in').stage).toBe('mepRough')
  })
  it('reads a ceiling with its lights as finishes', () => {
    expect(classifyName('Install ceiling grid and light fixtures').stage).toBe('finishes')
  })
  it('flags none of the four sequences a hospital file was flagged for', () => {
    expect(net([
      ['Erect structural steel', 'Place and cure concrete on metal deck'],
      ['Install ceiling grid and light fixtures', 'Install flooring'],
      ['Install flooring', 'Plumbing, electrical and HVAC trim-out'],
      ['Install casework', 'Plumbing, electrical and HVAC trim-out'],
    ])).toEqual([])
  })
  it('flags none of the ordinary links a high-rise file was flagged for', () => {
    expect(net([
      ['Project Substantial Completion', 'Punch List and Closeout'],
      ['Punch List', 'Project Substantial Completion'],
      ['Cure Slab', 'Shoring Removal'],
      ['Cure Slab Level 3', 'Reshore Level 3'],
      ['Overhead MEP Rough-in', 'Wall Framing'],
      ['Above-ceiling Rough-in', 'Metal stud framing'],
    ])).toEqual([])
  })
  it('lets backfill follow the work it covers, and still flags digging after it', () => {
    expect(net([['Foundation walls', 'Backfill'], ['Waterproof foundation walls', 'Backfill and compact'], ['Underslab plumbing', 'Backfill']])).toEqual([])
    expect(net([['Foundation walls', 'Mass excavation']])).toHaveLength(1)
    expect(net([['Foundation walls', 'Excavate and backfill']])).toHaveLength(1)
  })
  it('still flags in-wall rough-in before the framing it goes into', () => {
    expect(net([['In-wall MEP Rough-in', 'Wall Framing']])).toHaveLength(1)
    expect(net([['Overhead and in-wall MEP Rough-in', 'Wall Framing']])).toHaveLength(1)
    expect(net([['Cure footings', 'Excavation shoring']])).toHaveLength(1)
  })
  it('tells shores under a slab from the shoring of an excavation', () => {
    for (const n of ['Shoring Removal', 'Remove shores Level 2', 'Reshoring L4']) { expect(classifyName(n).stage, n).toBe('structure'); expect(classifyActivity(n).category, n).toBe('structure_concrete') }
    for (const n of ['Excavation shoring removal', 'Trench shoring removal', 'Install shoring', 'Remove shoring and backfill']) { expect(classifyName(n).stage, n).toBe('earthwork'); expect(classifyActivity(n).category, n).toBe('earthwork') }
  })
  it('gives shoring removal no usual order: the name does not say whether it held an excavation or a slab', () => {
    const others = ['Backfill', 'Backfill foundation walls', 'Backfill at foundation walls', 'Backfill excavation', 'Site utilities', 'Slab on grade', 'Waterproofing', 'Cure slab', 'Foundation walls']
    for (const n of ['Remove shoring', 'Shoring removal', 'Remove Shoring & Bracing', 'Reshore removal', 'Excavation shoring removal'])
      for (const o of others) { expect(net([[n, o]]), `${n} > ${o}`).toEqual([]); expect(net([[o, n]]), `${o} > ${n}`).toEqual([]) }
    // Nor is the wrong direction proposed for a loose end; the cure it waits for still is.
    const proposed = (names: string[]) => suggestLogic(names.map((name, i) => ({ id: `${i}`, activityId: `A${i}`, name, activityType: 'task', status: 'not_started' })), []).suggestions.map(s => `${s.predecessor.name} > ${s.successor.name}`)
    expect(proposed(['Backfill', 'Remove shoring'])).toEqual([])
    expect(proposed(['Cure slab', 'Remove shoring'])).toEqual(['Cure slab > Remove shoring'])
    // Putting shoring in still has one.
    expect(net([['Footings', 'Install excavation shoring']])).toHaveLength(1)
  })
  it('does not tie site lighting to building start-up', () => {
    expect(classifyName('Exterior Lighting').stage).toBe('siteLighting')
    expect(classifyName('Exterior Cladding').stage).toBe('skin')
    expect(classifyName('Install light fixtures').stage).toBe('mepTrim')
    const names = ['Final Site Lighting', 'HVAC Start-up', 'Punch List']
    const r = suggestLogic(names.map((name, i) => ({ id: `${i}`, activityId: `A${i}`, name, activityType: 'task', status: 'not_started' })), [{ predecessorId: '1', successorId: '2', type: 'FS', lag: 0 }])
    expect(r.suggestions.map(s => `${s.predecessor.name} > ${s.successor.name}`)).toEqual(['Final Site Lighting > Punch List'])
  })
  it('a delay event is not the work it names: neither of its links has a usual order', () => {
    const event = 'Differing Site Condition - Rock at Tower A Piers'
    expect(net([[event, 'Drilled Piers - Tower A'], [event, 'Revised Pier Design and Owner Approval - Tower A']])).toEqual([])
    for (const n of [event, 'Delay - footings', 'Stop work order at foundations', 'Change order 4 foundations', 'Weather impact to foundations', 'Suspension of work - piers']) expect(classifyName(n, 'Foundations').stage, n).toBeNull()
    // Ordinary work with the same words keeps its trade.
    expect(classifyName('Install impact windows').stage).toBe('skin')
    expect(classifyName('Ceiling suspension grid').stage).toBe('finishes')
    expect(classifyName('Drilled Piers - Tower A').stage).toBe('deepfdn')
  })
  it('a wrong link on ten floors is one line that says ten', () => {
    const lines = net(Array.from({ length: 10 }, () => ['Paint walls', 'Hang drywall']))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ links: 10 })
    expect(lines[0].text).toMatch(/^Finishes before drywall: 10 links, e\.g\. A00 Paint walls → A01 Hang drywall$/)
  })
})
