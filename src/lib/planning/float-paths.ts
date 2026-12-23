// Multiple float paths into one activity: the most critical chain of work that ends there, then the second most
// critical, and so on, by the gap each link leaves (the idea behind Primavera's "multiple float paths, free float").
//
// Path 1 is the driving chain. Each next path is the unassigned predecessor closest to moving an activity already on a
// path: its relative float is the gap of that link plus the relative float of the activity it joins, so it is how many
// work days the path can slip before it moves the end activity. From there the path follows driving links back, taking
// the same one the engine's longest path takes. Each gap is counted on the calendar of the activity the link leads
// into (driving.ts); it is never converted. Pure.

import type { FlaggedLink, LogicLink } from './driving'

export type PathLink = LogicLink & Pick<FlaggedLink, 'gap' | 'order'>
export interface FloatPath {
  /** 1 = the driving path */
  path: number
  /** Work days this path can slip before it moves the end activity */
  relativeFloat: number
  /** Activity ids in the order of work; the end activity is on path 1 only */
  ids: string[]
  /** The activity of an earlier path this one joins (null for path 1) */
  joins: string | null
}

export const MAX_FLOAT_PATHS = 5

export function floatPaths(links: readonly PathLink[], endId: string, max = MAX_FLOAT_PATHS): FloatPath[] {
  // Finished work has no float left to rank, so only links between open activities (with a calculated gap) take part.
  const into = new Map<string, PathLink[]>()
  for (const l of links) if (l.gap != null) { const list = into.get(l.successorId); if (list) list.push(l); else into.set(l.successorId, [l]) }
  const slack = (l: PathLink) => l.gap!
  const rel = new Map<string, number>()
  const out: FloatPath[] = []

  /** Follows driving links back from an activity; of several, the one the longest path takes (a full tie goes to the first link listed, as it does there). */
  const trace = (id: string, at: number) => {
    const ids = [id]
    rel.set(id, at)
    for (let cur = id; ;) {
      const next = (into.get(cur) ?? []).filter(l => slack(l) === 0 && !rel.has(l.predecessorId))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0]
      if (!next) return ids.reverse()
      cur = next.predecessorId
      rel.set(cur, at); ids.push(cur)
    }
  }
  if (!into.has(endId)) return []
  out.push({ path: 1, relativeFloat: 0, ids: trace(endId, 0), joins: null })
  while (out.length < max) {
    let best: PathLink | null = null, bestFloat = Infinity
    for (const [to, list] of into) {
      const base = rel.get(to)
      if (base === undefined) continue
      for (const l of list) {
        if (rel.has(l.predecessorId)) continue
        const f = base + slack(l)
        if (f < bestFloat || (f === bestFloat && best && l.predecessorId.localeCompare(best.predecessorId) < 0)) { best = l; bestFloat = f }
      }
    }
    if (!best) break
    out.push({ path: out.length + 1, relativeFloat: bestFloat, ids: trace(best.predecessorId, bestFloat), joins: best.successorId })
  }
  return out
}
