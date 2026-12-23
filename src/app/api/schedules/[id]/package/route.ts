import { NextResponse } from 'next/server'
import { createHash } from 'crypto'
import { api, ApiError } from '@/lib/server/api'
import { audit } from '@/lib/server/audit'
import { entitlementsFor, requireFeature } from '@/lib/server/entitlements'
import { hit, LIMITS } from '@/lib/server/rate-limit'
import { loadScheduleData } from '@/lib/planning/service'
import { streamed } from '@/lib/server/stream-response'
import { buildUpdatePackage } from '@/lib/server/update-package'
import { attachment } from '@/lib/content-disposition'

/**
 * GET: the monthly update package of an uploaded schedule as one ZIP (cover, narrative in PDF and Word,
 * PDF Gantt, comparison with the previous update, 3-week look-ahead, schedule file), as submitted.
 */
export const GET = api<{ id: string }>({ permission: 'read', apiKey: true }, async (_req, { params, auth }) => {
  const data = await loadScheduleData(params.id, auth.orgId, { basis: 'submitted' })
  if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  requireFeature(auth.plan, entitlementsFor(auth.plan).exports.includes('package'), 'The monthly update package')
  const rl = await hit(`export:user:${auth.userId}`, LIMITS.exportsPerUser.limit, LIMITS.exportsPerUser.windowSec)
  if (!rl.ok) throw new ApiError(429, 'Too many exports in the last hour. Try again later.', 'rate_limited', { retryAfterSec: rl.retryAfterSec })
  const p = await buildUpdatePackage(auth, data)
  await audit({ action: 'schedule.export', targetType: 'schedule', targetId: data.schedule.id, detail: { name: data.schedule.name, version: data.schedule.version, format: 'package', file: p.fileName, basis: 'submitted', contents: p.files.map(f => ({ file: f.name, sha256: f.sha256 })), marking: p.marking, sha256: createHash('sha256').update(p.zip).digest('hex') } })
  return streamed(p.zip, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': attachment(p.fileName) } })
})
