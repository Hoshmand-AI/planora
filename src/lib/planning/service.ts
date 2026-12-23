import { getOrgHistory, type Activity, type Relationship, type Schedule } from '@/lib/db'
import { applyBaseline, assessFileTargets, baselineFromUpload, resolveBaseline, type ResolvedBaseline } from '@/lib/analysis/baseline'
import { finishPosition, HEADER_NOTE, headerFinishNote, headerFinishWarning } from '@/lib/analysis/finish-position'
import { orderSeries } from '@/lib/analysis/compare'
import { inFlight } from '@/lib/server/in-flight'
import { errorFields, log } from '@/lib/server/log'
import { missingDataDate, NO_DATA_DATE_WARNING } from './data-date'
import { computeFirmHistory, type FirmHistory } from './history'
import { importNotes, NOT_CURRENT_NOTE, rereadNote, withoutStartedStarts } from '@/lib/analysis/recalc-warning'
import type { AnalyzableSchedule, ProjectType } from './types'
import { networkActivityOf, networkLinkOf } from './cpm-input'

/** Firm history for grounding. Reads ONLY the caller's organization. */
export async function loadFirmHistory(orgId: string, projectType?: ProjectType): Promise<FirmHistory | null> {
  const { rows, calendars } = await getOrgHistory(orgId)
  if (!rows.length) return null
  const h = computeFirmHistory(rows, calendars, projectType)
  return Object.keys(h.byCategory).length ? h : { ...h, byCategory: {} }
}

export { contractTarget, FINISH_DATE_CONSTRAINTS, trackedMilestones, type ContractTarget } from './contract-target'
import { contractTarget } from './contract-target'
import { publishedAnswer } from './published'

/**
 * Which network an output is built on. 'submitted' (the default everywhere) is the schedule exactly as
 * the contractor submitted it, recalculated by RunF9; 'scenario' applies the edits made in RunF9
 * (schedule_edits, an override layer) as a named what-if scenario. Status, variance, the portfolio
 * and the stored headline are always as submitted.
 */
export type ScheduleBasis = 'submitted' | 'scenario'

/** The basis a request asks for: ?basis=scenario (or scenario=1); anything else is as submitted. */
export function basisFrom(params: URLSearchParams | Record<string, unknown> | null | undefined): ScheduleBasis {
  if (!params) return 'submitted'
  const get = (k: string) => (params instanceof URLSearchParams ? params.get(k) : params[k])
  const b = get('basis'), sc = get('scenario')
  return b === 'scenario' || sc === '1' || sc === 'true' || sc === true ? 'scenario' : 'submitted'
}

/** The basis in words, for report headers and XLSX provenance: "as submitted" | "with N RunF9 edits". */
export function basisLabel(basis: ScheduleBasis, editsApplied: number): string {
  return basis === 'scenario' && editsApplied > 0 ? `with ${editsApplied} RunF9 edit${editsApplied === 1 ? '' : 's'}` : 'as submitted'
}

/** What a reader must know about the basis (edits exist), else null. */
export function basisWarning(basis: ScheduleBasis, editsApplied: number, who = 'this schedule'): string | null {
  if (!editsApplied) return null
  const n = `${editsApplied} RunF9 edit${editsApplied === 1 ? '' : 's'}`
  return basis === 'scenario'
    ? `Basis: ${who} with ${n} applied (a what-if scenario). These figures are not the schedule as submitted.`
    : `Basis: ${who} as submitted. ${n} ${editsApplied === 1 ? 'is' : 'are'} not applied; choose "With RunF9 edits" to see the scenario.`
}

/**
 * @param resourceCounts resource assignments per source id (P6 task_id) when the source file carries
 *   them (XER TASKRSRC); lets DCMA #10 assess resource loading instead of reporting "no resource data".
 */
