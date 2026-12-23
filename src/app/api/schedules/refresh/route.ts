import { api, json } from '@/lib/server/api'
import { getSchedules } from '@/lib/db'
import { refreshOutdated } from '@/lib/server/reread'

/** Time for one request; the browser asks again while uploads remain. */
const BUDGET_MS = 8_000
const MAX_SKIP = 500

/**
 * Brings uploads that an earlier version of RunF9 stored up to date (src/lib/server/reread.ts), a project at a time.
 *   POST { skip?: string[] }  → { refreshed: string[], failed: string[], remaining: number }
 * Ask again while `remaining` is above 0, with the ids that failed in `skip`. It is RunF9's own upkeep, not a change
 * anyone makes, so every member may start it, for the uploads they can see; nothing a person entered is changed.
 */
export const POST = api({ permission: 'read' }, async (req, { auth }) => {
  const body = await req.json().catch(() => null) as { skip?: unknown } | null
  const skip = new Set((Array.isArray(body?.skip) ? body.skip : []).filter((x): x is string => typeof x === 'string').slice(0, MAX_SKIP))
  return json(await refreshOutdated(auth.orgId, await getSchedules(auth.orgId), { budgetMs: BUDGET_MS, skip }))
})
