import { alignMspIds } from '@/lib/parsers/msp-identity'
import { NextResponse } from 'next/server'
import { createHash, randomUUID as uuid } from 'crypto'
import { streamedJson } from '@/lib/server/stream-response'
import { compactSchedule } from '@/lib/schedule-compact'
import { registerKey } from '@/lib/server/register'
import { getScheduleRoles } from '@/lib/server/schedule-roles'
import { api, ApiError } from '@/lib/server/api'
import { appendAudit, audit, type AuditInput } from '@/lib/server/audit'
import { entitlementsFor, requireFeature } from '@/lib/server/entitlements'
import { hit, LIMITS } from '@/lib/server/rate-limit'
import { createSchedule, getSchedules, getScheduleById, getScheduleSeries, getActivities, createActivities, createRelationships, deleteSchedule, updateScheduleProfile, saveScheduleFile, setScheduleInHistory, setScheduleFinishMilestone, updateScheduleAnalysis, updateScheduleMeta, setScheduleVersion, isRunF9ExportSha, countUploadedSchedules, setScheduleBaseline, setScheduleBaselineMeta, setScheduleImportExceptions, saveScheduleWbs, getScheduleWbs, setScheduleDataDate, findSchedulesBySha, withTransaction, type Exec, type Schedule, setScheduleRequiredFinish, setScheduleVersionAutomatic } from '@/lib/db'
import { applyBaseline, resolveBaseline } from '@/lib/analysis/baseline'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { parseScheduleFile, XerCutOffError } from '@/lib/parsers'
import { NO_DATA_DATE_ALERT } from '@/lib/parsers/excel-parser'
import { storableText } from '@/lib/parsers/text-decode'
import { addDaysIso } from '@/lib/parsers/types'
import { keepInTarget, keepOriginal, readUploadSource, type UploadSource } from '@/lib/storage/upload-source'
import { MAX_SCHEDULE_BYTES } from '@/lib/upload-limit'
import { isDay, missingDataDate, noDataDateWarning } from '@/lib/planning/data-date'
import { lockSeries, projectsOf, SeriesChanged, seriesState, turnKey } from '@/lib/server/schedule-import'
import { chooseSeries, refusalFor, sameUploads, type SeriesQuestion } from '@/lib/server/upload-series'
import { baseProjectKey, UploadTurn } from '@/lib/server/upload-keys'
import { emptyReport, summarizeExceptions } from '@/lib/parsers/exceptions'
import { readParsed } from '@/lib/server/schedule-reading'
import { canRefresh, ensureCurrent, needsReading, notProcessedHere, rereadSchedule } from '@/lib/server/reread'
import { orderSeries } from '@/lib/analysis/compare'
import { checkInputs } from '@/lib/analysis/input-checks'
import { finishPosition, headerFinishNote, headerFinishWarning } from '@/lib/analysis/finish-position'
import { carryContractTarget } from '@/lib/server/contract-carry'
import { nearTermOutlook } from '@/lib/analysis/near-term'
import { recalcWarning, rereadActions, rereadNote } from '@/lib/analysis/recalc-warning'
import { criticalPathStatus } from '@/lib/analysis/critical-status'
import { schedulePercentComplete } from '@/lib/analysis/progress'
import { analyzableFromDb, basisFrom, basisLabel, FIRST_UPLOAD_LABEL, isBaselineVersion, loadScheduleData, pickSeriesBaseline, seriesBaselineFrom } from '@/lib/planning/service'
import { flagLinks } from '@/lib/planning/driving'
import { PROJECT_TYPES, projectTypeError } from '@/lib/planning/types'
import { fmtDate, fmtDay } from '@/lib/format'
import { automaticVersion, decideHistory, inheritSeriesProfile, progressModeWarning, seriesDataDateWarning } from '@/lib/planning/upload-rules'

const CLASSIFICATIONS = ['unclassified', 'cui', 'classified'] as const
type ScheduleClassification = typeof CLASSIFICATIONS[number]
const isClassification = (v: unknown): v is ScheduleClassification => typeof v === 'string' && (CLASSIFICATIONS as readonly string[]).includes(v)
const ORIGINS = ['own', 'third_party'] as const
const isOrigin = (v: unknown): v is 'own' | 'third_party' => typeof v === 'string' && (ORIGINS as readonly string[]).includes(v)
/** 2026-02-30 is well formed and not a day. */
const isRealDate = (d: string) => { const t = Date.parse(d + 'T00:00:00Z'); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d }
/** Activities that must carry an actual finish for an as-built schedule (not LOE or WBS summaries). */
const workCounts = (acts: { activityType: string; actualFinish: string | null }[]) => {
  const work = acts.filter(a => a.activityType !== 'loe' && a.activityType !== 'summary')
  return { workCount: work.length, openCount: work.filter(a => !a.actualFinish).length }
}
import { currentWorkspaceAccess } from '@/lib/server/workspace-scope'
import { classifiedCloudRefusal, CLASSIFIED_CLOUD_CODE, isLessRestrictive, isRestrictedClassification, lookupProjectClassification, MARK_NAME, projectClassification } from '@/lib/server/classification'
import { carriedMarkingNote, keepMarking, WHERE_TO_MARK } from '@/lib/server/marking-carry'
import { can } from '@/lib/server/permissions'
import { log } from '@/lib/server/log'
import { jsonObject } from '../json-body'
import { nameWithId, projectNames } from '@/lib/project-id'
import { deploymentKind } from '@/lib/llm/provider'
import { moveProjectRecords, workspaceForNewItem } from '@/lib/server/workspaces'

/** Recalculation differences sent with a schedule; `differing` says how many there are, and the QA/QC report lists them all. */
const MAX_SAMPLES_SENT = 100

/**
 * GET                    the caller's uploads (headline numbers only)
 * GET ?id=…              one schedule with its activities, relationships, analysis and metrics (&basis=scenario for the
 *                        what-if scenario); &view=summary leaves out the activities and relationships; &compact=1 is the
 *                        same whole answer packed as tables (src/lib/schedule-compact.ts), about a third of the size
 * GET ?sha256=…          the caller's uploads of the file with this fingerprint: { schedules: [{ id, name, version, uploadedAt }] }
 */
