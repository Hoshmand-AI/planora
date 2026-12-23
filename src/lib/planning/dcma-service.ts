// One DCMA assessment of an uploaded schedule for every surface. The Quality page, the written reports
// and the standards runs all count resource assignments from the original file (check #10), so the
// score and every check agree wherever they are printed. Reads are org-scoped by the caller's load.

import type { Activity, Relationship, Schedule } from '@/lib/db'
import { runDcma, type DcmaRules } from '@/lib/analysis/dcma'
import type { AnalyzableSchedule, DcmaReport } from '@/lib/planning/types'
import { analyzableFromDb } from './service'
import { scheduleResourceCounts } from './resource-service'

export interface ScheduleDcma { analyzable: AnalyzableSchedule; dcma: DcmaReport; resourceCounts: Record<string, number> | null }

export async function assessScheduleDcma(
  data: { schedule: Schedule; activities: Activity[]; relationships: Relationship[] },
  orgId: string, rules?: Partial<DcmaRules>,
): Promise<ScheduleDcma> {
  // Resource assignments are not stored per activity; they are read from the original file (P6
  // TASKRSRC / ResourceAssignment rows, MS Project Assignments, spreadsheet resource columns).
  const resourceCounts = await scheduleResourceCounts(data.schedule, orgId, data.activities).catch(() => null)
  const analyzable = analyzableFromDb(data.schedule, data.activities, data.relationships, resourceCounts)
  return { analyzable, dcma: runDcma(analyzable, rules), resourceCounts }
}
