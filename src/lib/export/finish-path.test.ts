import { describe, it, expect } from 'vitest'
import type { Answer, AnswerValue } from '@/lib/planning/types'
import { PROJECT_TYPES, type ProjectType } from '@/lib/planning/types'
import { generateSchedule } from '@/lib/planning/generator'
import { evaluatePlan } from '@/lib/planning/evaluation'
import { profileFrom } from '@/lib/planning/elicitation'
import { finishPath } from '@/lib/planning/finish-path'
import { basisOfSchedule } from './narrative'
import { exportXer, p6ActivityName, xerText, P6_NAME_MAX } from './xer'
import { SUPPORTED_STATES } from '@/lib/knowledge/regions'

const k = (value: AnswerValue): Answer => ({ status: 'known', value, answeredAt: '2026-01-01T00:00:00Z' })
const plan = (type: ProjectType, state: string, sqft = 110000) => {
  const answers: Record<string, Answer> = { 'project.type': k(type), 'project.state': k(state), 'project.scope': k('new_construction'), 'project.gross_sqft': k(sqft), 'project.stories': k(3), 'project.target_start': k('2026-10-30'), 'project.value_musd': k(80) }
  return { answers, g: generateSchedule({ answers, today: '2026-09-30' }) }
}

describe('the path that drives the finish', () => {
  // A permit review on calendar days ends on a weekend and shows 1-3 days of float; the path went no further back.
  it.each([['healthcare', 110000], ['healthcare', 90000], ['commercial_office', 110000], ['data_center', 110000]] as const)('%s %i sf: starts at notice to proceed, through the permit', (type, sqft) => {
    const { g, answers } = plan(type, 'CA', sqft)
    const byId = new Map(g.activities.map(a => [a.id, a]))
    const path = finishPath(g.cpm).map(id => byId.get(id)!)
    expect(path[0].category).toBe('ntp')
    expect(g.cpm!.criticalPath.length).toBeLessThanOrEqual(path.length)
    const ev = evaluatePlan(g, answers, null, [])
    const md = basisOfSchedule({ planName: 'P', profile: profileFrom(answers), schedule: g, evaluation: ev, reviews: [], generatedBy: 'Ana', aiMode: 'offline' })
    const section = md.slice(md.indexOf('Critical (longest) path'))
    expect(section).toContain('| ID | Activity | Duration | Start | Finish | Total float |')
    expect(section.split('\n').find(l => /^\| A\d/.test(l))).toContain(`| ${path[0].code} |`)
    if (path.some(a => a.category.startsWith('permit'))) expect(ev.findings.some(f => f.startsWith('The critical path runs through'))).toBe(true)
  })
})

describe('activity names fit P6', () => {
  it('no generated name is over the limit, for any project type and state', () => {
    const long: string[] = []
    for (const type of PROJECT_TYPES) for (const state of [...SUPPORTED_STATES, 'OH']) {
      for (const a of plan(type, state).g.activities) if (xerText(a.name).length > P6_NAME_MAX) long.push(`${type} ${state}: ${a.name}`)
    }
    expect(long).toEqual([])
  }, 60_000)
  it('a longer name is cut after a whole word, "..." included in the limit', () => {
    const name = 'Plan check, structural review and issuance of the foundation permit by the authority having jurisdiction for the north and south towers of the hospital'
    const out = p6ActivityName(name)
    expect(out.length).toBeLessThanOrEqual(P6_NAME_MAX)
    expect(out.endsWith('...')).toBe(true)
    expect(name.startsWith(out.slice(0, -3))).toBe(true)
    expect(name[out.length - 3]).toBe(' ')
    expect(p6ActivityName('Pour slab')).toBe('Pour slab')
  })
  it('the reviewing authority is kept in the rationale', () => {
    const { g } = plan('healthcare', 'CA')
    const review = g.activities.filter(a => /: review & issuance/.test(a.name))
    expect(review.length).toBeGreaterThan(2)
    for (const a of review) expect(a.rationale.summary).toMatch(/Reviewed by: .+/)
    expect(exportXer(g, 'P')).not.toMatch(/California Department of Health Ca\t/)
  })
})
