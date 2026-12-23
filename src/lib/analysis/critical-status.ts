// What the "Critical activities" number on the dashboard can honestly say. A count of 0 is only a
// finding when RunF9 calculated the network; a file without logic (or one RunF9 could not
// calculate) has no critical path at all, and the dashboard must say why instead of showing 0.

import type { Activity } from '@/lib/db'
import { fmtDate } from '@/lib/format'
import { criticalRuleText } from '@/lib/planning/cpm-input'
import type { CriticalRule } from '@/lib/planning/types'

export interface CriticalPathStatus {
  /** false when the critical path cannot be determined (the count is then not shown) */
  determined: boolean
  /** open activities on the critical path (by the file's own rule, else total float <= 0), as calculated */
  count: number
  /** Short line under the number */
  label: string
  /** Why, in a sentence (null when the count speaks for itself) */
  detail: string | null
  /** Activities missing a predecessor or a successor, not counting the project's start and finish */
  openEnds: number
}

const isWork = (a: Pick<Activity, 'activityType'>) => a.activityType !== 'summary' && a.activityType !== 'loe'

export function criticalPathStatus(input: {
  activities: Pick<Activity, 'id' | 'activityType' | 'status' | 'actualFinish' | 'isCritical' | 'earlyStart' | 'earlyFinish'>[]
  links: { from: string; to: string }[]
  /** true when RunF9 recalculated the network (CPM ran) */
  calculated: boolean
  mustFinishBy?: string | null
  /** lowest total float among open activities (work days) */
  minFloat?: number | null
  /** The file's own critical definition; none = total float of 0 or less */
  criticalRule?: CriticalRule | null
}): CriticalPathStatus {
  const work = input.activities.filter(isWork)
  const ids = new Set(work.map(a => a.id))
  const links = input.links.filter(l => ids.has(l.from) && ids.has(l.to) && l.from !== l.to)
  const hasPred = new Set(links.map(l => l.to))
  const hasSucc = new Set(links.map(l => l.from))
  const noPred = work.filter(a => !hasPred.has(a.id))
  const noSucc = work.filter(a => !hasSucc.has(a.id))
  // The project's own start and finish are allowed one open end each (DCMA #1 counts the rest).
  const startAct = noPred.find(a => a.activityType === 'milestone') ?? noPred[0]
  const finishAct = noSucc.find(a => a.activityType === 'milestone') ?? noSucc[noSucc.length - 1]
  const open = work.filter(a => a.status !== 'complete' && !a.actualFinish)
  // Counted over open work, as the Quality and Standards tabs count it: finished work cannot hold float.
  const openEnds = links.length
    ? open.filter(a => (!hasPred.has(a.id) && a !== startAct) || (!hasSucc.has(a.id) && a !== finishAct)).length
    : open.length
  const count = open.filter(a => a.isCritical).length
  const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

  if (!work.length) return { determined: true, count: 0, label: 'no activities', detail: null, openEnds: 0 }
  if (!open.length) return { determined: true, count: 0, label: 'all work is complete', detail: null, openEnds }
  if (!links.length) {
    return {
      determined: false, count: 0, label: 'No logic links found', openEnds,
      detail: `The file has no relationships between its ${plural(work.length, 'activity', 'activities')}, so float and the critical path cannot be calculated.`,
    }
  }
  if (!input.calculated) {
    return {
      determined: false, count: 0, label: "Critical path can't be determined", openEnds,
      detail: 'RunF9 could not recalculate this schedule (see the calculation notes), so the float in the file is not confirmed and no critical path is claimed.',
    }
  }
  const endsNote = openEnds > 0 && openEnds >= Math.max(2, Math.round(work.length * 0.05))
    ? ` ${plural(openEnds, 'open activity is', 'open activities are')} missing a predecessor or successor (open ends), so float elsewhere may be overstated.`
    : ''
  if (count === 0) {
    const rule = input.criticalRule, longest = rule?.kind === 'longest_path'
    const none = rule ? `${longest ? 'is' : 'has'} ${criticalRuleText(rule)}` : 'is at zero float'
    const room = input.mustFinishBy && input.minFloat != null && input.minFloat > 0
      ? `The required finish ${fmtDate(input.mustFinishBy)} leaves every open activity at least ${plural(input.minFloat, 'work day', 'work days')} of float` : null
    // The longest path is traced whatever the float, so float does not explain it.
    const why = room && !longest ? `${room}, so none ${none}.` : rule ? `No open activity ${none}.` : 'No open activity has zero or negative total float.'
    return { determined: true, count, label: !rule ? 'none at zero float' : longest ? 'none on the longest path' : `none with ${criticalRuleText(rule)}`, detail: `${why}${endsNote}`, openEnds }
  }
  return { determined: true, count, label: `of ${open.length.toLocaleString('en-US')} open`, detail: endsNote.trim() || null, openEnds }
}