export function analyzableFromDb(s: Schedule, activities: Activity[], rels: Relationship[], resourceCounts?: Record<string, number> | null): AnalyzableSchedule {
  return {
    dataDate: s.dataDate,
    projectStart: s.projectStart,
    projectFinish: s.projectFinish,
    mustFinishBy: s.analysis?.mustFinishBy ?? null,
    finishMilestoneId: s.finishMilestoneId ?? null,
    enteredRequired: s.requiredFinish ?? null,
    // DCMA #9: the file's own forecasts before the data date, captured at upload (stored dates are RunF9's).
    fileDates: s.analysis?.recalc?.fileForecastsBeforeDataDate
      ? Object.fromEntries(s.analysis.recalc.fileForecastsBeforeDataDate.map(f => [f.id, { earlyStart: f.earlyStart, earlyFinish: f.earlyFinish }]))
      : null,
    calendars: s.calendars || [],
    defaultCalendarId: s.defaultCalendarId,
    progressMode: s.analysis?.progressMode ?? null,
    options: s.options ?? null,
    links: rels.map(networkLinkOf),
    activities: activities.map(a => ({
      ...networkActivityOf(a), percentComplete: a.percentComplete,
      earlyStart: a.earlyStart, lateStart: a.lateStart, lateFinish: a.lateFinish, baselineStart: a.baselineStart, totalFloat: a.totalFloat,
      ...(resourceCounts ? { resourceCount: (a.sourceId && resourceCounts[a.sourceId]) || 0 } : {}),
    })),
  }
}

/** An upload is "the Baseline" of its series when its version label says so. */
export const isBaselineVersion = (version: string | null | undefined) => /^\s*baseline\s*$/i.test(version || '')
/** The label RunF9 gives a project's first upload when it already has progress, so it is not a baseline. */
export const FIRST_UPLOAD_LABEL = 'First upload'

type SeriesMember = { id: string; version: string; dataDate: string | null; baselineScheduleId?: string | null }
/** Why an upload is the series' baseline: the scheduler chose it, its label says Baseline, or it is only the first one */
export type SeriesBaselineReason = 'designated' | 'labelled' | 'first'

/**
 * The series' baseline upload for `current` (never `current` itself, never dated after it), and why: the
 * earlier upload the scheduler designated (PATCH /api/schedules { baselineScheduleId }), else the
 * upload labelled Baseline, else the first upload RunF9 labelled itself. The upload labelled Baseline
 * has none unless one was designated.
 */
export function chooseSeriesBaseline(current: SeriesMember, series: Schedule[]): { upload: Schedule; reason: SeriesBaselineReason } | null {
  const notLater = (s: Schedule) => s.id !== current.id && (!s.dataDate || !current.dataDate || s.dataDate <= current.dataDate)
  if (current.baselineScheduleId) {
    const chosen = series.find(s => s.id === current.baselineScheduleId && notLater(s))
    if (chosen) return { upload: chosen, reason: 'designated' }
  }
  if (isBaselineVersion(current.version)) return null
  const labelled = series.filter(s => notLater(s) && isBaselineVersion(s.version))
  const upload = labelled.find(s => s.versionTyped) ?? labelled[0]
  if (upload) return { upload, reason: 'labelled' }
  const first = series.find(s => notLater(s) && s.versionTyped === false && s.version === FIRST_UPLOAD_LABEL)
  return first ? { upload: first, reason: 'first' } : null
}
export const pickSeriesBaseline = (current: SeriesMember, series: Schedule[]): Schedule | null => chooseSeriesBaseline(current, series)?.upload ?? null

/**
 * Whether nobody chose this baseline upload. Uploads made before RunF9 recorded who wrote the label have no
 * answer: one that already contained actual dates was an update RunF9 labelled Baseline because it came first.
 */
const isAutomatic = (upload: Schedule, reason: SeriesBaselineReason, progressed: boolean): boolean =>
  reason === 'first' || (reason === 'labelled' && (upload.versionTyped === false || (upload.versionTyped == null && progressed)))

/**
 * Pure: the series' Baseline upload for `current` (see chooseSeriesBaseline) resolved to per-activity
 * baseline dates (baselineFromUpload), with the header every report prints.
 */
export function seriesBaselineFrom(
  current: SeriesMember,
  series: Schedule[],
  activitiesOf: (scheduleId: string) => Activity[],
  /** For a caller that reads only some of its activities: whether the upload had progress, and it stays the baseline when none of them has a date */
  partial?: { progressed: boolean },
): ResolvedBaseline | null {
  const chosen = chooseSeriesBaseline(current, series)
  if (!chosen) return null
  const base = chosen.upload
  // An upload without a data date has no place in the order by data date: seen from it, uploads are numbered as they came in.
  const ordered = current.dataDate ? orderSeries(series) : [...series].sort((x, y) => new Date(x.uploadedAt).getTime() - new Date(y.uploadedAt).getTime())
  const idx = ordered.findIndex(s => s.id === base.id)
  const activities = activitiesOf(base.id)
  const automatic = isAutomatic(base, chosen.reason, partial ? partial.progressed : activities.some(a => a.actualStart || a.actualFinish))
  const resolved = baselineFromUpload(base, activities, { seriesIndex: idx >= 0 ? idx : null, designated: chosen.reason === 'designated', automatic, partial: !!partial })
  return resolved && automatic && chosen.reason === 'labelled' && base.versionTyped == null ? { ...resolved, undecided: true } : resolved
}

