import { api, json } from '@/lib/server/api'
import { loadFirstSteps } from '@/lib/server/help'

/** GET ?schedule=<id> → { steps } for the first-steps card, or { steps: null } when it does not belong on this project. */
export const GET = api({ permission: 'read' }, async (req, { auth }) => {
  const id = req.nextUrl.searchParams.get('schedule')
  return json({ steps: id ? await loadFirstSteps(auth, id) : null })
})
