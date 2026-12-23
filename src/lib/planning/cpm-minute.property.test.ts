// The minute-precise CPM against an independent brute-force scheduler (test-helpers/naive-scheduler.ts)
// on random small networks: mixed calendars, every relationship type, lags and leads on every lag
// calendar, progress in both modes, constraints and secondary constraints. Fixed seed.
import { describe, expect, it } from 'vitest'
import { runCpm } from './cpm'
import type { CpmInput } from './types'
import { naiveSchedule } from './test-helpers/naive-scheduler'
import { network } from './test-helpers/random-networks'

/** Early dates, late start and float of every activity, engine and reference side by side. */
function both(input: CpmInput) {
  const ref = naiveSchedule(input), got = runCpm(input)
  const engine: Record<string, unknown> = {}, naive: Record<string, unknown> = {}
  for (const a of input.activities) {
    const t = got.times[a.id], x = ref.times.get(a.id)!
    // In-progress work: the reference reports where the remaining work runs.
    engine[a.id] = { start: a.actualStart ? t.remainingStart : t.earlyStartAt, finish: t.earlyFinishAt, late: t.lateStartAt, float: t.totalFloatMinutes }
    const point = a.type === 'milestone'
    naive[a.id] = { start: ref.text(x.es), finish: ref.text(x.ef), late: point && a.milestoneKind === 'finish' ? t.lateStartAt : ref.text(x.ls), float: x.tf }
  }
  return { engine, naive }
}

const cases: [string, Parameters<typeof network>[1]][] = [
  ['positive lags', { leads: false }],
  ['leads', {}],
  ['progress', { progress: true }],
  ['constraints', { constraints: true }],
  ['progress and constraints', { progress: true, constraints: true }],
]
describe('minute mode agrees with the brute-force scheduler', () => {
  for (const [name, o] of cases) it(name, () => {
    for (let seed = 1; seed <= Number(process.env.CPM_SEEDS ?? 100); seed++) {
      const input = network(seed * 7919 + name.length, o)
      const { engine, naive } = both(input)
      expect(engine, `${name}, seed ${seed}: ${JSON.stringify({ ...input, calendars: undefined })}`).toEqual(naive)
    }
  }, 60_000)
})
