import { api, json } from '@/lib/server/api'
import { audit } from '@/lib/server/audit'
import { removeSample } from '@/lib/server/sample'
import { DC_SAMPLE_NAME } from '@/lib/planning/sample-key'

/** DELETE: removes the sample data center (all its uploads, documents and register) from the organization. Audited. */
export const DELETE = api({ permission: 'schedule.write' }, async (_req, { auth }) => {
  const { removed } = await removeSample(auth.orgId)
  if (removed) await audit({ action: 'sample.removed', targetType: 'organization', targetId: auth.orgId, detail: { name: DC_SAMPLE_NAME, uploads: removed } })
  return json({ success: true, removed })
})
