import { api, json, ApiError } from '@/lib/server/api'
import { entitlementsFor, requireFeature } from '@/lib/server/entitlements'
import { runSraAsync, type SraResult } from '@/lib/planning/sra'
import { loadFirmHistory } from '@/lib/planning/service'
import { fingerprint, inFlight } from '@/lib/server/in-flight'
import type { ProjectType } from '@/lib/planning/types'
import { loadPlanContext } from '../context'

// Results depend on the plan version and the firm history the caller may see, so recent ones are cached per instance.
const cache = new Map<string, SraResult>()
const shared = inFlight<SraResult>()

/** Monte Carlo schedule risk analysis of the plan's current schedule. */
export const GET = api<{ id: string }>({ permission: 'read', apiKey: true }, async (req, { params, auth }) => {
  requireFeature(auth.plan, entitlementsFor(auth.plan).sra, 'Monte Carlo schedule risk analysis')
  const { plan } = await loadPlanContext(req, params.id, auth)
  if (!plan.generated?.cpm) throw new ApiError(400, 'Generate the schedule first.')
  const history = await loadFirmHistory(auth.orgId, plan.answers['project.type']?.value as ProjectType | undefined)
  const key = `${plan.id}:${plan.version}:${plan.generated.generatedAt}:${fingerprint(history)}`
  return json(cache.get(key) ?? await shared(key, async () => {
    const result = await runSraAsync(plan.generated!, plan.answers, history)
    cache.set(key, result)
    if (cache.size > 50) cache.delete(cache.keys().next().value!)
    return result
  }))
})
