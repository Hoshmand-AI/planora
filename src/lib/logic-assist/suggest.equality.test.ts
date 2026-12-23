import { describe, expect, it } from 'vitest'
import { suggestLogic, type LogicActivity, type LogicAssistResult, type LogicLink, type SuggestOptions } from './suggest'
import { suggestLogic as reference } from './suggest-reference.fixture'
import { phrasesIn, STAGES } from './categories'
import type { FirmSequencing } from './firm-patterns'

// The logic helper was made fast by grouping activities instead of scoring every pair. Its answer must
// not change: these tests compare it, field for field, with the version it replaced.

const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
const WORK = ['Notice to proceed', 'Mobilize', 'Excavate footings', 'Footings', 'Cure concrete', 'Underslab plumbing', 'Slab on grade', 'Structural steel', 'Roofing', 'Curtain wall', 'Metal stud framing', 'MEP rough-in',
  'Ductwork rough-in', 'Drywall', 'Paint', 'Light fixtures trim-out', 'Punch list', 'Final inspection', 'Substantial completion', 'Final completion', 'Submit steel shop drawings', 'Deliver steel', 'Fabricate curtain wall',
  'Building permit', 'Framing inspection', 'Rough-in inspection', 'Set generators', 'Energize switchgear', 'Commissioning', 'Owner coordination', 'Task', 'Closeout documents', 'Paving', 'Doors and hardware', 'Approve switchgear submittal']
const PLACES = ['', '', 'Level 1', 'Level 2', 'Level 3', 'Level 10', 'Area A', 'Area B', 'Zone A', 'Bldg A Level 1', 'Bldg A Level 2', 'Bldg B Level 1', 'North', 'East', 'Grid 1-5', 'Building C, Level 2, Area B', 'Basement', 'Mezzanine']
const WBS = ['', 'Shell', 'Interiors', 'Interiors.Level 2', 'Bldg A.Core', 'Site']

const FIRM: FirmSequencing = {
  projectCount: 4, linksRead: 100, overlapShare: 0.2,
  patterns: [
    { from: 'mepRough', to: 'drywall', fromLabel: 'MEP rough-in', toLabel: 'drywall', projects: 3, of: 4, share: 0.75, type: 'SS', typeProjects: 3, lag: 5, usual: true },
    { from: 'finishes', to: 'framing', fromLabel: 'finishes', toLabel: 'framing', projects: 2, of: 3, share: 0.67, type: 'FS', typeProjects: 2, lag: 0, usual: false },
    { from: 'roofing', to: 'structure', fromLabel: 'roofing', toLabel: 'structure', projects: 2, of: 2, share: 1, type: 'SF', typeProjects: 2, lag: 40, usual: false },
  ],
}

/** A random network: unlinked work, loops, repeated links, links to nothing, completed work, unknown names. */
function network(seed: number, n: number, density: number): { acts: LogicActivity[]; links: LogicLink[] } {
  const r = rng(seed), pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]
  const places = seed % 3 === 0 ? PLACES.slice(0, 3) : PLACES
  const acts: LogicActivity[] = Array.from({ length: n }, (_, i) => ({
    id: `x${(i * 7919) % 100003}`, activityId: `A${i}`, name: `${pick(WORK)} ${pick(places)}`.trim(), wbs: pick(WBS),
    ...(r() < 0.9 ? { activityType: r() < 0.1 ? 'milestone' as const : r() < 0.05 ? 'loe' as const : 'task' as const } : {}),
    status: r() < 0.15 ? 'complete' as const : 'not_started' as const, ...(r() < 0.02 ? { milestoneKind: pick(['start', 'finish'] as const) } : {}),
  }))
  const links: LogicLink[] = []
  for (let i = 0; i < n * density; i++) {
    const a = Math.floor(r() * n), b = r() < 0.9 ? Math.min(n - 1, a + 1 + Math.floor(r() * 12)) : Math.floor(r() * n)
    links.push({ predecessorId: acts[a].id, successorId: r() < 0.02 ? 'missing' : acts[b].id, type: pick(['FS', 'FS', 'FS', 'SS', 'FF'] as const), lag: r() < 0.8 ? 0 : Math.round(r() * 10 - 3) })
  }
  return { acts, links }
}
/** Everything but the advisory list of links to double-check, whose rules are not part of the search. */
const answer = (r: LogicAssistResult) => ({ ...r, summary: { ...r.summary, outOfSequence: 0 }, suggestions: r.suggestions.filter(x => x.kind !== 'out_of_sequence') })
const same = (acts: LogicActivity[], links: LogicLink[], opts?: SuggestOptions) => expect(answer(suggestLogic(acts, links, opts))).toEqual(answer(reference(acts, links, opts)))

