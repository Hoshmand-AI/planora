import { api, body, json, ApiError } from '@/lib/server/api'
import { appendAudit, SYSTEM_ORG } from '@/lib/server/audit'
import { requirePlatformAdmin } from '@/lib/server/beta'
import { listFeedback, setFeedbackStatus } from '@/lib/server/feedback'

/**
 * Feedback from every organization, for platform operators only (404 for everyone else, like /api/platform/beta).
 *   GET  → { feedback }
 *   POST { id, status: open | closed }
 */
export const GET = api({ permission: 'read' }, async (_req, { auth }) => {
  requirePlatformAdmin(auth)
  return json({ feedback: await listFeedback() })
})

export const POST = api({ permission: 'read' }, async (req, { auth }) => {
  requirePlatformAdmin(auth)
  const b = await body<{ id?: unknown; status?: unknown }>(req)
  if (typeof b.id !== 'string' || (b.status !== 'open' && b.status !== 'closed')) throw new ApiError(400, 'id and status (open or closed) are required.')
  const r = await setFeedbackStatus(b.id, b.status, auth.userId)
  if (!r) throw new ApiError(404, 'Not found.', 'not_found')
  await appendAudit([{ orgId: SYSTEM_ORG, action: 'feedback.status_changed', targetType: 'feedback', targetId: b.id, detail: { status: b.status, organization: r.orgId } }])
  return json({ success: true })
})
