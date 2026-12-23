import { api, body, json, ApiError } from '@/lib/server/api'
import { audit } from '@/lib/server/audit'
import { appOrigin } from '@/lib/server/email'
import { parseFeedback, sendFeedback } from '@/lib/server/feedback'
import { hit, LIMITS } from '@/lib/server/rate-limit'

/**
 * POST { kind: problem | idea | question, message, include, page?, scheduleId? } → { success, emailed, restricted }
 * Every role may write. The schedule is always looked up for its security marking; it is stored and named only
 * when `include` is true and it is not marked CUI or classified. The audit log never holds the text.
 */
export const POST = api({ permission: 'read' }, async (req, { auth }) => {
  const input = parseFeedback(await body(req))
  const rl = await hit(`feedback:user:${auth.userId}`, LIMITS.feedbackPerUser.limit, LIMITS.feedbackPerUser.windowSec)
  if (!rl.ok) throw new ApiError(429, 'You have sent several messages in the last hour. Try again a little later.', 'rate_limited', { retryAfterSec: rl.retryAfterSec })
  const { id, emailed, restricted } = await sendFeedback(auth, input, appOrigin(req))
  await audit({ action: 'feedback.sent', targetType: 'feedback', targetId: id, detail: { kind: input.kind, emailed, restricted, pageIncluded: input.include } })
  return json({ success: true, emailed, restricted }, 201)
})
