import { needsReading } from '@/lib/server/reread'
import { finishPosition } from '@/lib/analysis/finish-position'
import { NextResponse } from 'next/server'
import { streamed, streamedJson } from '@/lib/server/stream-response'
import { api, ApiError } from '@/lib/server/api'
import { audit } from '@/lib/server/audit'
import { entitlementsFor, requireFeature } from '@/lib/server/entitlements'
import { hit, LIMITS } from '@/lib/server/rate-limit'
import { getScheduleById, getScheduleFileMeta, getScheduleSeries } from '@/lib/db'
import { basisFrom, basisWarning, loadScheduleData } from '@/lib/planning/service'
import { orderSeries, pickDefaultBase } from '@/lib/analysis/compare'
import { comparePair } from '@/lib/planning/compare-service'
import { getScheduleRoles } from '@/lib/server/schedule-roles'
import { registerKey } from '@/lib/server/register'
import { exportComparisonCsv } from '@/lib/export/csv'
import { CSV_CUI_REFUSAL, exportMarking } from '@/lib/export/markings'
import { isRestrictedClassification, mostRestrictive, projectClassification } from '@/lib/server/classification'
import { exportComparisonXlsx } from '@/lib/export/analysis-xlsx'
import { loadProvenance } from '@/lib/export/provenance'
import { attachment } from '@/lib/content-disposition'
import { projectIdOf } from '@/lib/project-id'

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * Compare two uploads of a project. GET ?id=<later upload>&base=<earlier upload>.
 * Without `base`, the latest upload in the same project series with an EARLIER data date is used (a
 * re-upload with the same data date is never the default base).
 * Always returns the series (ordered by data date, then upload time) so the UI can offer other pairs.
 * &format=csv downloads the activity-level differences as CSV; &format=xlsx a workbook with one sheet
 * per change category (before/after with both data dates) and a Provenance sheet.
 * A schedule is never compared with itself (same id, or an upload of byte-identical file): 400.
 * Both uploads are compared AS SUBMITTED; &basis=scenario compares their what-if scenarios (each with
 * its own RunF9 edits) and says so in the warnings and the provenance.
 */