/** Loads the series' Baseline upload (firm-scoped) for an upload; null when there is none. */
export async function loadSeriesBaseline(orgId: string, current: SeriesMember & { projectKey?: string | null; workspaceId?: string | null }): Promise<ResolvedBaseline | null> {
  if (!current.projectKey) return null
  const { getScheduleSeries, getActivities } = await import('@/lib/db')
  const series = await getScheduleSeries(orgId, current.projectKey, 'workspaceId' in current ? current.workspaceId ?? null : undefined)
  const base = pickSeriesBaseline(current, series)
  if (!base) return null
  const acts = await getActivities(base.id)
  return seriesBaselineFrom(current, series, id => (id === base.id ? acts : []))
}

/**
 * Load a firm's schedule with activities and logic, filling in dates/float RunF9 had to calculate
 * for files that arrived without them (older uploads are corrected on read).
 * By default the network is the schedule AS SUBMITTED. With { basis: 'scenario' } the edits made in
 * RunF9 (schedule_edits, an override layer) are applied before the recalculation, as a named what-if
 * scenario. Either way `edits` lists the active edits (as they apply to the imported network) so the
 * UI can offer the scenario; only the as-submitted analysis is stored as the schedule's headline.
 *
 * Requests that ask for the same schedule while it is being read share one reading (a page asks several
 * times at once). The key holds the state of everything that is read, looked up for each caller within
 * what that caller may see, so nobody gets an answer older than their own request, or one they may not see.
 */
export async function loadScheduleData(id: string, orgId: string, opts: { basis?: ScheduleBasis } = {}): Promise<ScheduleData | null> {
  const basis: ScheduleBasis = opts.basis === 'scenario' ? 'scenario' : 'submitted'
  // An upload stored by an earlier version (or measured against one) is brought up to date before it is shown. Should
  // that fail, it is still calculated from its stored rows, with a note that says so.
  await import('@/lib/server/reread').then(m => m.ensureCurrent(orgId, id)).catch(e => log('warn', 'upload not brought up to date', { scheduleId: id, ...errorFields(e) }))
  const [{ scheduleReadState }, { currentWorkspaceAccess }] = await Promise.all([import('@/lib/db'), import('@/lib/server/workspace-scope')])
  const [state, access] = await Promise.all([scheduleReadState(id, orgId).catch(() => undefined), currentWorkspaceAccess()])
  if (!state) return readScheduleData(id, orgId, opts)
  const data = await sharedReads(JSON.stringify([orgId, id, basis, state, access, new Date().toISOString().slice(0, 10)]), () => readScheduleData(id, orgId, opts))
  // Each caller gets its own lists and headline, so what one does to them never shows up in another's answer.
  return data && {
    ...data, activities: [...data.activities], fileActivities: [...data.fileActivities], relationships: [...data.relationships], edits: [...data.edits],
    schedule: { ...data.schedule, warnings: [...data.schedule.warnings] }, analysis: { ...data.analysis, statusReasons: [...data.analysis.statusReasons] },
  }
}
export type ScheduleData = NonNullable<Awaited<ReturnType<typeof readScheduleData>>>
const sharedReads = inFlight<ScheduleData | null>()

