// Which relationships drive, from the CPM engine's own relationship free float, never from gaps between dates (lags,
// calendars, progress and constraints make those unreliable). Used by the Gantt chart's logic list, its trace, and the
// float paths. Pure.

import type { CpmLinkFloat, ProgressMode } from './types'

export interface LogicLink { predecessorId: string; successorId: string; type: 'FS' | 'SS' | 'FF' | 'SF'; lag: number }
export interface FlaggedLink extends LogicLink {
  /** Work days (predecessor's calendar) the link has to spare before it moves the successor; null when either end is finished or it was not calculated */
  freeFloat: number | null
  /** The link sets its successor's early date; null when unknown */
  driving: boolean | null
}

const key = (from: string, to: string, type: string, lag: number) => `${from}>${to}:${type}:${lag}`

/** Every relationship with its free float and whether it drives (linkFloat at or under zero). */
export function flagLinks<T extends LogicLink>(links: readonly T[], linkFloat: readonly CpmLinkFloat[] | null | undefined, opts: { progressMode?: ProgressMode; /** Activities with an actual start and no actual finish */ inProgress?: ReadonlySet<string> } = {}): (T & FlaggedLink)[] {
  const ff = new Map((linkFloat ?? []).map(l => [key(l.from, l.to, l.type, l.lag), l.freeFloat]))
  return links.map(l => {
    const f = ff.get(key(l.predecessorId, l.successorId, l.type, l.lag))
    if (f === undefined) return { ...l, freeFloat: null, driving: null }
    // Progress Override lets started work go on without its FS and SS predecessors, so they set nothing.
    const ignored = opts.progressMode === 'override' && (l.type === 'FS' || l.type === 'SS') && !!opts.inProgress?.has(l.successorId)
    return { ...l, freeFloat: f, driving: !ignored && f <= 0 }
  })
}

/** Everything that drives an activity: back through every driving link, all tied branches included, to where the logic starts. */
export function drivingChain<T extends FlaggedLink>(links: readonly T[], id: string): { ids: Set<string>; links: T[] } {
  const into = new Map<string, T[]>()
  for (const l of links) if (l.driving) { const list = into.get(l.successorId); if (list) list.push(l); else into.set(l.successorId, [l]) }
  const ids = new Set([id]), out: T[] = [], stack = [id]
  while (stack.length) {
    for (const l of into.get(stack.pop()!) ?? []) {
      out.push(l)
      if (!ids.has(l.predecessorId)) { ids.add(l.predecessorId); stack.push(l.predecessorId) }
    }
  }
  return { ids, links: out }
}
