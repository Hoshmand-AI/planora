// Written reports on an uploaded schedule: everything a report needs, loaded once and org-scoped, and
// the finished Markdown. Shared by POST /api/reports (which may use a model for the narrative) and the
// monthly update package (rules only). A report leaves here with a seal: an HMAC over the text, its
// schedule and organization, so the same text can come back to be rendered as PDF or Word and nothing
// a browser typed or changed can be passed off as a RunF9 report.

import { createHmac } from 'crypto'
import type { AuthContext } from '@/lib/auth'
import { safeEqual } from './crypto'
import { mostRestrictive, scheduleClassification } from './classification'
import { getReviewState, getScheduleSeries } from '@/lib/db'
import { basisLabel, loadScheduleData, loadSeriesUpdates, type ScheduleBasis } from '@/lib/planning/service'
import { comparePair, type LoadedUpdate } from '@/lib/planning/compare-service'
import { assessScheduleDcma } from '@/lib/planning/dcma-service'
import { CostCache, evmInputFor, evmSeriesFrom } from '@/lib/planning/evm-service'
import { orderSeries, pickDefaultBase, type ScheduleComparison } from '@/lib/analysis/compare'
import { analyzeWindows, type WindowsAnalysis } from '@/lib/analysis/windows'
import { computeEvm, type EvmAnalysis, type EvmTrendPoint } from '@/lib/analysis/evm'
import { editsSection, type ReportType } from '@/lib/export/reports'
import { loadProvenance, type Provenance } from '@/lib/export/provenance'
import { generateReport } from '@/lib/openai'
import { fmtDates } from '@/lib/format'

type Auth = Pick<AuthContext, 'orgId' | 'settings'>

/** The earlier update a report compares with: the Compare page's default, else the previous upload. */
export async function previousUpdate(orgId: string, schedule: LoadedUpdate['schedule'], basis: ScheduleBasis): Promise<LoadedUpdate | null> {
  if (!schedule.projectKey) return null
  const series = orderSeries(await getScheduleSeries(orgId, schedule.projectKey, schedule.workspaceId ?? null))
  const self = series.find(s => s.id === schedule.id)
  if (!self) return null
  const idx = series.indexOf(self)
  const prev = pickDefaultBase(series, self) ?? (idx > 0 ? series[idx - 1] : undefined)
  return prev ? (await loadScheduleData(prev.id, orgId, { basis })) ?? null : null
}

/**
 * The classification a written report is marked with: the most restrictive of the project's uploads,
 * since the comparison and the windows analysis print activities of earlier updates. A failed look-up
 * counts as classified.
 */
export async function reportClassification(orgId: string, schedule: Pick<LoadedUpdate['schedule'], 'id' | 'projectKey' | 'workspaceId'>) {
  try {
    const series = schedule.projectKey ? await getScheduleSeries(orgId, schedule.projectKey, schedule.workspaceId ?? null) : []
    return mostRestrictive(...await Promise.all([...new Set([schedule.id, ...series.map(s => s.id)])].map(id => scheduleClassification(id, orgId))))
  } catch { return 'classified' as const }
}

/** What several reports of one schedule have in common, worked out once (the monthly package writes three). */
export interface ReportShared { prev?: LoadedUpdate | null; comparison?: ScheduleComparison | null; dcma?: Awaited<ReturnType<typeof assessScheduleDcma>>['dcma']; provenance?: Provenance }