describe('phrases are found by their first word', () => {
  it('exactly as comparing the name with every phrase finds them', () => {
    const all = STAGES.flatMap(st => [...st.phrases].sort((x, y) => y[0].length - x[0].length).map(([p]) => ({ stage: st.id, p, re: new RegExp(`(?:^| )${p}(?= |$)`) })))
    const words = [...all.map(x => x.p), ...all.map(x => x.p.split(' ')[0]), 'level', '2', 'steelwork', '']
    const r = rng(9), pick = () => words[Math.floor(r() * words.length)]
    for (let i = 0; i < 4000; i++) {
      const text = Array.from({ length: Math.floor(r() * 5) }, pick).filter(Boolean).join(' ')
      expect(phrasesIn(text).map(x => `${x.stage.id}:${x.text}`), text).toEqual(all.filter(x => x.re.test(text)).map(x => `${x.stage}:${x.p}`))
    }
  })
})

describe('the fast logic helper gives the same answer as the one it replaced', () => {
  it.each([0.1, 0.4, 0.8, 1.6])('on random networks with %s links per activity', density => {
    for (let seed = 1; seed <= 10; seed++) {
      const { acts, links } = network(seed * 31, 20 + seed * 14, density)
      same(acts, links)
      same(acts, links, { firm: FIRM, minConfidence: seed % 2 ? 0.05 : 0.5 })
      same(acts, links, { suspicious: false })
    }
  }, 30_000) // the old version compares every pair, which takes a while on a busy machine
  it('on a file with one location and one WBS group, where many activities tie', () => {
    const { acts, links } = network(5, 300, 0.5)
    same(acts.map(a => ({ ...a, name: a.name.split(' Level')[0], wbs: 'All work' })), links)
    same(acts.map((a, i) => ({ ...a, name: i % 2 ? 'Drywall' : 'MEP rough-in', wbs: i % 5 ? 'North' : 'South' })), [])
  })
  it('on files where nearly every activity has its own location', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const { acts, links } = network(seed * 101, 350, 0.6)
      same(acts.map((a, i) => ({ ...a, name: `${a.name.replace(/ (Level|Area|Zone|Bldg|Building|Grid|North|East).*/, '')} - Bldg ${1 + i % 7} Level ${i % 20} Area ${i % (10 + seed * 20)}` })), links, seed % 2 ? undefined : { firm: FIRM })
    }
  }, 30_000)
  it('on empty and tiny files', () => {
    same([], [])
    same([{ id: 'a', activityId: 'A', name: 'Drywall' }], [])
    same([{ id: 'a', activityId: 'A', name: 'Drywall' }, { id: 'b', activityId: 'B', name: 'Paint' }], [{ predecessorId: 'a', successorId: 'a' }])
  })
  it('on a messy 2,000-activity file, well inside the time the old one took', () => {
    const { acts, links } = network(77, 2000, 0.7)
    const t0 = performance.now(); const fast = suggestLogic(acts, links); const t1 = performance.now()
    const old = reference(acts, links); const t2 = performance.now()
    expect(answer(fast)).toEqual(answer(old))
    // About 15 times faster on the audit's files; half is a floor that holds on a busy test machine.
    expect(t1 - t0).toBeLessThan((t2 - t1) / 2)
  }, 60_000)
})