export const GET = api({ permission: 'read', apiKey: true }, async (req, { auth }) => {
  const id = req.nextUrl.searchParams.get('id')
  let baseId = req.nextUrl.searchParams.get('base')
  const format = req.nextUrl.searchParams.get('format') || 'json'
  if (format !== 'json' && format !== 'csv' && format !== 'xlsx') return NextResponse.json({ error: 'Unknown format. Use json, csv or xlsx.' }, { status: 400 })
  // Look the schedule up first: another organization's id is "not found" whatever else the request says.
  const after = id ? await getScheduleById(id, auth.orgId) : undefined
  if (!after) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (baseId && id === baseId) return NextResponse.json({ error: 'A schedule cannot be compared with itself. Pick a different update to compare against.', code: 'same_schedule' }, { status: 400 })
  const series = orderSeries(after.projectKey ? await getScheduleSeries(auth.orgId, after.projectKey, after.workspaceId ?? null) : [after])
  // What the project keeps to compare against: "baseline" names the stored baseline, and with no base given the
  // stored comparison schedule is used when it is earlier than this upload (otherwise the previous update).
  const roles = await getScheduleRoles(auth.orgId, registerKey(after))
  const inSeries = (x: string | null) => (x && x !== after.id && series.some(s => s.id === x) ? x : null)
  const storedBaseline = inSeries(roles.baselineScheduleId) ?? inSeries(after.baselineScheduleId ?? null)
  if (baseId === 'baseline') {
    if (!storedBaseline) return NextResponse.json({ error: 'This project has no stored baseline to compare with. Choose one under "Kept for this project".', code: 'no_baseline' }, { status: 404 })
    baseId = storedBaseline
  }
  // The stored comparison schedule is the default only for uploads that come after it in the series (data date,
  // then upload time): an earlier upload, and the comparison schedule itself, keep the previous update.
  const position = (x: string) => series.findIndex(s => s.id === x)
  const storedComparison = inSeries(roles.comparisonScheduleId)
  const comparisonApplies = !!storedComparison && position(storedComparison) < position(after.id)
  const usedStored = !baseId && comparisonApplies
  if (usedStored) baseId = storedComparison
  // What the project has stored, as stored: the upload being viewed can itself be the baseline or the comparison schedule.
  const member = (x: string | null) => (x && series.some(s => s.id === x) ? x : null)
  const kept = { baselineId: member(roles.baselineScheduleId), comparisonId: member(roles.comparisonScheduleId), comparisonApplies }
  let before = baseId ? await getScheduleById(baseId, auth.orgId) : undefined
  if (baseId && !before) return NextResponse.json({ error: 'Base schedule not found' }, { status: 404 })
  if (before && before.id === after.id) return NextResponse.json({ error: 'A schedule cannot be compared with itself. Pick a different update to compare against.', code: 'same_schedule' }, { status: 400 })
  if (before) {
    // Two uploads of the very same file are the same schedule, whatever their labels.
    const [fa, fb] = await Promise.all([getScheduleFileMeta(after.id, auth.orgId).catch(() => undefined), getScheduleFileMeta(before.id, auth.orgId).catch(() => undefined)])
    if (fa && fb && fa.sha256 === fb.sha256) {
      // Named by the caller: refused. Taken from the stored comparison schedule: the previous update is used instead.
      if (!usedStored) return NextResponse.json({ error: 'These two uploads are the same file (identical SHA-256), so there is nothing to compare. Pick a different update.', code: 'same_schedule' }, { status: 400 })
      before = undefined
    }
  }
  if (!before) before = pickDefaultBase(series, after)
  const seriesOut = series.map(s => ({ id: s.id, name: s.name, version: s.version, dataDate: s.dataDate, uploadedAt: s.uploadedAt, ...(needsReading(s) ? { forecastFinish: null, varianceDays: null, status: null } // stored by an earlier version and not brought up to date yet
    : { forecastFinish: s.analysis ? finishPosition(s.analysis).forecast : s.projectFinish, varianceDays: s.analysis?.varianceDays ?? s.varianceDays, status: s.analysis?.status ?? null }) }))
  if (!before) {
    const message = series.length > 1
      ? 'No upload of this project has an earlier data date than this one. Pick an update to compare against.'
      : 'This is the first upload of this project. Upload the next update (same P6 project ID or MS Project title) to compare.'
    if (format !== 'json') return NextResponse.json({ error: message }, { status: 404 })
    return NextResponse.json({ series: seriesOut, comparison: null, message, kept })
  }

  if (format === 'xlsx') {
    requireFeature(auth.plan, entitlementsFor(auth.plan).exports.includes('xlsx-p6'), 'XLSX export')
    const rl = await hit(`export:user:${auth.userId}`, LIMITS.exportsPerUser.limit, LIMITS.exportsPerUser.windowSec)
    if (!rl.ok) throw new ApiError(429, 'Too many exports in the last hour. Try again later.', 'rate_limited', { retryAfterSec: rl.retryAfterSec })
  }
  const basis = basisFrom(req.nextUrl.searchParams)
  const [a, b] = await Promise.all([loadScheduleData(after.id, auth.orgId, { basis }), loadScheduleData(before.id, auth.orgId, { basis })])
  if (!a || !b) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  // Causes come from the windows attribution of this pair, as in the written reports.
  const comparison = comparePair(b, a)
  // Say which network each side is: as submitted, or the scenario with its RunF9 edits.
  const basisNotes = [basisWarning(basis, b.editsApplied, b.schedule.version), basisWarning(basis, a.editsApplied, a.schedule.version)].filter((x): x is string => !!x)
  if (basisNotes.length) { comparison.warnings.unshift(...basisNotes); comparison.summary.unshift(...basisNotes) }
  // CUI markings apply when either side's project is CUI or classified (most restrictive wins).
  const classification = mostRestrictive(...await Promise.all([after.id, before.id].map(id => projectClassification(id, auth.orgId))))
  // A CSV cannot carry CUI markings: refused before the audit entry, which records what was sent.
  if (format === 'csv' && isRestrictedClassification(classification)) return NextResponse.json({ error: CSV_CUI_REFUSAL, code: 'cui_csv_excluded' }, { status: 409 })
  await audit({ action: 'schedule.compare', targetType: 'schedule', targetId: after.id, detail: { name: after.name, after: after.version, before: before.version, baseId: before.id, format, basis } })
  const slug = `${projectIdOf(after)}-${before.version}-vs-${after.version}`.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'comparison'
  if (format === 'xlsx') {
    const marking = exportMarking(classification, { controlledBy: auth.orgName, poc: auth.name })
    const prov = await loadProvenance(auth.orgId, [{ role: 'Earlier update', schedule: b.schedule, analysis: b.analysis, editsApplied: basis === 'scenario' ? b.editsApplied : 0 }, { role: 'Later update', schedule: a.schedule, analysis: a.analysis, editsApplied: basis === 'scenario' ? a.editsApplied : 0 }], auth.settings.quality)
    const buf = await exportComparisonXlsx(comparison, prov, marking)
    return streamed(buf, { headers: { 'Content-Type': XLSX, 'Content-Disposition': attachment(`${slug}.xlsx`) } })
  }
  if (format === 'csv') {
    return streamed(exportComparisonCsv(comparison), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': attachment(`${slug}.csv`) } })
  }
  return streamedJson({ series: seriesOut, comparison, basis, kept, csv: !isRestrictedClassification(classification) })
})
