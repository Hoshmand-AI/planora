// Removing the sample data center in one step: its uploads and everything filed under the project (register,
// roles, inboxes, mailbox, subscriptions, master-schedule rows). Only the sample's own update series is touched,
// recognised by its project ID (src/lib/planning/sample-key.ts), in the caller's organization and workspaces.

import { deleteSchedule, getSchedules, withTransaction } from '@/lib/db'
import { isSampleKey } from '@/lib/planning/sample-key'
import { registerKey } from './register'

export async function removeSample(orgId: string): Promise<{ removed: number }> {
  const uploads = (await getSchedules(orgId)).filter(s => s.sourceType !== 'generated' && isSampleKey(s.projectKey))
  let removed = 0
  for (const s of uploads) if (await deleteSchedule(s.id, orgId)) removed++
  for (const key of new Set(uploads.map(registerKey))) {
    await withTransaction(async q => {
      await q('DELETE FROM project_items WHERE org_id=$1 AND project_key=$2', [orgId, key])
      await q('DELETE FROM project_schedule_roles WHERE org_id=$1 AND project_key=$2', [orgId, key])
      await q('DELETE FROM project_inboxes WHERE org_id=$1 AND project_key=$2', [orgId, key])
      await q('DELETE FROM project_mailboxes WHERE org_id=$1 AND project_key=$2', [orgId, key])
      await q('DELETE FROM program_projects WHERE org_id=$1 AND project_key=$2', [orgId, key])
      await q('DELETE FROM brief_subscriptions WHERE org_id=$1 AND project_key=$2', [orgId, key])
    })
  }
  return { removed }
}