export const GET = api({ permission: 'read', apiKey: true }, async (req, { auth: ctx }) => {
  const scheduleId = req.nextUrl.searchParams.get('id')
  const sha = req.nextUrl.searchParams.get('sha256')
  if (sha !== null && !scheduleId) {
    if (!/^[0-9a-f]{64}$/i.test(sha)) return NextResponse.json({ error: 'sha256 must be 64 hexadecimal characters.' }, { status: 400 })
    return NextResponse.json({ schedules: (await findSchedulesBySha(ctx.orgId, sha.toLowerCase())).map(s => ({ id: s.id, name: s.name, version: s.version, uploadedAt: s.uploadedAt })) })
  }

  if (scheduleId) {
    // Firm-scoped: a schedule from another organization is indistinguishable from a missing one.
    // As submitted by default; ?basis=scenario shows the what-if scenario with the RunF9 edits.
    const data = await loadScheduleData(scheduleId, ctx.orgId, { basis: basisFrom(req.nextUrl.searchParams) })
    if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    const { schedule, activities, relationships, brief, analysis, edits, editedActivityIds, basis, editsApplied } = data
    // The file's WBS in its own order (activities name their node in wbsId); empty for files without one and older uploads.
    const wbsNodes = await getScheduleWbs(scheduleId, ctx.orgId)

    const criticalActivities = activities.filter(a => a.isCritical)
    // Driving tasks: the driving path traced through any constraint that holds it (the P6 longest
    // path stops there), open work first, in sequence, at their logic-driven dates where an
    // overruled mandatory constraint holds the scheduled ones; constraints on the path are flagged.
    const byId = new Map(activities.map(a => [a.id, a]))
    const heldBy = new Map((analysis.drivingPath?.constraints ?? []).map(c => [c.id, c]))
    const longest = (analysis.drivingPath?.ids.length ? analysis.drivingPath.ids : analysis.longestPath).map(id => byId.get(id))
      .filter((a): a is NonNullable<typeof a> => !!a && a.status !== 'complete')
      .map(a => {
        const l = analysis.logicDates?.[a.id]
        const k = heldBy.get(a.id)
        return {
          ...a,
          ...(l ? { earlyStart: l.start, earlyFinish: l.finish, scheduledStart: a.earlyStart, scheduledFinish: a.earlyFinish, dateBasis: 'logic' as const } : {}),
          ...(k ? { drivingConstraint: { type: k.type, date: k.date, effect: k.effect } } : {}),
        }
      })
    // Window: the data date (today when there is none) to +14 days; work under way is listed separately.
    const nearTerm = nearTermOutlook(activities, schedule.dataDate, new Date().toISOString().slice(0, 10))
    const completedCount = activities.filter(a => a.status === 'complete').length
    // Duration-weighted physical % complete of the work (src/lib/analysis/progress.ts)
    const percentComplete = schedulePercentComplete(activities)

    // Each link with its free float and whether it drives, from the engine (never worked out from date gaps in the browser).
    const logic = flagLinks(relationships, data.cpm?.linkFloat, { progressMode: analysis.progressMode, inProgress: new Set(activities.filter(a => a.actualStart && !a.actualFinish).map(a => a.id)) }).map(({ order: _, ...l }) => l)

    // When the remaining part of work in progress can go on: retained logic can hold it past the data date.
    const sent = activities.map(a => { const r = a.actualStart && !a.actualFinish ? data.cpm?.times[a.id]?.remainingStart : undefined; return r ? { ...a, remainingStart: r.slice(0, 10) } : a })

    // Every difference stays in storage for the QA/QC report; one copy of the first ones is sent.
    const recalc = analysis.recalc ? { ...analysis.recalc, samples: analysis.recalc.samples.slice(0, MAX_SAMPLES_SENT) } : analysis.recalc
    const full = {
      schedule: { ...schedule, analysis: { ...analysis, recalc: recalc ? { ...recalc, samples: [] } : recalc } }, activities: sent, relationships: logic, wbsNodes, brief, analysis: { ...analysis, recalc }, edits, editedActivityIds,
      basis, basisLabel: basisLabel(basis, editsApplied), scenarioActivityIds: data.scenarioActivityIds,
      metrics: {
        totalActivities: activities.length,
        criticalCount: criticalActivities.length,
        // Whether the critical path could be determined at all, and why not (no logic, not calculated)
        criticalPath: criticalPathStatus({
          activities, links: relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), calculated: !!data.cpm,
          mustFinishBy: analysis.mustFinishBy, minFloat: analysis.minFloat, criticalRule: schedule.options?.criticalRule,
        }),
        completedCount,
        inProgressCount: activities.filter(a => a.status === 'in_progress').length,
        notStartedCount: activities.filter(a => a.status === 'not_started').length,
        percentComplete,
        varianceDays: analysis.varianceDays,
        varianceBasis: analysis.varianceBasis,
        baseline: analysis.baseline?.header ?? null,
        // An upload from an earlier version could be measured against two baselines: the Overview asks which.
        baselineChoice: data.baselineChoice,
        // Calculated from the rows an earlier version stored, because its original file was not used: what to know, and what can be done about it.
        reread: rereadNote(analysis, schedule.sourceType) ? { note: rereadNote(analysis, schedule.sourceType), ...rereadActions(analysis) } : null,
        forecastFinish: analysis.forecastFinish,
        forecastBasis: analysis.forecastBasis ?? 'scheduled',
        scheduledFinish: analysis.scheduledFinish ?? null,
        logicFinish: analysis.logicFinish ?? null,
        // The one source for the Overview: the measured milestone, its forecast, required date, days late and baseline.
        finish: finishPosition(analysis),
        reportedFinish: analysis.reportedFinish,
        // For the overview's timeline ribbon: first start, the required finish (if any) and the finish milestone's baseline.
        projectStart: activities.map(a => a.actualStart || a.earlyStart).filter((d): d is string => !!d).sort()[0] ?? null,
        mustFinishBy: analysis.mustFinishBy ?? null,
        // The baseline the overview compares its forecast with. Variance is measured on the finish (contract) milestone; when that
        // milestone is not the last activity, its baseline date is not comparable with the project's forecast finish, so the
        // baseline is the forecast less the variance: the headline and the variance tile then always say the same number of days.
        baselineFinish: analysis.varianceDays != null && analysis.forecastFinish
          ? ((!analysis.finishMilestone?.forecastFinish || analysis.finishMilestone.forecastFinish.slice(0, 10) === analysis.forecastFinish.slice(0, 10) ? analysis.finishMilestone?.baselineFinish : null) ?? addDaysIso(analysis.forecastFinish, -analysis.varianceDays))
          : null,
        status: analysis.status,
        statusReasons: analysis.statusReasons,
        minFloat: analysis.minFloat,
        nearTerm,
        // False when no open activity has a forecast start (an undated file without logic)
        hasForecastDates: activities.some(a => a.status !== 'complete' && !!(a.earlyStart || a.actualStart)),
        drivingTasks: (longest.length ? longest : criticalActivities).slice(0, 10),
        // Edits made in RunF9 (override layer on the uploaded file)
        editedActivityIds,
        editsCount: editsApplied,
        basis,
      },
    }
    // The whole schedule grows past what a function may return in one piece (4.5 MB on Vercel), so it is streamed.
    if (req.nextUrl.searchParams.get('view') !== 'summary') return streamedJson(req.nextUrl.searchParams.get('compact') === '1' ? compactSchedule(full) : full)
    return NextResponse.json({
      schedule: {
        id: schedule.id, name: schedule.name, projectCode: schedule.projectCode ?? null, version: schedule.version, sourceType: schedule.sourceType, dataDate: schedule.dataDate, dataDateEntered: schedule.dataDateEntered, uploadedAt: schedule.uploadedAt,
        activityCount: schedule.activityCount, relationshipCount: schedule.relationshipCount, warnings: schedule.warnings,
      },
      brief, basis: full.basis, basisLabel: full.basisLabel, metrics: full.metrics,
    })
  }

  // The list carries the headline analysis only (no driving-path ids or recalculation samples) and
  // the import exception counts, not the full report (GET ?id= returns it).
  const schedules = (await getSchedules(ctx.orgId)).map(s => ({ ...s, importExceptions: undefined, importExceptionSummary: s.importExceptions ? summarizeExceptions(s.importExceptions) : null }))
    // Stored by an earlier version: its dates and status are not shown until it is brought up to date (POST /api/schedules/refresh).
    .map(s => needsReading(s) ? { ...s, updating: canRefresh(s), notProcessed: notProcessedHere(s), projectFinish: null, varianceDays: null, criticalCount: 0, analysis: s.analysis ? { progressMode: s.analysis.progressMode, fileProgressMode: s.analysis.fileProgressMode ?? null } : null } : s.analysis
      ? { ...s, updating: false, analysis: { ...s.analysis, longestPath: [], longestPathSet: undefined, logicDates: undefined, drivingPath: undefined, recalc: s.analysis.recalc ? { ...s.analysis.recalc, samples: [] } : null } }
      : { ...s, updating: false })
  return NextResponse.json({ schedules })
})

/**
 * Upload a schedule (multipart; see upload-source.ts for the file fields). Beside the tags:
 *   projectId            which project of a P6 file that holds several
 *   seriesOf             add it as an update of this upload's project, whatever Project ID the file carries;
 *                        refused (409 low_match, other_project) when its activities or its Project ID point elsewhere,
 *   separate=true        start a separate project although the file's Project ID is already in use
 *   confirmSeries=true   … the person has seen that and chose this all the same
 *   dataDate             YYYY-MM-DD, for a file that has none (blank: the file is imported without one)
 *   classification       unclassified | cui | classified. Left out, an update takes the marking of its project; a lower one
 *                        than the project's is an organization admin's to choose. `summary.marking` says what was set and why
 *   ask=true             when something above has to be decided first, answer { needsAnswer: true, questions } and store nothing
 * The upload is saved in one transaction: it is there completely, or not at all.
 */
