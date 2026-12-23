import { api, ApiError, json } from '@/lib/server/api'
import { getScheduleById } from '@/lib/db'
import { rereadNote } from '@/lib/analysis/recalc-warning'
import { rereadSchedule } from '@/lib/server/reread'

/**
 * Reads the kept original file of an upload again, in place (src/lib/server/reread.ts). Offered where RunF9 had to
 * calculate from the rows an earlier version stored, for example because the cloud storage could not be reached.
 *   POST → { from: 'file' | 'stored', note }   Audited as schedule.reread.
 */
export const POST = api<{ id: string }>({ permission: 'schedule.write' }, async (_req, { params, auth }) => {
  const from = await rereadSchedule(auth.orgId, params.id, { force: 'asked' })
  const s = from ? await getScheduleById(params.id, auth.orgId) : undefined
  if (!s) throw new ApiError(404, 'Not found')
  return json({ from, note: s.analysis ? rereadNote(s.analysis, s.sourceType) : null })
})
