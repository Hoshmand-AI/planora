// Which relationships drive, from the CPM engine's own test (the one behind its longest path), never from gaps between
// dates and never from relationship free float: free float is counted on the predecessor's calendar, so a 7-day
// predecessor that finishes on Friday has two days of it before a 5-day successor it drives to Monday. Used by the Gantt chart's logic list, its trace, and the
// float paths. Pure.

import type { CpmLinkFloat, ProgressMode } from './types'

export interface LogicLink { predecessorId: string; successorId: string; type: 'FS' | 'SS' | 'FF' | 'SF'; lag: number; /** '24h' = the lag is elapsed time */ lagCalendar?: string | null }
export interface FlaggedLink extends LogicLink {
  /** Relationship free float, in work days of the predecessor's calendar; null when either end is finished, or it was not calculated or cannot act */
  freeFloat: number | null
  /** Work days (successor's calendar) before the link moves the successor: 0 when it already does; null as freeFloat */
  gap: number | null
  /** Which of several driving links the longest path follows: the lowest */
  order?: number
  /** The link sets its successor's early date; null when unknown */
  driving: boolean | null
}

const key = (from: string, to: string, type: string, lag: number) => `${from}>${to}:${type}:${lag}`

/** Every relationship with its free float and whether it drives. */
export function flagLinks<T extends LogicLink>(links: readonly T[], linkFloat: readonly CpmLinkFloat[] | null | undefined, opts: { progressMode?: ProgressMode; /** Activities with an actual start and no actual finish */ inProgress?: ReadonlySet<string> } = {}): (T & FlaggedLink)[] {
  const ff = new Map((linkFloat ?? []).map(l => [key(l.from, l.to, l.type, l.lag), l]))
  return links.map(l => {
    const f = ff.get(key(l.predecessorId, l.successorId, l.type, l.lag))
    if (f === undefined) return { ...l, freeFloat: null, gap: null, driving: null }
    // Progress Override lets started work go on without its FS and SS predecessors, so they set nothing.
    const ignored = opts.progressMode === 'override' && (l.type === 'FS' || l.type === 'SS') && !!opts.inProgress?.has(l.successorId)
    return ignored ? { ...l, freeFloat: null, gap: null, driving: false } : { ...l, freeFloat: f.freeFloat, gap: f.gap, driving: f.driving, order: f.order }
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