export const POST = api({ permission: 'schedule.write' }, async (req, { auth: ctx }) => {
  const quota = await hit(`upload:org:${ctx.orgId}`, LIMITS.uploadsPerOrg.limit, LIMITS.uploadsPerOrg.windowSec)
  if (!quota.ok) throw new ApiError(429, 'Your organization has uploaded a lot of files in the last hour. Try again later.', 'rate_limited', { retryAfterSec: quota.retryAfterSec })
  let formData: FormData
  try { formData = await req.formData() } catch { throw new ApiError(400, 'Send the schedule as multipart form data with a "file" field.') }
  let source: UploadSource | null = null
  const turn = new UploadTurn()
  // Everything is worked out against the project's other uploads. When one is added meanwhile, start again with it.
  try { for (;;) {
    const picked = formData.get('file')
    const requestedName = (picked && typeof picked !== 'string' ? picked.name : String(formData.get('sourceKey') || '').split('/').pop()) || null
    const versionInput = storableText(((formData.get('version') as string) || '').trim().slice(0, 40))
    const progressInput = formData.get('progressMode')
    const chosenMode = progressInput === 'override' || progressInput === 'retained' ? progressInput : null
    const inHistoryInput = formData.get('inHistory')
    const historyOverrideInput = formData.get('historyOverride') === 'true'
    const classificationInput = formData.get('classification') || null
    if (classificationInput !== null && !isClassification(classificationInput)) return NextResponse.json({ error: `classification must be one of ${CLASSIFICATIONS.join(', ')}.` }, { status: 400 })
    // The commercial cloud does not take classified schedules (nothing is parsed or stored).
    const classifiedRefusal = classifiedCloudRefusal(classificationInput, deploymentKind())
    if (classifiedRefusal) {
      await audit({ action: 'schedule.upload_refused', detail: { reason: CLASSIFIED_CLOUD_CODE, fileName: requestedName, deployment: deploymentKind() } })
      return NextResponse.json({ error: classifiedRefusal, code: CLASSIFIED_CLOUD_CODE }, { status: 409 })
    }
    const originInput = formData.get('origin') || null
    if (originInput !== null && !isOrigin(originInput)) return NextResponse.json({ error: 'origin must be own or third_party.' }, { status: 400 })
    const projectIdInput = (formData.get('projectId') as string) || null
    /** Import an XER whose end marker is missing (the scheduler was told it is cut off and chose to go on) */
    const allowIncomplete = formData.get('allowIncomplete') === 'true'
    const projectType = formData.get('projectType') as string | null
    const region = formData.get('region') as string | null
    const grossSqft = Number(formData.get('grossSqft')) || null
    const allowDuplicate = formData.get('allowDuplicate') === 'true'
    const workspaceInput = formData.get('workspaceId')
    const ask = formData.get('ask') === 'true', separate = formData.get('separate') === 'true'
    const seriesOfInput = String(formData.get('seriesOf') || '').trim()
    const dataDateInput = String(formData.get('dataDate') || '').trim() || null
    if (dataDateInput && !isDay(dataDateInput)) return NextResponse.json({ error: 'The data date must be a calendar date (YYYY-MM-DD).', code: 'invalid_data_date' }, { status: 400 })
    // An unknown facility type is refused, not silently dropped (the upload would lose its grounding tag).
    const typeErr = projectTypeError(projectType)
    if (typeErr) return NextResponse.json({ error: typeErr, code: 'invalid_project_type', validTypes: PROJECT_TYPES }, { status: 400 })

    // The file: from the user's computer, or imported from the firm's connected cloud storage.
    const keepTarget = await keepInTarget(formData, ctx.orgId)
    source ??= await readUploadSource(formData, ctx.orgId, 'schedule', MAX_SCHEDULE_BYTES)
    if (!source) return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    const file = { name: source.fileName, size: source.bytes.length }

    const scheduleId = uuid()
    let parsed
    const bytes = source.bytes
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    try {
      parsed = await parseScheduleFile(file.name, bytes, scheduleId, { projectId: projectIdInput, allowIncomplete })
    } catch (err) {
      // A parser's own message says what is wrong with the file; a programming error's text is not shown.
      if (err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError) {
        log('warn', 'schedule parse failed', { error: err.message })
        return NextResponse.json({ error: 'RunF9 could not read this file. Check that it is a complete export and try again.' }, { status: 400 })
      }
      return NextResponse.json({ error: (err as Error).message, ...(err instanceof XerCutOffError ? { code: err.code } : {}) }, { status: 400 })
    }
    if (!parsed.activities.length) return NextResponse.json({ error: 'RunF9 found no activities in this file, so nothing was imported. Check that it is the schedule you meant to upload.', code: 'no_activities' }, { status: 400 })
    // Said below, in words that go away once a data date is set.
    parsed.warnings = parsed.warnings.filter(w => !w.startsWith(NO_DATA_DATE_ALERT))

    // A project that is not in the file is refused: the readers would take the largest one instead.
    const taken = parsed.projectsInFile?.find(p => p.imported), wanted = projectIdInput?.trim().toLowerCase()
    if (wanted && taken && ![taken.id, taken.code].some(v => v?.toLowerCase() === wanted)) return NextResponse.json({ error: `This file has no project "${projectIdInput!.slice(0, 60)}". It holds ${parsed.projectsInFile!.slice(0, 6).map(p => `${p.code || p.name} (projectId ${p.id})`).join(', ')}.`, code: 'project_not_in_file' }, { status: 400 })

    // A P6 file with several projects: which one is meant is the scheduler's to say.
    const projects = projectsOf(parsed)
    if (ask && !projectIdInput && projects.length > 1) return NextResponse.json({ needsAnswer: true, fileName: file.name, questions: { projects } })

    // Uploads of the same project form an update series: the project the file names, or the one it was added to. A key cut
    // through an emoji ends in the character Postgres stores for its half.
    const fileKey = (parsed.projectKey || (parsed.projectName === 'Imported Schedule' ? '' : parsed.projectName) || '').trim().toLowerCase().slice(0, 120).replace(/[\uD800-\uDBFF]$/, '\uFFFD') || null
    const fileProject = parsed.projectKey || parsed.projectName
    const target = async () => (seriesOfInput ? getScheduleById(seriesOfInput, ctx.orgId) : undefined)
    // The project's other uploads take their turn first; from here on this upload sees them all.
    const aimed = await target()
    const scope = aimed ? aimed.projectKey ?? `upload:${aimed.id}` : fileKey
    await turn.take(`${ctx.orgId}:${turnKey(scope, sha256)}`)
    const seriesBefore = await seriesState(ctx.orgId, scope, sha256)
    const joined = await target()
    if (seriesOfInput && !joined) return NextResponse.json({ error: 'The project to update was not found. It may have been deleted.', code: 'series_not_found' }, { status: 404 })
    if (joined?.sourceType === 'generated') return NextResponse.json({ error: 'This project was built in RunF9, so an uploaded file cannot be an update of it. Upload the file as a separate project.', code: 'series_not_uploaded' }, { status: 400 })
    // A project whose earlier upload named none gets a key of its own when its first update arrives.
    const unnamedBefore = !!joined && !joined.projectKey
    // An update lives where its project does: a different workspace asked for beside seriesOf is refused, never ignored.
    const askedWorkspace = joined && typeof workspaceInput === 'string' && workspaceInput.trim() ? await workspaceForNewItem(ctx.orgId, await currentWorkspaceAccess(), workspaceInput) : null
    if (askedWorkspace && askedWorkspace !== (joined!.workspaceId ?? null)) return NextResponse.json({ error: `${joined!.name} is ${joined!.workspaceId ? 'in another workspace' : 'not in this workspace: everyone in the organization can see it'}, and an update is stored with its project. Move the project to the workspace first, or leave workspaceId out.`, code: 'workspace_mismatch' }, { status: 409 })
    // Explicit workspace: the updates of this project inside it. Otherwise the project's own workspace.
    const chosenWorkspace = workspaceInput && !joined ? await workspaceForNewItem(ctx.orgId, await currentWorkspaceAccess(), workspaceInput) : undefined
    const sent = { sha256, activities: parsed.activities, dataDate: parsed.dataDate, severalProjects: (parsed.projectsInFile?.length ?? 0) > 1 }
    const decision = await chooseSeries({
      orgId: ctx.orgId, fileKey, fileProject: fileProject || null, sourceType: parsed.sourceType, ...sent,
      joined, separate, confirmed: formData.get('confirmSeries') === 'true', ask, allowDuplicate, workspace: chosenWorkspace,
    })
    if (decision.question && !ask && joined) return NextResponse.json(refusalFor(decision.question, joined), { status: 409 })
    const { projectKey, namesakes } = decision
    const questions: { updateOf?: SeriesQuestion; dataDate?: { latestActual: string | null; suggested: string | null } } = { updateOf: decision.question }
    const home = chosenWorkspace !== undefined ? chosenWorkspace : (decision.twin ?? joined ?? namesakes[namesakes.length - 1])?.workspaceId ?? null
    const series = namesakes.filter(s => (s.workspaceId ?? null) === home)

    const undated = missingDataDate(parsed.dataDate, parsed.activities)
    if (ask && undated && !formData.has('dataDate')) questions.dataDate = undated

    // The same bytes uploaded again are not a new update: point at the existing one instead of adding a
    // duplicate to the series (send allowDuplicate=true to store it anyway).
    // Another project of the same P6 file is another schedule.
    // A file that names no project belongs to no series: its own earlier uploads are the ones with the same bytes.
    const unnamed = projectKey ? [] : await findSchedulesBySha(ctx.orgId, sha256, { unnamed: true })
    const same = allowDuplicate ? [] : await sameUploads(ctx.orgId, sent, (projectKey ? series : unnamed).map(s => s.id))
    // The newest reading of these bytes, when they were imported more than once.
    const earlier = [...series, ...unnamed].filter(s => same.includes(s.id))
    const prior = earlier.find(s => !!s.options) ?? earlier.find(s => s.id === same[0])
    let existing = prior
    if (existing) {
      // The same bytes read differently now (they were stored by an earlier version, or an importer fix found logic or
      // activities it missed): the upload is read again in place, so its label, roles, edits and records stay with it.
      const readsMore = existing.relationshipCount !== parsed.relationships.length || existing.activityCount !== parsed.activities.length
      const again = readsMore || needsReading(existing) ? await rereadSchedule(ctx.orgId, existing.id, { force: 'uploaded_again', file: { fileName: file.name, content: bytes } }) : null
      if (again) existing = await getScheduleById(existing.id, ctx.orgId) ?? existing
      const unset = isLessRestrictive(existing.classification, classificationInput) ? ` The ${MARK_NAME[classificationInput!]} marking you chose was not set on it. Set it ${WHERE_TO_MARK.upload}.` : ''
      const updated = again === 'file' ? ` RunF9 read it again and updated that upload: ${existing.activityCount} activities and ${existing.relationshipCount} relationships.` : again === 'stored' && existing.analysis ? ` ${rereadNote(existing.analysis, existing.sourceType) ?? ''}`.trimEnd() : ''
      const warning = `This file is identical to ${existing.version} uploaded ${fmtDay(existing.uploadedAt)} (same SHA-256); no new update was created.${updated}${unset}`
      await audit({ action: 'schedule.upload_duplicate', targetType: 'schedule', targetId: existing.id, detail: { name: existing.name, version: existing.version, fileName: file.name, sha256 } })
      return NextResponse.json({
        success: true, duplicate: true, reread: again === 'file', duplicateOf: { id: existing.id, version: existing.version, uploadedAt: existing.uploadedAt }, warning, schedule: existing,
        summary: {
          activitiesImported: existing.activityCount, relationshipsImported: existing.relationshipCount, calendarsImported: existing.calendars.length,
          criticalCount: existing.criticalCount, projectStart: existing.projectStart, projectFinish: existing.projectFinish, forecastFinish: existing.analysis?.forecastFinish ?? existing.projectFinish,
          varianceDays: existing.varianceDays, status: existing.analysis?.status ?? null, sha256, series: series.length, classifiedPct: 0, dataQuestions: 0,
          warnings: [warning], importExceptions: existing.importExceptions ?? null,
        },
      })
    }

    if (questions.updateOf || questions.dataDate) return NextResponse.json({ needsAnswer: true, fileName: file.name, questions })

    // The plan's upload limit, once it is known which project the file goes to: the sample's own files are free
    // (as many as the sample has). It counts the whole organization, not just the workspaces this member can see.
    const { maxUploadedSchedules } = entitlementsFor(ctx.plan)
    if (maxUploadedSchedules != null) requireFeature(ctx.plan, await countUploadedSchedules(ctx.orgId, { projectKey }) <= maxUploadedSchedules, `More than ${maxUploadedSchedules} uploaded schedules`)

    // The file's own data date always wins; one entered here is kept as entered.
    const dataDateEntered = !parsed.dataDate && !!dataDateInput
    if (dataDateEntered) parsed.dataDate = dataDateInput
    else if (dataDateInput && parsed.dataDate && parsed.dataDate.slice(0, 10) !== dataDateInput) parsed.warnings.unshift(`The file states its own data date, ${fmtDate(parsed.dataDate)}, so the one entered (${fmtDate(dataDateInput)}) was not used.`)
    if (dataDateEntered && undated?.latestActual && undated.latestActual > dataDateInput!) parsed.warnings.unshift(`The file has actual dates up to ${fmtDate(undated.latestActual)}, after the data date entered (${fmtDate(dataDateInput)}). Check the data date.`)

    // MS Project: when rows were renumbered since the previous update, each task keeps its earlier ID
    // (matched by Unique ID), so comparisons, delay analysis and saved edits follow the task, not the row.
    if (parsed.sourceType === 'ms_xml') {
      const previous = [...series].reverse().find(x => x.sourceType === 'ms_xml')
      if (previous) {
        const aligned = alignMspIds(await getActivities(previous.id), parsed.activities, parsed.rowIds && new Set(parsed.rowIds))
        if (aligned.note) parsed.warnings.unshift(aligned.note)
      }
    }

    // Workspace (matter): the one asked for, else the update series' workspace, else the default for
    // this member (restricted members' uploads go into their workspace).
    const latestInSeries = series[series.length - 1]
    const workspaceId = chosenWorkspace !== undefined ? chosenWorkspace : latestInSeries ? latestInSeries.workspaceId ?? null
      : await workspaceForNewItem(ctx.orgId, await currentWorkspaceAccess(), workspaceInput)

    // Marking: what was chosen, else the project's, so a monthly update of a CUI project is not stored unmarked. A lower one
    // than the project's is an admin's to choose (as in PATCH), and is never set without saying so. A failed lookup stops the upload.
    const relative = joined ?? latestInSeries
    const projectMarking = relative ? await lookupProjectClassification(relative.id, ctx.orgId) : null
    const lower = classificationInput !== null && isLessRestrictive(classificationInput, projectMarking)
    const inherits = isRestrictedClassification(projectMarking) && (classificationInput === null || (lower && !can(ctx.role, 'org.manage')))
    const classification = inherits ? projectMarking : classificationInput
    const inheritedRefusal = inherits ? classifiedCloudRefusal(classification, deploymentKind()) : null
    if (inheritedRefusal) {
      await audit({ action: 'schedule.upload_refused', detail: { reason: CLASSIFIED_CLOUD_CODE, fileName: file.name, deployment: deploymentKind(), projectMarking } })
      return NextResponse.json({ error: `An earlier upload of this project is marked classified. ${inheritedRefusal}`, code: CLASSIFIED_CLOUD_CODE }, { status: 409 })
    }
    const projectName = MARK_NAME[projectMarking ?? ''], ownName = MARK_NAME[classification ?? '']
    const markingNote = inherits ? `Marked ${projectName}, like the rest of this project. ${lower ? 'Only an organization admin can choose a lower marking' : 'An organization admin can lower it'} ${WHERE_TO_MARK.upload}.`
      : lower ? `Marked ${ownName}, as you chose. The project is still handled as ${projectName} because of its other uploads.`
      : relative && isRestrictedClassification(classification) && isLessRestrictive(projectMarking, classification) ? `Marked ${ownName}. The whole project is now handled as ${ownName}, its earlier uploads included: nothing of it goes to a cloud AI model or out by email.`
      : null

    // Categories, calendars, progress mode, baseline facts and the recalculation; a kept original is read again the same way (reread.ts).
    const { warnings, classified, progressMode, baselineMeta, options, reportedFinish, completed } = readParsed(parsed, { projectType, progressMode: chosenMode })

    // Label versions automatically when not given. A first upload that already has progress is not called Baseline.
    const progressed = parsed.activities.some(a => a.actualStart || a.actualFinish)
    const versionLabel = versionInput || automaticVersion(series, parsed.dataDate, progressed ? FIRST_UPLOAD_LABEL : 'Baseline')
    // An update is measured against the series' upload marked Baseline (same activity codes).
    // The project's stored baseline, when one was chosen, applies to this upload too.
    const stored = (await getScheduleRoles(ctx.orgId, registerKey(unnamedBefore && joined ? joined : { id: scheduleId, projectKey, workspaceId }))).baselineScheduleId
    const baseUpload = pickSeriesBaseline({ id: scheduleId, version: versionLabel, dataDate: parsed.dataDate, baselineScheduleId: stored }, series)
    // Measured against dates an earlier version stored: those are brought up to date first, then this upload starts again with them.
    if (baseUpload && needsReading(baseUpload)) {
      await ensureCurrent(ctx.orgId, baseUpload.id)
      const now = await getScheduleById(baseUpload.id, ctx.orgId)
      if (now && !needsReading(now)) continue
    }
    const baseActivities = baseUpload ? await getActivities(baseUpload.id) : []
    const seriesBaseline = seriesBaselineFrom({ id: scheduleId, version: versionLabel, dataDate: parsed.dataDate, baselineScheduleId: stored }, series, () => baseActivities)
    const baseline = resolveBaseline({ activities: parsed.activities, seriesBaseline, meta: baselineMeta, sourceType: parsed.sourceType })

    const analysis = analyzeSchedule({
      activities: applyBaseline(parsed.activities, baseline), links: parsed.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: completed.cpm,
      reportedFinish, mustFinishBy: parsed.mustFinishBy ?? null, fileValues: completed.fileValues, today: new Date().toISOString().slice(0, 10),
      dataDate: parsed.dataDate, baseline, calendars: parsed.calendars, defaultCalendarId: parsed.defaultCalendarId,
      fileProgressMode: parsed.progressMode ?? null,
    })
    const recalcNote = recalcWarning(analysis.recalc)
    if (recalcNote) warnings.unshift(recalcNote)
    const headerNote = headerFinishNote(finishPosition(analysis), reportedFinish)
    if (headerNote) warnings.unshift(headerFinishWarning(headerNote))
    const varianceDays = analysis.varianceDays
    const percentComplete = schedulePercentComplete(parsed.activities)
    // Firm history: own as-built projects by default; never a RunF9 re-import or a third-party schedule.
    const runf9Export = !!parsed.runf9Export || await isRunF9ExportSha(ctx.orgId, sha256).catch(() => false)
    const history = decideHistory({
      requested: inHistoryInput === 'true' ? true : inHistoryInput === 'false' ? false : null, override: historyOverrideInput,
      origin: originInput, runf9Export, ...workCounts(parsed.activities),
    })
    const inHistory = history.inHistory
    warnings.push(...history.warnings)
    // Update series: a later upload inherits the project's tags it omits; flag out-of-order data dates.
    const profile = inheritSeriesProfile(series, {
      projectType: projectType && (PROJECT_TYPES as readonly string[]).includes(projectType) ? projectType : null,
      region: region ? region.toUpperCase().slice(0, 12) : null, grossSqft,
    })
    if (profile.inherited.length) warnings.push(`Tags carried over from earlier uploads of this project: ${profile.inherited.map(k => ({ projectType: 'facility type', region: 'state', grossSqft: 'gross area' } as Record<string, string>)[k]).join(', ')}.`)
    const orderWarning = seriesDataDateWarning(series, parsed.dataDate, versionLabel)
    if (orderWarning) warnings.unshift(orderWarning)

    if (undated && !dataDateEntered) warnings.unshift(noDataDateWarning(series.some(s => s.dataDate)))
    if (joined && fileProject && fileKey !== projectKey && baseProjectKey(fileKey ?? '') !== baseProjectKey(projectKey ?? '')) warnings.push(`Added as an update of ${nameWithId(joined)}, as chosen. The file itself names the project "${fileProject}".`)
    // A cut-off file: said before anything else.
    if (parsed.incomplete) warnings.unshift(...warnings.splice(warnings.findIndex(w => w.startsWith('This XER is cut off')), 1))

    // The original file in the firm's own storage (when chosen), saved before anything is recorded so a
    // storage failure leaves nothing half-created.
    const kept = keepTarget ? await keepOriginal(keepTarget, 'schedules', file.name, sha256, bytes) : null

    const names = projectNames(parsed, joined ?? latestInSeries)
    if (names.projectCode) baselineMeta.projectCode = names.projectCode
    const schedule: Schedule = {
      id: scheduleId,
      userId: ctx.userId,
      orgId: ctx.orgId,
      // An update carries its project's name; the file's own is in the import notes. A new project from P6 has the name P6 shows.
      ...names,
      version: versionLabel,
      sourceType: parsed.sourceType,
      fileName: file.name,
      uploadedAt: new Date().toISOString(),
      activityCount: parsed.activities.length,
      relationshipCount: parsed.relationships.length,
      projectStart: parsed.projectStart,
      projectFinish: analysis.forecastFinish,
      dataDate: parsed.dataDate,
      varianceDays,
      criticalCount: parsed.activities.filter(a => a.isCritical).length,
      percentComplete,
      analysis,
      projectKey,
      inHistory,
      calendars: parsed.calendars,
      defaultCalendarId: parsed.defaultCalendarId,
      warnings,
      planId: null,
      projectType: profile.projectType,
      region: profile.region,
      grossSqft: profile.grossSqft,
      workspaceId,
      options,
      versionTyped: !!versionInput,
      dataDateEntered,
    }
    const meta = { classification, uploadOrigin: originInput, runf9Export, historyOverride: history.historyOverride }
    if (stored && baseUpload?.id === stored) schedule.baselineScheduleId = stored
    // What the parser saw but did not map, converted or defaulted (never dropped silently).
    const importExceptions = parsed.exceptions ?? emptyReport('import', parsed.sourceType)
    Object.assign(schedule, meta, { baselineMeta, importExceptions })
    const exSummary = summarizeExceptions(importExceptions)

    // Saved as one: readers see the whole upload or none of it, and a failure leaves nothing behind. Two uploads of
    // one project are saved one after the other, and the second is measured again with the first in the series.
    try {
      await withTransaction(async q => {
        await lockSeries(q, ctx.orgId, scope, sha256, seriesBefore)
        if (unnamedBefore && joined) {
          await q('UPDATE schedules SET project_key=$3 WHERE id=$1 AND org_id=$2 AND project_key IS NULL', [joined.id, ctx.orgId, projectKey])
          await moveProjectRecords(q, ctx.orgId, registerKey(joined), registerKey({ ...joined, projectKey }))
        }
        await createSchedule(schedule, q)
        await updateScheduleMeta(schedule.id, ctx.orgId, meta, q)
        await setScheduleBaselineMeta(schedule.id, ctx.orgId, baselineMeta, q)
        if (schedule.baselineScheduleId) await setScheduleBaseline(schedule.id, ctx.orgId, schedule.baselineScheduleId, q)
        await setScheduleImportExceptions(schedule.id, ctx.orgId, importExceptions, q)
        await createActivities(parsed.activities, q)
        await createRelationships(parsed.relationships, q)
        if (parsed.wbsNodes?.length || parsed.wbsProject) await saveScheduleWbs(schedule.id, ctx.orgId, parsed.wbsNodes ?? [], q, parsed.wbsProject)
        // Keep the original file for chain of custody (its SHA-256 is also in the audit log).
        await saveScheduleFile({ scheduleId: schedule.id, orgId: ctx.orgId, fileName: file.name, sha256, content: bytes, kept, from: source!.from }, q)
      })
    } catch (e) {
      if (!(e instanceof SeriesChanged)) throw e
      await turn.retry()
      continue
    }
    turn.done()

    // The contract milestone and required date set on the previous update apply to this one too.
    Object.assign(schedule, await carryContractTarget(ctx.orgId, latestInSeries, schedule))

    const dataQuestions = checkInputs(analyzableFromDb(schedule, parsed.activities, parsed.relationships))
    await audit({ action: 'schedule.upload', targetType: 'schedule', targetId: schedule.id, detail: { name: schedule.name, version: schedule.version, fileName: file.name, bytes: file.size, sha256, sourceType: schedule.sourceType, activities: parsed.activities.length, relationships: parsed.relationships.length, classification, ...(inherits ? { classificationFrom: 'project', classificationChosen: classificationInput } : {}), origin: originInput, inHistory, historyOverride: history.historyOverride, runf9Export, progressMode, ...(parsed.incomplete ? { importedIncomplete: true } : {}), workspaceId, dataDate: parsed.dataDate, dataDateEntered, updateOf: joined ? { id: joined.id, version: joined.version, fileProject } : null, importedFrom: source.from ? { connectionId: source.from.connectionId, key: source.from.key } : null, originalKeptIn: kept ? { connectionId: kept.connectionId, key: kept.objectKey } : 'runf9', importExceptions: { records: importExceptions.records.length, total: exSummary.total, losses: exSummary.losses } } })

    return streamedJson({
      success: true, schedule,
      summary: {
        activitiesImported: parsed.activities.length,
        relationshipsImported: parsed.relationships.length,
        calendarsImported: parsed.calendars.length,
        criticalCount: parsed.activities.filter(a => a.isCritical).length,
        projectStart: parsed.projectStart,
        projectFinish: analysis.forecastFinish,
        forecastFinish: analysis.forecastFinish,
        reportedFinish,
        varianceDays,
        varianceBasis: analysis.varianceBasis,
        baseline: analysis.baseline?.header ?? null,
        status: analysis.status,
        sha256,
        series: series.length + 1,
        // The project it was added to, when it is an update of one
        updateOf: latestInSeries ? { id: latestInSeries.id, name: latestInSeries.name, projectCode: latestInSeries.projectCode ?? null, version: latestInSeries.version } : null,
        classifiedPct: parsed.activities.length ? Math.round((classified / parsed.activities.length) * 100) : 0,
        dataQuestions: dataQuestions.length,
        // Said here only, not kept with the schedule: the marking can change later.
        marking: markingNote ? { classification, inherited: inherits, note: markingNote } : null,
        warnings,
        importExceptions,
        importExceptionSummary: exSummary,
        projectsInFile: parsed.projectsInFile ?? null,
        incomplete: !!parsed.incomplete,
      },
    })
  } } finally { turn.done() }
})