/** `keep: false` leaves the stored headline as it is: the caller stores the result itself. Uploads are taken as stored (loadScheduleData brings them up to date first). */
export async function readScheduleData(id: string, orgId: string, opts: { basis?: ScheduleBasis; keep?: boolean } = {}) {
  const basis: ScheduleBasis = opts.basis === 'scenario' ? 'scenario' : 'submitted'
  const { getScheduleById, getActivities, getRelationships, getScheduleEdits, getScheduleWbsTree } = await import('@/lib/db')
  const { completeSchedule } = await import('./complete-schedule')
  const { applyScheduleEdits } = await import('./uploaded-edits')
  const schedule = await getScheduleById(id, orgId)
  if (!schedule) return null
  // The commercial cloud does not process a schedule marked classified (marked before this rule, or
  // through a path that skipped it): every view, analysis and export is refused with 409.
  if (schedule.classification === 'classified') {
    const [{ classifiedCloudRefusal, CLASSIFIED_CLOUD_CODE }, { deploymentKind }, { ApiError }] = await Promise.all([import('@/lib/server/classification'), import('@/lib/llm/provider'), import('@/lib/server/api')])
    const refusal = classifiedCloudRefusal('classified', deploymentKind())
    if (refusal) throw new ApiError(409, refusal, CLASSIFIED_CLOUD_CODE)
  }
  const [importedActivities, importedRelationships, seriesBaseline, storedEdits, wbs] = await Promise.all([
    getActivities(id), getRelationships(id), loadSeriesBaseline(orgId, schedule).catch(() => null),
    schedule.sourceType === 'generated' ? Promise.resolve([]) : getScheduleEdits(id, orgId).catch(() => []),
    getScheduleWbsTree(id, orgId),
  ])
  const activeEdits = storedEdits.filter(e => !e.revertedAt)
  const edited = applyScheduleEdits(importedActivities, importedRelationships, activeEdits)
  const editsApplied = edited.applied.filter(e => e.status === 'applied').length
  const useEdits = basis === 'scenario' && activeEdits.length > 0
  const rawActivities = useEdits ? edited.activities : importedActivities
  // The one baseline every view, report, DCMA check and trend measures against (baseline.ts).
  const baseline = resolveBaseline({ activities: rawActivities, seriesBaseline, meta: schedule.baselineMeta ?? null, sourceType: schedule.sourceType })
  const relationships = useEdits ? edited.relationships : importedRelationships
  const prior = schedule.analysis ?? null
  // Built in RunF9: the plan gives the location and size below, and the required date where the schedule was published without it.
  const plan = schedule.planId ? await (await import('@/lib/db')).getPlan(schedule.planId, orgId) : null
  const planRequired = schedule.planId ? publishedAnswer(schedule, plan) : undefined
  const mustFinishBy = prior?.mustFinishBy ?? planRequired ?? null
  // Older uploads stored the file's header finish as projectFinish; keep it as the reported finish.
  const reportedFinish = prior ? prior.reportedFinish : schedule.projectFinish
  const done = completeSchedule({
    activities: rawActivities, relationships, calendars: schedule.calendars, defaultCalendarId: schedule.defaultCalendarId,
    projectStart: schedule.projectStart, projectFinish: reportedFinish ?? (schedule.sourceType === 'generated' ? null : mustFinishBy), dataDate: schedule.dataDate,
    mustFinishBy, progressMode: prior?.progressMode ?? 'retained', options: schedule.options ?? null,
  })
  const { ANALYSIS_ENGINE, analyzeSchedule, currentDifferences } = await import('@/lib/analysis/schedule-analysis')
  // Activities with the resolved baseline's dates (the file's own targets stay in fileActivities for exports).
  const fileActivities = done.activities
  const activities = applyBaseline(fileActivities, baseline)
  const analysis = analyzeSchedule({
    activities, links: relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm,
    reportedFinish, mustFinishBy, fileValues: done.fileValues ?? null, today: new Date().toISOString().slice(0, 10),
    dataDate: schedule.dataDate, finishMilestoneId: schedule.finishMilestoneId ?? null, enteredRequired: schedule.requiredFinish ?? null, baseline,
    calendars: schedule.calendars, defaultCalendarId: schedule.defaultCalendarId, fileProgressMode: prior?.fileProgressMode ?? null,
  })
  // After the first upload the stored dates are RunF9's own recalculation, so a fresh comparison
  // would compare RunF9 with itself; the upload-time comparison with the file stays authoritative.
  if (prior) {
    const kept = withoutStartedStarts(prior.recalc, new Set(importedActivities.filter(a => a.actualStart).map(a => a.activityId)))
    // RunF9's side of it is what RunF9 calculates now, for the schedule as submitted.
    analysis.recalc = (basis === 'submitted' ? currentDifferences(kept, fileActivities, done.cpm, schedule.calendars, schedule.defaultCalendarId) : kept) ?? analysis.recalc
  }
  // Which version stored the upload is not changed by reading it (src/lib/server/reread.ts does that).
  analysis.engine = prior?.engine
  if (prior?.reread) analysis.reread = prior.reread
  if (planRequired !== undefined) analysis.planRequired = planRequired
  const criticalCount = activities.filter(a => a.isCritical).length
  // An upload from before uploads were saved in one step can be missing activities or links: never keep a finish
  // calculated from part of a schedule, and say what to do about one that has nothing.
  const complete = importedActivities.length === schedule.activityCount && importedRelationships.length === schedule.relationshipCount
  const unfinished = !complete && !importedActivities.length ? 'This upload did not finish, so it has no activities. Delete it and upload the file again.' : null
  if (unfinished) analysis.statusReasons = [unfinished]
  // Only the as-submitted analysis is the schedule's stored headline (lists, portfolio, dashboard status).
  if (opts.keep !== false && basis === 'submitted' && complete && (!prior || prior.planRequired !== analysis.planRequired || prior.forecastFinish !== analysis.forecastFinish || prior.varianceDays !== analysis.varianceDays || prior.status !== analysis.status
    || prior.finishMilestone?.code !== analysis.finishMilestone?.code || prior.varianceBasis !== analysis.varianceBasis || (prior.statusReasons ?? []).join('\n') !== analysis.statusReasons.join('\n')
    || prior.baseline?.header !== analysis.baseline?.header || (prior.enteredRequired ?? null) !== (analysis.enteredRequired ?? null) || prior.lastActivity?.code !== analysis.lastActivity?.code)) {
    const { updateScheduleAnalysis } = await import('@/lib/db')
    await updateScheduleAnalysis(schedule.id, orgId, { analysis, projectFinish: analysis.forecastFinish, varianceDays: analysis.varianceDays, criticalCount }, schedule).catch(() => {})
  }
  // The finish in the note about the file's header moves with a data date, an edit of the milestone, or progress mode.
  const headerNote = headerFinishNote(finishPosition(analysis), analysis.reportedFinish)
  const stored = schedule.warnings.flatMap(w => (w.startsWith(NO_DATA_DATE_WARNING) ? [] : HEADER_NOTE.test(w) ? (headerNote ? [headerFinishWarning(headerNote)] : []) : [w]))
  const warnings = importNotes(stored, done.note, !!prior, analysis.recalc)
  // Stored by an earlier version and not read again from its file: what the dates rest on.
  const old = (analysis.engine ?? 1) < ANALYSIS_ENGINE ? NOT_CURRENT_NOTE : rereadNote(analysis, schedule.sourceType)
  if (old) warnings.unshift(old)
  if (missingDataDate(schedule.dataDate, importedActivities)) warnings.unshift(NO_DATA_DATE_WARNING)
  if (unfinished) warnings.unshift(unfinished)
  const bw = basisWarning(basis, editsApplied)
  if (bw) warnings.unshift(bw)
  // Location and size for the overview: from the plan interview when this schedule was built in RunF9.
  let extra: { city?: string | null; state?: string | null; sqft?: number | null; type?: string | null; valueMusd?: number | null } = {}
  if (schedule.planId) {
    const v = (k: string) => (plan?.answers[k]?.status === 'known' ? plan.answers[k].value : undefined)
    extra = { city: (v('project.city') as string) ?? null, state: (v('project.state') as string) ?? null, sqft: (v('project.gross_sqft') as number) ?? null, type: (v('project.type') as string) ?? null, valueMusd: Number(v('project.value_musd')) || null }
  }
  const { projectBrief } = await import('@/lib/analysis/brief')
  const completedSchedule = { ...schedule, projectStart: done.projectStart, projectFinish: analysis.forecastFinish, varianceDays: analysis.varianceDays, criticalCount, warnings, analysis }
  return {
    /** Every activity and link the upload had is there (false: it was stored only in part) */
    complete,
    /** Whether the file's own target dates may serve as a baseline, as judged at import */
    fileTargets: schedule.baselineMeta?.fileTargets ?? assessFileTargets(importedActivities, null, schedule.sourceType),
    brief: projectBrief(completedSchedule, activities, extra),
    schedule: completedSchedule,
    /** Activities with baseline dates from the resolved baseline (every analysis surface uses these) */
    activities,
    /** The same activities with the file's own baseline (P6 target) dates, for exports of the file */
    fileActivities,
    /** The baseline every surface measures against, with its per-activity dates */
    baseline,
    /** Two baselines, and nobody on record to have chosen between them (seriesBaselineFrom, `undecided`): the Overview asks once */
    baselineChoice: seriesBaseline?.undecided && baseline.source === 'p6_embedded'
      ? { upload: { id: seriesBaseline.scheduleId!, label: seriesBaseline.label ?? 'Baseline', uploadedAt: seriesBaseline.uploadedAt, dataDate: seriesBaseline.dataDate }, embedded: { name: baseline.label ?? '', dataDate: baseline.dataDate } } : null,
    relationships,
    /** The file's WBS (activities name their node in wbsId); no nodes for spreadsheets and older uploads */
    wbs,
    hasLogic: done.hasLogic,
    analysis,
    cpm: done.cpm,
    /** 'submitted' (the file as submitted) or 'scenario' (with the RunF9 edits applied) */
    basis,
    /** Forecast finish of the schedule as submitted (the stored headline when the scenario was loaded) */
    submittedForecastFinish: basis === 'submitted' ? analysis.forecastFinish : prior?.forecastFinish ?? null,
    /** The as-submitted analysis (the stored one when the scenario was loaded): what the edits are measured against */
    submittedAnalysis: basis === 'submitted' ? analysis : prior,
    /** Edits that apply to the imported network: the scenario's size, whichever basis was loaded */
    editsApplied,
    /** Active edits made in RunF9, in order, as they apply to the imported network (with before/after) */
    edits: edited.applied,
    /** Reverted edits, kept for the record */
    revertedEdits: storedEdits.filter(e => e.revertedAt),
    /** Activities the loaded network has edited (empty as submitted) */
    editedActivityIds: useEdits ? edited.editedActivityIds : [],
    /** Activities the scenario edits, whichever basis was loaded */
    scenarioActivityIds: edited.editedActivityIds,
    /** The network as imported, before any edit (to check a revert with revertLoopError) */
    imported: { activities: importedActivities, relationships: importedRelationships },
  }
}