export async function loadReportData(auth: Auth, data: LoadedUpdate, reportType: ReportType, basis: ScheduleBasis, shared: ReportShared = {}) {
  const { schedule, activities, relationships, brief, hasLogic, analysis } = data
  // The previous upload of the same project, for the "since the last update" sections.
  const prev = shared.prev !== undefined ? shared.prev : await previousUpdate(auth.orgId, schedule, basis)
  const compared = shared.comparison !== undefined ? shared.comparison : prev ? comparePair(prev, data) : null
  // Its own copy of the summary: the variance report adds a line to it below.
  const comparison: ScheduleComparison | null = compared && { ...compared, summary: [...compared.summary] }

  // Variance report in an update series: windows analysis up to this update, and the float / BEI trend.
  let windows: WindowsAnalysis | null = null
  // Earned value (variance and executive reports): one section when the file carries real cost data.
  let evm: EvmAnalysis | null = null
  let evmTrend: EvmTrendPoint[] | null = null
  if (reportType === 'variance' && schedule.projectKey) {
    const { updates } = await loadSeriesUpdates(auth.orgId, schedule, { basis })
    const upTo = updates.slice(0, updates.findIndex(u => u.schedule.id === schedule.id) + 1)
    if (upTo.length >= 2) windows = analyzeWindows(upTo.map(u => ({ schedule: u.schedule, activities: u.activities, relationships: u.relationships, analysis: u.analysis })))
    if (upTo.length) {
      const s = await evmSeriesFrom(auth.orgId, upTo, schedule.id).catch(() => null)
      if (s?.latest?.scheduleId === schedule.id) { evm = s.latest; evmTrend = s.points.length > 1 ? s.points : null }
    }
    // The comparison and the last window are the same pair of updates; when the series leaves them on
    // different ones, the report says which each uses.
    const last = windows?.windows[windows.windows.length - 1]
    if (comparison && last && last.before.id !== comparison.before.id) {
      comparison.summary.unshift(`This comparison is with ${comparison.before.version}; the last window of the windows analysis runs from ${last.before.version} to ${last.after.version}.`)
    }
  }
  if (!evm && (reportType === 'variance' || reportType === 'executive_summary')) {
    evm = await evmInputFor(data, new CostCache(auth.orgId)).then(computeEvm).catch(() => null)
  }
  const dcma = shared.dcma ?? (await assessScheduleDcma(data, auth.orgId, auth.settings.quality)).dcma
  const evidence = {
    provenance: shared.provenance ?? await loadProvenance(auth.orgId, [{ schedule, analysis, editsApplied: basis === 'scenario' ? data.editsApplied : 0 }], auth.settings.quality),
    windows,
    review: reportType === 'qa_qc' ? await getReviewState(schedule.id, auth.orgId) : null,
    linkFloat: data.cpm?.linkFloat ?? null,
    evm, evmTrend,
  }
  return { schedule, activities, relationships, brief, hasLogic, rules: auth.settings.quality, analysis, comparison, dcma, evidence }
}

/** The basis line, and the edits made in RunF9 (always listed, whether or not a model wrote the report). */
export function finishReport(generated: string, data: LoadedUpdate, basis: ScheduleBasis): string {
  const edits = editsSection(data.edits, data.revertedEdits, basis === 'scenario')
  const withEdits = edits ? `${generated.trimEnd()}\n\n${edits}\n` : generated
  const basisLine = `**Basis:** ${basisLabel(basis, data.editsApplied)}${basis === 'scenario' && data.editsApplied ? ' (a what-if scenario, not the schedule as submitted)' : data.editsApplied ? ` (${data.editsApplied} RunF9 edit${data.editsApplied === 1 ? ' is' : 's are'} not included)` : ''}`
  const lines = withEdits.split('\n')
  return fmtDates(lines[0]?.startsWith('#') ? [lines[0], '', basisLine, ...lines.slice(1)].join('\n') : `${basisLine}\n\n${withEdits}`)
}

/** A report written by RunF9's rules only (no model call), as Markdown. */
export async function ruleBasedReport(auth: Auth, data: LoadedUpdate, reportType: ReportType, basis: ScheduleBasis, shared?: ReportShared): Promise<string> {
  return finishReport(await generateReport(reportType, await loadReportData(auth, data, reportType, basis, shared), { model: false }), data, basis)
}

/* ─── Seal ───────────────────────────────────────────── */

function sealKey(): string {
  const material = process.env.RUNF9_ENCRYPTION_KEY || process.env.JWT_SECRET
  if (!material) {
    if (process.env.NODE_ENV === 'production') throw new Error('RUNF9_ENCRYPTION_KEY or JWT_SECRET must be set in production')
    return 'runf9-dev-report-seal'
  }
  return `runf9-report-seal:${material}`
}

export interface SealedReport { orgId: string; scheduleId: string; reportType: string; content: string }

export function sealReport(r: SealedReport): string {
  return createHmac('sha256', sealKey()).update(JSON.stringify([r.orgId, r.scheduleId, r.reportType, r.content])).digest('base64url')
}
export const reportSealValid = (r: SealedReport, seal: unknown): boolean => typeof seal === 'string' && safeEqual(sealReport(r), seal)
