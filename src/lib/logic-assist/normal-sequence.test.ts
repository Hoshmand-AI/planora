// Ordinary building sequence must not be listed as logic to double-check, and a link that is wrong on every floor is
// one line with its count.
import { describe, expect, it } from 'vitest'
import { classifyName } from './categories'
import { suggestLogic, type LogicActivity, type LogicLink } from './suggest'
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
  it('a wrong link on ten floors is one line that says ten', () => {
    const lines = net(Array.from({ length: 10 }, () => ['Paint walls', 'Hang drywall']))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ links: 10 })
    expect(lines[0].text).toMatch(/^Finishes before drywall: 10 links, e\.g\. A00 Paint walls → A01 Hang drywall$/)
  })
})
