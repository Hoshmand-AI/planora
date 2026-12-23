// What the Health page shows for the activities a check names: name, float and finish, and for the three relationship
// checks (leads, lags, link types) the links themselves. Codes come from the checks, so nothing is judged again here. Pure.

import type { Activity, Relationship } from '@/lib/db'

export interface OffenderDetail { name: string; float: number | null; finish: string | null }
export interface OffendingLink { from: string; to: string; type: string; lag: number }

export function offenderDetails(activities: readonly Activity[], codes: Iterable<string>): Record<string, OffenderDetail> {
  const byCode = new Map(activities.map(a => [a.activityId, a]))
  const out: Record<string, OffenderDetail> = {}
  for (const c of codes) {
    const a = byCode.get(c)
    if (!a || out[c]) continue
    const done = !!a.actualFinish || a.status === 'complete'
    out[c] = { name: a.name, float: done || !Number.isFinite(a.totalFloat) ? null : a.totalFloat, finish: (a.actualFinish || a.earlyFinish)?.slice(0, 10) ?? null }
  }
  return out
}

/** The links behind DCMA checks 2 (leads), 3 (lags) and 4 (relationship types): the same links the checks count, into unfinished work. */
export function offendingLinks(activities: readonly Activity[], relationships: readonly Relationship[], limit = 500): Record<2 | 3 | 4, OffendingLink[]> {
  const work = new Map(activities.filter(a => a.activityType !== 'summary' && a.activityType !== 'loe').map(a => [a.id, a]))
  const pick = (test: (r: Relationship) => boolean) => {
    const out: OffendingLink[] = []
    for (const r of relationships) {
      const p = work.get(r.predecessorId), s = work.get(r.successorId)
      if (!p || !s || s.actualFinish || s.status === 'complete' || !test(r)) continue
      out.push({ from: p.activityId, to: s.activityId, type: r.type, lag: r.lag })
      if (out.length === limit) break
    }
    return out
  }
  return { 2: pick(r => r.lag < 0), 3: pick(r => r.lag > 0), 4: pick(r => r.type !== 'FS') }
}
