import { NextResponse } from 'next/server'
import { createHash } from 'crypto'
import { api, ApiError } from '@/lib/server/api'
import { audit } from '@/lib/server/audit'
import { entitlementsFor, requireFeature } from '@/lib/server/entitlements'
import { hit, LIMITS } from '@/lib/server/rate-limit'
import { getScheduleFile } from '@/lib/db'
import { KeptFileUnavailable } from '@/lib/storage/kept'
import { streamed } from '@/lib/server/stream-response'
import { basisFrom, loadScheduleData } from '@/lib/planning/service'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { wbsText } from '@/lib/export/wbs'
import { exportXer, exportXerFromOriginal, xerEditsFrom, xerUpdatesFrom } from '@/lib/export/xer'
import { decodeXer, encodeXer } from '@/lib/parsers/xer-codec'
import { buildIpmdarSpd, zipIpmdarSpd } from '@/lib/export/ipmdar-spd'
import { exportMspXml } from '@/lib/export/msp-xml'
import { exportScheduleCsv } from '@/lib/export/csv'
import { exportImportXlsx, exportP6LayoutXlsx } from '@/lib/export/xlsx'
import { CSV_CUI_REFUSAL, exportMarking, markXer as markXerRaw, XerMarkingError } from '@/lib/export/markings'
import { projectClassification, scheduleClassification } from '@/lib/server/classification'
import { exportLookaheadXlsx, lookaheadRows } from '@/lib/export/analysis-xlsx'
import { exportRecalcXlsx } from '@/lib/export/recalc-xlsx'
import { exportUploadGantt } from '@/lib/export/upload-gantt'
import { GANTT_FILTERS, type GanttFilter } from '@/lib/export/pdf'
import { assessScheduleDcma } from '@/lib/planning/dcma-service'
import { loadProvenance } from '@/lib/export/provenance'
import { loadScheduleResources } from '@/lib/planning/resource-service'
import { exportExceptions, type ExportExceptionFormat } from '@/lib/export/exceptions'
import { exceptionHeader, summarizeExceptions } from '@/lib/parsers/exceptions'
import { attachment } from '@/lib/content-disposition'
import { projectIdOf } from '@/lib/project-id'

/** A marked XER that cannot carry its marking is refused with the reason, never sent unmarked. */
const markXer: typeof markXerRaw = (text, marking) => {
  try { return markXerRaw(text, marking) } catch (err) {
    if (err instanceof XerMarkingError) throw new ApiError(409, err.message, 'xer_marking')
    throw err
  }
}


const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * Download an uploaded schedule, recalculated by RunF9, with its own activity IDs, WBS, progress
 * and required finish:
 *   ?format=xer | xml | csv | xlsx-p6 | xlsx-import
 *   ?format=ipmdar   IPMDAR Schedule Performance Dataset v1.0 (ZIP of JSON tables); ?report=1 lists its warnings
 *   ?format=lookahead-xlsx  3-week look-ahead: activities in progress or starting within 21 days of
 *                           the data date, with remaining duration, float and predecessors
 *   ?format=pdf      PDF Gantt (summary page, WBS bands, data date line, baseline bars); &filter=critical | lookahead
 *   ?format=recalc-xlsx  every activity whose dates or float in the file differ from RunF9's calculation
 * XLSX downloads carry provenance (source file, SHA-256, release, progress mode, settings, data date).
 *   ?format=original   the file exactly as uploaded (its SHA-256 is in the X-Content-SHA256 header)
 * An uploaded P6 file exports as its original XER with RunF9's recalculated dates and float written
 * in, so everything RunF9 does not model (activity codes, UDFs, resources, notebooks...) is kept;
 * &rebuild=1 builds a fresh XER from RunF9's model instead.
 * Basis: every export is the schedule AS SUBMITTED unless the request asks for the what-if scenario
 * (&basis=scenario or &scenario=1). Only the scenario carries the edits made in RunF9: written into
 * the original XER (durations, constraints, TASKPRED rows), and in the other formats through the edited
 * network, with their reasons as notes; its file name says "with-N-edits" and its provenance says
 * "derived from <sha> with N edits" rather than printing the original file's SHA-256 as the content's.
 * Export exceptions: every download says what the format could not carry (header
 * X-RunF9-Export-Exceptions, also sent as X-Planora-…; XLSX also in the Provenance sheet); &exceptions=json returns that report
 * as JSON instead of the file.
 */
