// The contract milestone and the required date a scheduler set in RunF9 belong to the project, not to one file: the next
// update of the same project starts with them. Each upload keeps its own copy, so an extension of time entered on a later
// update never rewrites what an earlier one was measured against.

import { getActivities, setScheduleFinishMilestone, setScheduleRequiredFinish, type Schedule } from '@/lib/db'
import { audit } from '@/lib/server/audit'
import { loadScheduleData } from '@/lib/planning/service'

/** Copies them from the previous update to a new upload and measures it again. Returns the schedule as stored now, or null when there was nothing to carry. */
export async function carryContractTarget(orgId: string, from: Schedule | undefined, to: Pick<Schedule, 'id' | 'name' | 'version'>): Promise<Schedule | null> {
  if (!from || (!from.finishMilestoneId && !from.requiredFinish)) return null
  // A milestone that is not in the new file is not carried: RunF9 picks one again.
  const code = from.finishMilestoneId?.toLowerCase()
  const kept = code ? (await getActivities(to.id)).find(a => a.activityId.toLowerCase() === code)?.activityId ?? null : null
  if (kept) await setScheduleFinishMilestone(to.id, orgId, kept)
  if (from.requiredFinish) await setScheduleRequiredFinish(to.id, orgId, from.requiredFinish)
  if (!kept && !from.requiredFinish) return null
  await audit({ action: 'schedule.contract_target_carried', targetType: 'schedule', targetId: to.id, detail: { name: to.name, version: to.version, from: from.version, finishMilestone: kept, requiredFinish: from.requiredFinish ?? null } })
  return (await loadScheduleData(to.id, orgId))?.schedule ?? null
}