/**
 * Tag a schedule so it can ground future plans: { id, projectType, region, grossSqft }; include it in
 * firm history { inHistory, historyOverride (include although not as-built), origin: own | third_party };
 * choose progress handling { progressMode }; designate the contract / finish milestone
 * { finishMilestoneId: activity id or activity code, or null for automatic } and the date it must meet
 * { requiredFinish: YYYY-MM-DD, or null for the file's own }; relabel the upload
 * { version }; give the data date of a file that has none { dataDate: YYYY-MM-DD or null };
 * choose the earlier upload it is measured against { baselineScheduleId, or null for the upload
 * labelled Baseline }; say whether a person chose its label { versionTyped: true | false } (a Baseline nobody chose comes
 * after a P6 baseline in the file); or set its security classification { classification: unclassified | cui | classified }.
 * Every change is audited; `warnings` explains settings that will not behave as the caller may expect.
 */
/** What a new marking on one upload means beside the other uploads of its project. */
async function otherMarkings(s: Schedule, orgId: string, set: ScheduleClassification): Promise<string[]> {
  const built = !!s.planId, part = built ? 'version' : 'upload'
  const others = built ? (await getSchedules(orgId)).filter(x => x.planId === s.planId && x.id !== s.id) : (await getScheduleSeries(orgId, s.projectKey!, s.workspaceId ?? null)).filter(x => x.id !== s.id)
  const project = await projectClassification(s.id, orgId)
  if (isLessRestrictive(set, project)) return [`The project is still handled as ${MARK_NAME[project!]} because of ${built ? 'its plan or another version published from it' : 'its other uploads'}: nothing of it goes to a cloud AI model or out by email. Change them too if the marking was a mistake.`]
  const n = others.filter(x => isLessRestrictive(x.classification, set)).length
  return n ? [`${n} other ${part}${n === 1 ? '' : 's'} of this project keep${n === 1 ? 's' : ''} a lower marking or none. The project as a whole is handled by the strictest one, but a file exported from ${n === 1 ? `that ${part}` : 'one of them'} alone is marked only when you mark it too.`] : []
}
const PATCH_FIELDS = new Set(['id', 'projectType', 'region', 'grossSqft', 'inHistory', 'historyOverride', 'origin', 'progressMode', 'finishMilestoneId', 'requiredFinish', 'version', 'dataDate', 'baselineScheduleId', 'classification', 'versionTyped'])
export const PATCH = api({ permission: 'schedule.write' }, async (req, { auth: ctx }) => {
  const body = await jsonObject(req)
  const s = body.id ? await getScheduleById(String(body.id), ctx.orgId) : undefined
  if (!s) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  // A setting that cannot be changed here is refused, not silently ignored.
  const unknown = Object.keys(body).filter(k => !PATCH_FIELDS.has(k))
  if (unknown.length) return NextResponse.json({ error: `These settings cannot be changed here: ${unknown.slice(0, 5).map(k => k.slice(0, 40)).join(', ')}.`, code: 'unknown_field' }, { status: 400 })
  const typeErr = projectTypeError(body.projectType)
  if (typeErr) return NextResponse.json({ error: typeErr, code: 'invalid_project_type', validTypes: PROJECT_TYPES }, { status: 400 })
  if ('classification' in body && !isClassification(body.classification)) return NextResponse.json({ error: `classification must be one of ${CLASSIFICATIONS.join(', ')}.` }, { status: 400 })
  // Lowering a marking re-opens cloud AI and unmarked exports, so it takes an administrator, not the scheduler alone.
  if ('classification' in body && isLessRestrictive(body.classification, s.classification) && !can(ctx.role, 'org.manage')) {
    await audit({ action: 'schedule.classification_refused', targetType: 'schedule', targetId: s.id, detail: { name: s.name, before: s.classification ?? null, requested: body.classification, reason: 'downgrade_needs_admin' } })
    return NextResponse.json({ error: 'Only an organization admin can lower a security marking (for example CUI to unclassified). Ask an admin to make this change.', code: 'downgrade_needs_admin' }, { status: 403 })
  }
  const classifiedRefusal = 'classification' in body ? classifiedCloudRefusal(body.classification, deploymentKind()) : null
  if (classifiedRefusal) {
    await audit({ action: 'schedule.classification_refused', targetType: 'schedule', targetId: s.id, detail: { name: s.name, requested: 'classified', reason: CLASSIFIED_CLOUD_CODE, deployment: deploymentKind() } })
    return NextResponse.json({ error: classifiedRefusal, code: CLASSIFIED_CLOUD_CODE }, { status: 409 })
  }
  if ('origin' in body && body.origin !== null && !isOrigin(body.origin)) return NextResponse.json({ error: 'origin must be own, third_party or null.' }, { status: 400 })
  let version: string | null = null
  if ('version' in body) {
    version = typeof body.version === 'string' ? body.version.trim().slice(0, 40) : ''
    if (!version) return NextResponse.json({ error: 'version must be a non-empty label (40 characters at most).' }, { status: 400 })
  }
  if ('dataDate' in body) {
    if (body.dataDate !== null && !isDay(body.dataDate)) return NextResponse.json({ error: 'The data date must be a calendar date (YYYY-MM-DD), or null.', code: 'invalid_data_date' }, { status: 400 })
    // P6 and MS Project files state their own: a different one would contradict the file.
    if (s.dataDate && !s.dataDateEntered && s.dataDate.slice(0, 10) !== body.dataDate) return NextResponse.json({ error: `The file states its own data date, ${fmtDate(s.dataDate)}. Upload a file with the right one to change it.`, code: 'data_date_from_file' }, { status: 409 })
    if (s.sourceType === 'generated') return NextResponse.json({ error: 'This schedule was built in RunF9; change its plan instead.', code: 'edit_plan_instead' }, { status: 400 })
  }
  if ('versionTyped' in body && typeof body.versionTyped !== 'boolean') return NextResponse.json({ error: 'versionTyped must be true or false.' }, { status: 400 })
  const warnings: string[] = []
  // Everything is checked before anything is stored, and stored as one: a refused request changes nothing.
  const writes: ((q: Exec) => Promise<void>)[] = [], events: Omit<AuditInput, 'targetType' | 'targetId'>[] = []
  const change = (write: (q: Exec) => Promise<void>, action: string, detail: Record<string, unknown>) => { writes.push(write); events.push({ action, detail: { name: s.name, ...detail } }) }

  if ('dataDate' in body && (s.dataDate?.slice(0, 10) ?? null) !== body.dataDate) {
    change(q => setScheduleDataDate(s.id, ctx.orgId, body.dataDate, q), 'schedule.data_date', { version: s.version, before: s.dataDate ?? null, after: body.dataDate })
    if (s.projectKey && body.dataDate) {
      const order = seriesDataDateWarning((await getScheduleSeries(ctx.orgId, s.projectKey, s.workspaceId ?? null)).filter(x => x.id !== s.id), body.dataDate, s.version)
      if (order) warnings.push(order)
    }
  }
  // Typing "Baseline" on an upload RunF9 labelled so (or that dates from before it was recorded who did) makes it the chosen one.
  const confirmsBaseline = version !== null && version === s.version && isBaselineVersion(version) && s.versionTyped !== true
  if (version !== null && (version !== s.version || confirmsBaseline)) {
    change(q => setScheduleVersion(s.id, ctx.orgId, version!, q), 'schedule.relabel', { before: s.version, after: version, ...(confirmsBaseline ? { confirmed: true } : {}) })
    // Relabeling can make (or stop making) this upload the series Baseline; the next read re-measures variance.
    if (s.projectKey) {
      const series = await getScheduleSeries(ctx.orgId, s.projectKey, s.workspaceId ?? null)
      if (series.some(x => x.id !== s.id && x.version.trim().toLowerCase() === version!.toLowerCase())) warnings.push(`Another upload of this project is also labelled "${version}".`)
    }
  }
  // Nobody or somebody chose this label: decides between the upload labelled Baseline and a P6 baseline in the file.
  if (version === null && typeof body.versionTyped === 'boolean' && body.versionTyped !== s.versionTyped) {
    change(q => (body.versionTyped ? setScheduleVersion(s.id, ctx.orgId, s.version, q) : setScheduleVersionAutomatic(s.id, ctx.orgId, q)), 'schedule.baseline_choice', { version: s.version, before: s.versionTyped ?? null, chosen: body.versionTyped })
  }
  const newMarking = 'classification' in body && body.classification !== (s.classification ?? null) ? body.classification as ScheduleClassification : null
  if (newMarking) {
    change(q => updateScheduleMeta(s.id, ctx.orgId, { classification: newMarking }, q), 'schedule.classification', { before: s.classification ?? null, after: newMarking })
    if (newMarking !== 'unclassified') warnings.push('CUI and classified schedules are never sent to a cloud AI model, every export carries the banner and designation markings, and CSV exports are refused.')
  }
  if ('origin' in body && (body.origin ?? null) !== (s.uploadOrigin ?? null)) {
    change(q => updateScheduleMeta(s.id, ctx.orgId, { uploadOrigin: body.origin ?? null }, q), 'schedule.origin', { before: s.uploadOrigin ?? null, after: body.origin ?? null })
  }
  if (typeof body.inHistory === 'boolean' || typeof body.historyOverride === 'boolean') {
    const requested = typeof body.inHistory === 'boolean' ? body.inHistory : (s.inHistory ?? true)
    const decision = decideHistory({
      requested, override: typeof body.historyOverride === 'boolean' ? body.historyOverride : (s.historyOverride ?? false),
      origin: 'origin' in body ? (body.origin ?? null) : (s.uploadOrigin ?? null), runf9Export: !!s.runf9Export, ...workCounts(await getActivities(s.id)),
    })
    warnings.push(...decision.warnings)
    if (decision.inHistory !== (s.inHistory ?? true) || decision.historyOverride !== !!s.historyOverride) {
      change(async q => { await setScheduleInHistory(s.id, ctx.orgId, decision.inHistory, q); await updateScheduleMeta(s.id, ctx.orgId, { historyOverride: decision.historyOverride }, q) },
        'schedule.history', { before: s.inHistory ?? true, after: decision.inHistory, requested, historyOverride: decision.historyOverride })
    }
  }
  if ((body.progressMode === 'retained' || body.progressMode === 'override') && s.analysis && s.analysis.progressMode !== body.progressMode) {
    // Stored with the choice, then calculated with it below (engine 0 until then).
    const analysis = { ...s.analysis, progressMode: body.progressMode as typeof s.analysis.progressMode, forecastFinish: null, ...((s.analysis.engine ?? 1) > 1 ? { engine: 0 } : {}) }
    change(q => updateScheduleAnalysis(s.id, ctx.orgId, { analysis, projectFinish: s.projectFinish, varianceDays: s.varianceDays, criticalCount: s.criticalCount }, undefined, q),
      'schedule.progress_mode', { before: s.analysis.progressMode, after: body.progressMode, fileProgressMode: s.analysis.fileProgressMode ?? null })
    const w = progressModeWarning(body.progressMode, s.analysis.fileProgressMode)
    if (w) warnings.push(w)
  }
  if ('finishMilestoneId' in body) {
    const raw = body.finishMilestoneId
    if (raw !== null && typeof raw !== 'string') return NextResponse.json({ error: 'finishMilestoneId must be an activity id, an activity code or null' }, { status: 400 })
    let next: string | null = null
    let label: string | null = null
    if (typeof raw === 'string' && raw.trim()) {
      const want = raw.trim().slice(0, 200)
      const acts = await getActivities(s.id)
      const hit = acts.find(a => a.id === want) ?? acts.find(a => a.activityId === want) ?? acts.find(a => a.activityId.toLowerCase() === want.toLowerCase())
      if (!hit || hit.activityType === 'summary' || hit.activityType === 'loe') return NextResponse.json({ error: `No activity "${want}" in this schedule can be the finish milestone.` }, { status: 400 })
      next = hit.activityId || hit.id
      label = `${hit.activityId} ${hit.name}`
    }
    const before = s.finishMilestoneId ?? null
    if (before !== next) {
      change(q => setScheduleFinishMilestone(s.id, ctx.orgId, next, q), 'schedule.finish_milestone', { before, after: next, milestone: label, previousAutomatic: before ? null : s.analysis?.finishMilestone?.code ?? null })
    }
  }
  if ('requiredFinish' in body) {
    // A date typed here wins over the file's own, which stays visible beside it (src/lib/planning/contract-target.ts).
    const raw = body.requiredFinish
    const next = raw === null || raw === '' ? null : typeof raw === 'string' ? raw.trim() : undefined
    if (next === undefined || (next && (!/^(19|20)\d{2}-\d{2}-\d{2}$/.test(next) || !isRealDate(next)))) return NextResponse.json({ error: 'The required date must be a calendar date, or empty to use the one in the file.' }, { status: 400 })
    const before = s.requiredFinish ?? null
    if (before !== next) {
      change(q => setScheduleRequiredFinish(s.id, ctx.orgId, next, q), 'schedule.required_finish', { version: s.version, before, after: next })
    }
  }
  if ('baselineScheduleId' in body) {
    // The earlier upload of this series that variance, BEI, missed tasks, reports and the trend
    // measure against; null returns to the upload labelled Baseline.
    const raw = body.baselineScheduleId
    if (raw !== null && typeof raw !== 'string') return NextResponse.json({ error: 'baselineScheduleId must be the id of an earlier upload of this project, or null.' }, { status: 400 })
    let next: string | null = null
    let chosen: { id: string; version: string; dataDate: string | null } | null = null
    if (typeof raw === 'string' && raw.trim()) {
      const series = s.projectKey ? await getScheduleSeries(ctx.orgId, s.projectKey, s.workspaceId ?? null) : []
      const hit = series.find(x => x.id === raw.trim())
      if (!hit || hit.id === s.id) return NextResponse.json({ error: 'The baseline must be another upload of the same project.', code: 'invalid_baseline' }, { status: 400 })
      if (hit.dataDate && s.dataDate && hit.dataDate > s.dataDate) return NextResponse.json({ error: `${hit.version} has a later data date (${fmtDate(hit.dataDate)}) than this upload, so it cannot be its baseline.`, code: 'invalid_baseline' }, { status: 400 })
      next = hit.id
      chosen = { id: hit.id, version: hit.version, dataDate: hit.dataDate }
    }
    const before = s.baselineScheduleId ?? null
    if (before !== next) {
      change(q => setScheduleBaseline(s.id, ctx.orgId, next, q), 'schedule.baseline', { version: s.version, before, after: next, baseline: chosen, previous: s.analysis?.baseline?.header ?? null })
    }
  }
  if ('projectType' in body || 'region' in body || 'grossSqft' in body) {
    const projectType = typeof body.projectType === 'string' && (PROJECT_TYPES as readonly string[]).includes(body.projectType) ? body.projectType : null
    // Only the tags named in the request change; a blank value clears that tag.
    const profile = {
      ...('projectType' in body ? { projectType } : {}),
      ...('region' in body ? { region: typeof body.region === 'string' && body.region.trim() ? body.region.toUpperCase().slice(0, 12) : null } : {}),
      ...('grossSqft' in body ? { grossSqft: Number(body.grossSqft) || null } : {}),
    }
    change(q => updateScheduleProfile(s.id, ctx.orgId, profile, q), 'schedule.tag', { before: { projectType: s.projectType, region: s.region, grossSqft: s.grossSqft }, after: profile })
  }
  if (writes.length) await withTransaction(async q => { for (const w of writes) await w(q) })
  await appendAudit(events.map(e => ({ ...e, targetType: 'schedule', targetId: s.id })))
  // Read after the change: what the new marking means for the project as a whole.
  if (newMarking && (s.projectKey || s.planId)) warnings.push(...await otherMarkings(s, ctx.orgId, newMarking))
  // The file read again with what was changed: activity dates (the master schedule and later updates read them) and the comparison with the file.
  const force = events.some(e => e.action === 'schedule.data_date') ? 'data_date' : events.some(e => e.action === 'schedule.progress_mode') ? 'progress_mode' : null
  if (force) await rereadSchedule(ctx.orgId, s.id, { force })
  // What the project's newest upload is measured against may have changed: its stored headline is what the lists show.
  if (s.projectKey && ('dataDate' in body || 'progressMode' in body || 'versionTyped' in body || version !== null)) {
    const newest = orderSeries(await getScheduleSeries(ctx.orgId, s.projectKey, s.workspaceId ?? null)).at(-1)
    if (newest && newest.id !== s.id) await loadScheduleData(newest.id, ctx.orgId)
  }
  if ('finishMilestoneId' in body || 'requiredFinish' in body || 'baselineScheduleId' in body || 'dataDate' in body) {
    // Recalculate now so the stored headline (lists, portfolio) reflects the designated milestone.
    const data = await loadScheduleData(s.id, ctx.orgId)
    return NextResponse.json({ schedule: data?.schedule ?? await getScheduleById(s.id, ctx.orgId), analysis: data?.analysis ?? null, warnings })
  }
  return NextResponse.json({ schedule: await getScheduleById(s.id, ctx.orgId), warnings })
})