export const GET = api<{ id: string }>({ permission: 'read', apiKey: true }, async (req, { params, auth }) => {
  const format = req.nextUrl.searchParams.get('format') || 'xer'
  const basis = basisFrom(req.nextUrl.searchParams)
  const loaded = await loadScheduleData(params.id, auth.orgId, { basis })
  if (!loaded) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  // Exports carry the file's own baseline (P6 target) dates, not the baseline the analysis resolved.
  const data = { ...loaded, activities: loaded.fileActivities }
  const { schedule } = data
  // Edits in this export: only the scenario carries them.
  const scenarioEdits = basis === 'scenario' ? data.edits : []
  const editsApplied = basis === 'scenario' ? data.editsApplied : 0
  // Files and the names written into them go by the Project ID, so what is imported again finds its project; pages people read carry the title.
  const projectId = projectIdOf(schedule)
  const slug = (`${projectId}-${schedule.version}`.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'schedule') + (editsApplied ? `-with-${editsApplied}-runf9-edit${editsApplied === 1 ? '' : 's'}` : '')
  const rl = await hit(`export:user:${auth.userId}`, LIMITS.exportsPerUser.limit, LIMITS.exportsPerUser.windowSec)
  if (!rl.ok) throw new ApiError(429, 'Too many exports in the last hour. Try again later.', 'rate_limited', { retryAfterSec: rl.retryAfterSec })

  if (format === 'original') {
    let f
    try { f = await getScheduleFile(schedule.id, auth.orgId) } catch (e) {
      if (e instanceof KeptFileUnavailable) return NextResponse.json({ error: e.message, code: 'kept_file_unavailable' }, { status: 409 })
      throw e
    }
    if (!f) return NextResponse.json({ error: 'The original file was not kept for this upload (uploaded before files were retained).' }, { status: 404 })
    // Built first: the chain of custody records only a file that is really sent.
    const file = streamed(f.content, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': attachment(f.fileName), 'X-Content-SHA256': f.sha256 } })
    await audit({ action: 'schedule.download_original', targetType: 'schedule', targetId: schedule.id, detail: { name: schedule.name, version: schedule.version, file: f.fileName, sha256: f.sha256 } })
    return file
  }
  if (!['xer', 'xml', 'csv', 'xlsx-p6', 'xlsx-import', 'lookahead-xlsx', 'recalc-xlsx', 'pdf', 'ipmdar'].includes(format)) return NextResponse.json({ error: 'Unknown format. Use xer, xml, csv, xlsx-p6, xlsx-import, lookahead-xlsx, pdf, recalc-xlsx, ipmdar or original.' }, { status: 400 })
  requireFeature(auth.plan, entitlementsFor(auth.plan).exports.includes(format), `${format.toUpperCase()} export`)
  // CUI / classified uploads (or schedules built from such a plan) carry markings on every export.
  // The PDF Gantt draws the baseline of another upload, so it is marked like the project's reports: by the
  // most restrictive upload. The other formats carry this file's own dates only.
  const classification = format === 'pdf' ? await projectClassification(schedule.id, auth.orgId) : await scheduleClassification(schedule.id, auth.orgId).catch(() => 'classified' as const)
  const marking = exportMarking(classification, { controlledBy: auth.orgName, poc: auth.name })
  if (marking && format === 'csv') return NextResponse.json({ error: CSV_CUI_REFUSAL, code: 'cui_csv_excluded' }, { status: 409 })
  const prov = async (exceptions?: ReturnType<typeof exportExceptions>) => ({ ...await loadProvenance(auth.orgId, [{ schedule, analysis: data.analysis, editsApplied }], auth.settings.quality), exceptions })
  if (format === 'lookahead-xlsx') {
    if (!schedule.dataDate) return NextResponse.json({ error: 'This schedule has no data date, so a look-ahead cannot be built.' }, { status: 400 })
    const rows = lookaheadRows(data.activities, data.relationships, schedule.dataDate, 21, schedule.options, wbsText(data.wbs, schedule.sourceType))
    const file = `${slug}-3-week-look-ahead.xlsx`
    const body = await exportLookaheadXlsx(rows, await prov(), { project: `${schedule.name} (${schedule.version})`, dataDate: schedule.dataDate, days: 21 }, marking)
    await audit({ action: 'schedule.export', targetType: 'schedule', targetId: schedule.id, detail: { name: schedule.name, version: schedule.version, format, file, basis, editsInRunF9: editsApplied, activities: rows.length, marking: marking?.banner ?? null, sha256: createHash('sha256').update(body).digest('hex') } })
    return streamed(body, { headers: { 'Content-Type': XLSX, 'Content-Disposition': attachment(file) } })
  }
  if (format === 'recalc-xlsx') {
    const rc = data.analysis.recalc ?? null
    const file = `${slug}-file-vs-runf9.xlsx`
    const body = await exportRecalcXlsx(rc, data.activities, schedule, await prov(), marking)
    await audit({ action: 'schedule.export', targetType: 'schedule', targetId: schedule.id, detail: { name: schedule.name, version: schedule.version, format, file, basis, activities: rc?.samples.length ?? 0, marking: marking?.banner ?? null, sha256: createHash('sha256').update(body).digest('hex') } })
    return streamed(body, { headers: { 'Content-Type': XLSX, 'Content-Disposition': attachment(file) } })
  }
  if (!data.cpm) return NextResponse.json({ error: 'This schedule has no activity relationships to export as a network.' }, { status: 400 })
  if (format === 'pdf') {
    const wanted = req.nextUrl.searchParams.get('filter') || 'all'
    if (!Object.hasOwn(GANTT_FILTERS, wanted)) return NextResponse.json({ error: 'Unknown filter. Use all, critical or lookahead.' }, { status: 400 })
    // Drawn against the baseline the analysis resolved, the one the variance is measured against.
    const pg = uploadedToGenerated(schedule, loaded.activities, data.relationships, data.cpm, data.analysis, scenarioEdits, { wbs: data.wbs })
    const file = `${slug}-gantt${wanted === 'all' ? '' : `-${wanted}`}.pdf`
    const { dcma } = await assessScheduleDcma({ schedule, activities: loaded.activities, relationships: loaded.relationships }, auth.orgId, auth.settings.quality)
    const body = Buffer.from(await exportUploadGantt(pg, `${schedule.name} (${schedule.version})`, data.analysis, { filter: wanted as GanttFilter, preparedBy: auth.name, marking, dcma }))
    await audit({ action: 'schedule.export', targetType: 'schedule', targetId: schedule.id, detail: { name: schedule.name, version: schedule.version, format, filter: wanted, file, basis, editsInRunF9: editsApplied, activities: pg.activities.length, marking: marking?.banner ?? null, sha256: createHash('sha256').update(body).digest('hex') } })
    return streamed(body, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': attachment(file) } })
  }
  // Resources and assignments from the stored file travel with the rebuilt XER and the MS Project XML.
  // (CSV and Excel do not write them; their export exception report says so.)
  const resources = await loadScheduleResources(schedule, auth.orgId, data.activities).catch(() => null)
  const g = uploadedToGenerated(schedule, data.activities, data.relationships, data.cpm, data.analysis, scenarioEdits, { resources, wbs: data.wbs })
  // IPMDAR Schedule Performance Dataset (src/lib/export/ipmdar-spd.ts): a ZIP of JSON tables. ?report=1
  // answers what could not be filled or was left out, as JSON, instead of the file.
  if (format === 'ipmdar') {
    if (marking) return NextResponse.json({ error: 'The IPMDAR dataset is not offered for a schedule marked CUI or classified: RunF9 does not decide the security marking that file must carry.', code: 'ipmdar_marking' }, { status: 409 })
    const spd = buildIpmdarSpd(g, { projectName: schedule.name, omittedLevelOfEffort: data.activities.filter(x => x.activityType === 'loe').map(x => x.activityId), ...(classification === 'unclassified' ? { securityMarking: 'UNCLASSIFIED' } : {}), softwareVersion: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7), metadata: { ContractorName: auth.orgName, ProgramName: schedule.name } })
    if (req.nextUrl.searchParams.get('report') === '1') return NextResponse.json({ format, basis, files: Object.keys(spd.files), warnings: spd.warnings })
    const zip = zipIpmdarSpd(spd.files)
    const file = `${slug}-ipmdar-spd.zip`
    await audit({ action: 'schedule.export', targetType: 'schedule', targetId: schedule.id, detail: { name: schedule.name, version: schedule.version, format, file, basis, editsInRunF9: editsApplied, activities: g.activities.length, warnings: spd.warnings.length, sha256: createHash('sha256').update(zip).digest('hex') } })
    return streamed(zip, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': attachment(file), 'X-RunF9-Export-Warnings': String(spd.warnings.length) } })
  }
  // P6's progress option: written into the export when the scheduler changed it from the file's own.
  const mode = data.analysis.progressMode
  const fileMode = data.analysis.fileProgressMode ?? null
  const changedMode = fileMode ? (mode !== fileMode ? mode : null) : mode === 'override' ? mode : null

  // What this format cannot carry: the file's own unmapped data, activities the export model leaves
  // out (WBS summaries; level of effort outside MS Project XML), and the format's own limits.
  const original = format === 'xer' && schedule.sourceType === 'p6_xer' && req.nextUrl.searchParams.get('rebuild') !== '1' ? await getScheduleFile(schedule.id, auth.orgId).catch(e => { if (e instanceof KeptFileUnavailable) return undefined; throw e }) : undefined
  const exKey: ExportExceptionFormat = original ? 'xer-original' : format === 'xlsx-import' || format === 'xlsx-p6' || format === 'xml' || format === 'csv' ? format : format === 'xer' ? 'xer' : 'xlsx-p6'
  const mspG = format === 'xml' ? uploadedToGenerated(schedule, data.activities, data.relationships, data.cpm, data.analysis, data.edits, { includeLoe: true, resources, wbs: data.wbs }) : null
  const exceptions = exportExceptions(mspG ?? g, exKey, {
    importReport: schedule.importExceptions ?? null, progressMode: mode,
    excluded: data.activities.filter(a => a.activityType === 'summary' || a.activityType === 'loe').map(a => ({ code: a.activityId, type: a.activityType === 'loe' ? 'loe' as const : 'summary' as const })),
  })
  if (req.nextUrl.searchParams.get('exceptions') === 'json') {
    return NextResponse.json({ format, basis, exceptions, summary: summarizeExceptions(exceptions) })
  }

  let body: string | Buffer, type: string, file: string
  switch (format) {
    case 'xer': {
      if (original) {
        const { text, encoding, bom } = decodeXer(original.content)
        body = encodeXer(markXer(exportXerFromOriginal(text, xerUpdatesFrom(data.activities, data.cpm), { forecastFinish: data.analysis.forecastFinish, edits: xerEditsFrom(data.activities, scenarioEdits), progressMode: changedMode, lagCalendar: schedule.options?.lagCalendar ?? null }), marking), encoding, bom)
      } else {
        body = encodeXer(markXer(exportXer(g, schedule.name, { exportedBy: auth.name, projectShortName: projectId, progressMode: mode }), marking))
      }
      type = 'application/octet-stream'; file = `${slug}.xer`; break
    }
    // MS Project XML keeps level-of-effort activities and their relationships (as P6 → MSP does).
    case 'xml': body = exportMspXml(mspG!, projectId, { marking }); type = 'application/xml; charset=utf-8'; file = `${slug}.xml`; break
    case 'csv': body = exportScheduleCsv(g); type = 'text/csv; charset=utf-8'; file = `${slug}.csv`; break
    case 'xlsx-import': body = await exportImportXlsx(g, projectId, { marking, prov: await prov(exceptions), progressMode: mode }); type = XLSX; file = `${slug}-import.xlsx`; break
    default: body = await exportP6LayoutXlsx(g, schedule.name, { marking, prov: await prov(exceptions) }); type = XLSX; file = `${slug}-p6-layout.xlsx`
  }
  const exSummary = summarizeExceptions(exceptions)
  await audit({ action: 'schedule.export', targetType: 'schedule', targetId: schedule.id, detail: { name: schedule.name, version: schedule.version, format, file, activities: g.activities.length, basis, editsInRunF9: editsApplied, marking: marking?.banner ?? null, sha256: createHash('sha256').update(body).digest('hex'), exportExceptions: { records: exceptions.records.length, total: exSummary.total, losses: exSummary.losses } } })
  return streamed(body, { headers: { 'Content-Type': type, 'Content-Disposition': attachment(file), 'X-RunF9-Basis': editsApplied ? `scenario; ${editsApplied} edits` : 'as-submitted', 'X-RunF9-Export-Exceptions': exceptionHeader(exceptions), 'X-Planora-Basis': editsApplied ? `scenario; ${editsApplied} edits` : 'as-submitted', 'X-Planora-Export-Exceptions': exceptionHeader(exceptions) } })
})
