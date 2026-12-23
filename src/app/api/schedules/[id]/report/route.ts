import { NextResponse } from 'next/server'
import { createHash } from 'crypto'
import { api, ApiError } from '@/lib/server/api'
import { audit } from '@/lib/server/audit'
import { entitlementsFor, requireFeature } from '@/lib/server/entitlements'
import { hit, LIMITS } from '@/lib/server/rate-limit'
import { getScheduleById } from '@/lib/db'
import { streamed } from '@/lib/server/stream-response'
import { projectClassification } from '@/lib/server/classification'
import { reportSealValid } from '@/lib/server/report-service'
import { exportMarking } from '@/lib/export/markings'
import { REPORT_TITLES } from '@/lib/export/reports'
import { isDocumentFormat, preparedLine, renderDocument } from '@/lib/export/doc'
import { fmtDate } from '@/lib/format'
import { jsonObject } from '../../../json-body'
import { attachment } from '@/lib/content-disposition'
import { projectIdOf } from '@/lib/project-id'

const TITLES: Record<string, string> = { ...REPORT_TITLES, time_impact: 'Time Impact Analysis' }

/**
 * A written report as a file: { reportType, content, seal, format: "pdf" | "docx" | "md" }.
 * `content` and `seal` are what POST /api/reports (or the time impact narrative) returned: only the exact text RunF9 wrote for this
 * schedule and organization is rendered, never text typed or changed elsewhere. Markings follow the
 * schedule's classification now, not when the report was written.
 */
export const POST = api<{ id: string }>({ permission: 'read' }, async (req, { params, auth }) => {
  const schedule = await getScheduleById(params.id, auth.orgId)
  if (!schedule) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const body = await jsonObject(req)
  const { reportType, content, seal, format } = body
  if (typeof reportType !== 'string' || !Object.hasOwn(TITLES, reportType) || typeof content !== 'string' || !content.trim()) return NextResponse.json({ error: 'reportType and content are required.' }, { status: 400 })
  if (!isDocumentFormat(format)) return NextResponse.json({ error: 'Unknown format. Use pdf, docx or md.' }, { status: 400 })
  if (reportType !== 'time_impact') requireFeature(auth.plan, entitlementsFor(auth.plan).reports.includes(reportType), 'This report type')
  if (!reportSealValid({ orgId: auth.orgId, scheduleId: schedule.id, reportType, content }, seal)) return NextResponse.json({ error: 'This text is not a report RunF9 wrote for this schedule. Generate the report again.', code: 'report_seal' }, { status: 409 })
  const rl = await hit(`export:user:${auth.userId}`, LIMITS.exportsPerUser.limit, LIMITS.exportsPerUser.windowSec)
  if (!rl.ok) throw new ApiError(429, 'Too many exports in the last hour. Try again later.', 'rate_limited', { retryAfterSec: rl.retryAfterSec })
  const classification = await projectClassification(schedule.id, auth.orgId)
  const marking = exportMarking(classification, { controlledBy: auth.orgName, poc: auth.name })
  const doc = await renderDocument(format, content, { title: `${TITLES[reportType]} — ${schedule.name}`, marking, prepared: preparedLine(fmtDate(new Date().toISOString()), auth.name, auth.orgName) })
  const slug = `${projectIdOf(schedule)}-${schedule.version}-${reportType}`.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 100) || 'report'
  const file = `${slug}.${doc.ext}`
  await audit({ action: 'schedule.report_download', targetType: 'schedule', targetId: schedule.id, detail: { schedule: schedule.name, version: schedule.version, reportType, format, file, marking: marking?.banner ?? null, sha256: createHash('sha256').update(doc.body).digest('hex') } })
  return streamed(doc.body, { headers: { 'Content-Type': doc.type, 'Content-Disposition': attachment(file) } })
})
