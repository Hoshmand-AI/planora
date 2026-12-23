// The path that drives the finish, for text that names it (Basis of Schedule, plan findings, recovery).
// cpm.criticalPath is walked back only through activities with no float, so it stops at the first
// activity whose own calendar gives it a day or two; the driving trace goes on to the start of the
// network, and through a mandatory constraint that holds the path (as the Critical Path report does).

import type { CpmResult } from './types'

export function finishPath(cpm: CpmResult | null | undefined): string[] {
  if (!cpm) return []
  if (cpm.drivingTrace?.path.length) return cpm.drivingTrace.path
  return cpm.longestPath?.length ? cpm.longestPath : cpm.criticalPath
}
