import { api, body, json, ApiError } from '@/lib/server/api'
import { deploymentKind } from '@/lib/llm/provider'
import { UPDATES } from '@/lib/product-card'
import { hasUnread, updateKey } from '@/lib/help-state'
import { emailConfigured, supportAddress } from '@/lib/server/email'
import { feedbackEmailAllowed } from '@/lib/server/feedback'
import { platformAdmins } from '@/lib/server/signup-policy'
import { loadHelpState, saveHelpState } from '@/lib/server/help'

/**
 * "Help and feedback" for the signed-in person.
 *   GET   → { updates, unread, checksSeen, stepsDismissed, feedback: { emailed, address, deployment, readable } }
 *           readable: a platform operator is configured, so somebody can open the feedback list
 *   POST  { action: 'updates_read' | 'checks_seen' | 'compare_seen' | 'dismiss_steps' }  → remembered for this person (not audited: it changes nothing else)
 */
export const GET = api({ permission: 'read' }, async (_req, { auth }) => {
  const { state, joinedAt } = await loadHelpState(auth.userId)
  const allowed = feedbackEmailAllowed()
  return json({
    updates: UPDATES.slice(0, 12), unread: hasUnread(UPDATES, state, joinedAt), checksSeen: !!state.checksSeen, stepsDismissed: !!state.stepsDismissed,
    feedback: { emailed: allowed && emailConfigured(), address: allowed ? supportAddress() : null, deployment: deploymentKind(), readable: platformAdmins().size > 0 },
  })
})

export const POST = api({ permission: 'read' }, async (req, { auth }) => {
  const { action } = await body<{ action?: string }>(req)
  if (action === 'updates_read') await saveHelpState(auth.userId, UPDATES[0] ? { updateSeen: updateKey(UPDATES[0]) } : {})
  else if (action === 'checks_seen') await saveHelpState(auth.userId, { checksSeen: true })
  else if (action === 'compare_seen') await saveHelpState(auth.userId, { compareSeen: true })
  else if (action === 'dismiss_steps') await saveHelpState(auth.userId, { stepsDismissed: true })
  else throw new ApiError(400, 'Invalid action')
  return json({ success: true })
})