/** The network of loaded schedule data (as loaded: submitted or scenario) and its contract target, for what-if recalculation. */
export function networkOf(data: ScheduleData) {
  return {
    activities: data.activities, relationships: data.relationships, calendars: data.schedule.calendars, defaultCalendarId: data.schedule.defaultCalendarId,
    projectStart: data.schedule.projectStart, dataDate: data.schedule.dataDate, mustFinishBy: data.analysis.mustFinishBy ?? null, progressMode: data.analysis.progressMode ?? 'retained', options: data.schedule.options ?? null,
    contract: contractTarget(data.analysis),
  }
}

/**
 * The trend of a series is measured against ONE baseline: the one `anchorId`'s upload resolves to
 * (when that is a Baseline upload or an embedded P6 baseline). Every update on or after that
 * baseline's data date gets its per-activity baseline dates from it, so BEI and missed tasks in the
 * trend use the same baseline as the anchor's headline, tables and DCMA checks.
 */
export function remeasureSeries<T extends { schedule: { id: string; dataDate: string | null }; activities: Activity[]; baseline: ResolvedBaseline }>(updates: T[], anchorId: string): T[] {
  const anchor = updates.find(u => u.schedule.id === anchorId)?.baseline
  if (!anchor || (anchor.source !== 'baseline_upload' && anchor.source !== 'p6_embedded')) return updates
  return updates.map(u => {
    if (u.baseline.scheduleId === anchor.scheduleId && u.baseline.source === anchor.source && u.baseline.header === anchor.header) return u
    if (anchor.dataDate && u.schedule.dataDate && u.schedule.dataDate < anchor.dataDate) return u
    return { ...u, activities: applyBaseline(u.activities, anchor), baseline: anchor }
  })
}

/** Most updates a windows analysis loads (each is recalculated several times). */
export const MAX_WINDOW_UPDATES = 36

/**
 * The update series of `schedule` (same project key, org-scoped), ordered by data date, each loaded
 * and recalculated; capped at the latest MAX_WINDOW_UPDATES uploads. A schedule outside a series
 * returns just itself.
 */
export async function loadSeriesUpdates(orgId: string, schedule: { id: string; projectKey?: string | null; workspaceId?: string | null }, opts: { basis?: ScheduleBasis } = {}) {
  const { getScheduleSeries, getScheduleById } = await import('@/lib/db')
  const series = orderSeries(schedule.projectKey ? await getScheduleSeries(orgId, schedule.projectKey, 'workspaceId' in schedule ? schedule.workspaceId ?? null : undefined) : [await getScheduleById(schedule.id, orgId)].filter((s): s is Schedule => !!s))
  const truncated = series.length > MAX_WINDOW_UPDATES
  const picked = series.slice(-MAX_WINDOW_UPDATES)
  const loaded = []
  for (const s of picked) {
    const d = await loadScheduleData(s.id, orgId, opts)
    if (d) loaded.push(d)
  }
  return { updates: remeasureSeries(loaded, schedule.id), truncated, total: series.length }
}
