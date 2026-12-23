import { NextResponse } from 'next/server'
import { api } from '@/lib/server/api'
import { entitlementsFor, requireFeature } from '@/lib/server/entitlements'
import { audit } from '@/lib/server/audit'
import { basisFrom, loadScheduleData } from '@/lib/planning/service'
import { generateReport } from '@/lib/openai'
import { REPORT_TITLES, type ReportType } from '@/lib/export/reports'
import { exportMarking, markText } from '@/lib/export/markings'
import { scheduleClassification } from '@/lib/server/classification'
import { finishReport, loadReportData, sealReport } from '@/lib/server/report-service'
import { reportGrounding } from '@/lib/rag/answer'
import { projectClassification, projectScope } from '@/lib/rag/scope'
import { jsonObject } from '../json-body'

const REPORT_TYPES = Object.keys(REPORT_TITLES) as ReportType[]

export const POST = api({ permission: 'ai.use' }, async (req, { auth }) => {
  const body = await jsonObject(req)
  const { reportType, scheduleId } = body
  // Reports are on the schedule as submitted unless the request asks for the scenario ({ basis: 'scenario' }).
  const basis = basisFrom(body && typeof body === 'object' ? body : null)
  if (!reportType || !scheduleId) return NextResponse.json({ error: 'reportType and scheduleId required' }, { status: 400 })
  // Validate the type before the plan check, so a typo isn't reported as a plan limit.
  if (!REPORT_TYPES.includes(String(reportType) as ReportType)) {
    return NextResponse.json({ error: `Unknown report type. Valid types: ${REPORT_TYPES.join(', ')}.`, code: 'unknown_report_type', validTypes: REPORT_TYPES }, { status: 400 })
  }

  requireFeature(auth.plan, entitlementsFor(auth.plan).reports.includes(String(reportType)), 'This report type')
  const data = await loadScheduleData(scheduleId, auth.orgId, { basis })
  if (!data) return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
  const { schedule } = data
  const context = await loadReportData(auth, data, String(reportType) as ReportType, basis)
  const { evidence } = context

  // "Use project documents": passages go to the model only when allowed (CUI guard, no flagged text);
  // otherwise they are listed in the report without generation. See src/lib/rag/answer.ts.
  const docs = body?.useDocuments === true
    ? await reportGrounding(String(reportType), { scope: (await projectScope(auth.orgId, schedule.id)).scope, includeUnreviewed: body?.includeUnreviewed === true, userId: auth.userId, projectClassification: await projectClassification(schedule.id, auth.orgId) })
    : null
  const raw = await generateReport(reportType, { ...context, grounding: docs?.grounding })
  const grounded = docs ? await docs.finish(raw) : null
  const report = finishReport(grounded ? grounded.report : raw, data, basis)

  // CUI / classified schedules: banner and designation on the report itself.
  const classification = await scheduleClassification(schedule.id, auth.orgId).catch(() => 'classified' as const)
  const marking = exportMarking(classification, { controlledBy: auth.orgName, poc: auth.name })

  await audit({ action: 'schedule.report', targetType: 'schedule', targetId: schedule.id, detail: { schedule: schedule.name, reportType, basis, ...(grounded ? { projectDocuments: { mode: grounded.documents.mode, passages: grounded.documents.sources.length, flaggedExcluded: grounded.documents.flagged.length, citationsRemoved: grounded.documents.removedCitations } } : {}), editsApplied: basis === 'scenario' ? data.editsApplied : 0, sha256: evidence.provenance.sources[0]?.sha256 ?? null, release: evidence.provenance.release, marking: marking?.banner ?? null } })
  const content = markText(report, marking)
  return NextResponse.json({ success: true, reportType, basis, scheduleName: schedule.name, version: schedule.version, generatedAt: evidence.provenance.generatedAt, provenance: evidence.provenance, content,
    // Lets the same text be rendered as PDF or Word (POST /api/schedules/{id}/report); any change to it is refused.
    seal: sealReport({ orgId: auth.orgId, scheduleId: schedule.id, reportType: String(reportType), content }), documents: grounded?.documents ?? null, marking: marking ? { banner: marking.banner, designation: marking.designation } : null })
})