/**
 * Deletes one upload. When the project's marking rested on it, the uploads that stay take the marking first (deleting
 * is not a way to lower one): `warning` says so, for everyone, admins included.
 */
export const DELETE = api({ permission: 'schedule.write' }, async (req, { auth: ctx }) => {
  const id = req.nextUrl.searchParams.get('id')
  const existing = id ? await getScheduleById(id, ctx.orgId) : undefined
  const marking = existing ? await projectClassification(existing.id, ctx.orgId) : null
  const roles = existing ? await getScheduleRoles(ctx.orgId, registerKey(existing)) : null
  // The uploads measured against this one, whether somebody chose it or its label made it the baseline.
  const series = existing?.projectKey ? orderSeries(await getScheduleSeries(ctx.orgId, existing.projectKey, existing.workspaceId ?? null)) : []
  const measured = series.filter(s => s.id !== id && pickSeriesBaseline({ ...s, baselineScheduleId: s.baselineScheduleId ?? roles?.baselineScheduleId ?? null }, series)?.id === id)
  const kept = !id || !existing ? null : await withTransaction(async q => {
    const carried = await keepMarking(q, ctx.orgId, { schedules: [id] }, deploymentKind() === 'commercial_cloud')
    return await deleteSchedule(id, ctx.orgId, q) ? carried : null
  })
  if (!existing || !kept) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  await audit({ action: 'schedule.delete', targetType: 'schedule', targetId: existing.id, detail: { name: existing.name, version: existing.version, activities: existing.activityCount, marking, ...(kept.marking ? { markingKept: kept } : {}) } })
  const role = roles?.baselineScheduleId === id ? roles.comparisonScheduleId === id ? 'baseline and its comparison schedule' : 'baseline' : roles?.comparisonScheduleId === id ? 'comparison schedule' : null
  const newest = measured.at(-1), now = newest && (await loadScheduleData(newest.id, ctx.orgId).catch(() => null))?.analysis.baseline
  const measuredNote = newest && `${newest.version}${measured.length > 1 ? ` and ${measured.length - 1} other upload${measured.length > 2 ? 's' : ''} of this project were` : ' was'} measured against it. ${!now ? 'Check on the Overview what the project is measured against now.'
    : now.source === 'none' ? `${newest.version} has no baseline now, so its variance is not measured.` : `${newest.version} is now measured against ${now.header.replace(/^Baseline: /, '')}.`}`
  const warning = [carriedMarkingNote(kept, existing.planId ? 'version' : 'upload'), role && `It was kept as the project's ${role}. Choose another upload under "Kept for this project".`, measuredNote].filter(Boolean).join(' ')
  return NextResponse.json({ success: true, ...(warning ? { warning } : {}) })
})
