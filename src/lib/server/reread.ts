// Uploads stored by an earlier version of RunF9 are brought up to date from their own original file, once each.
//
// An upload is stored with the number of the reading and calculation that made it (ANALYSIS_ENGINE). When that is older
// than the current one, its kept original is parsed again and the upload is replaced IN PLACE: same schedule id, label,
// upload time, roles, marking, edits, reviews, risk inputs, delay events, milestone and required date; its activities keep
// their ids. Where the original cannot be used, the stored rows are kept and recalculated, and the note beside the forecast
// says so (rereadNote). Saved time impact runs and reviews are records of their day and are never touched.
//
// There is no background worker. Opening an upload brings it up to date first (loadScheduleData), with the upload it is
// measured against before it; the lists mark the others as updating, and the browser asks for them a project at a time
// (POST /api/schedules/refresh). Two servers may do the same work at once: only the first one's result is saved.

import { applyBaseline, resolveBaseline } from '@/lib/analysis/baseline'
import { finishPosition, headerFinishNote, headerFinishWarning } from '@/lib/analysis/finish-position'
import { schedulePercentComplete } from '@/lib/analysis/progress'
import { recalcWarning } from '@/lib/analysis/recalc-warning'
import { ANALYSIS_ENGINE, analyzeSchedule, type KeptReason, type ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import {
  createRelationships, getActivities, getScheduleById, getScheduleFile, getScheduleSeries, initSchema, query, replaceActivities, saveScheduleWbs, withTransaction, writeActivityDates,
  type Activity, type Exec, type Schedule,
} from '@/lib/db'
import { deploymentKind } from '@/lib/llm/provider'
import { parseScheduleFile } from '@/lib/parsers'
import { emptyReport } from '@/lib/parsers/exceptions'
import { NO_DATA_DATE_ALERT } from '@/lib/parsers/excel-parser'
import { alignMspIds } from '@/lib/parsers/msp-identity'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { missingDataDate, NO_DATA_DATE_WARNING } from '@/lib/planning/data-date'
import { loadSeriesBaseline, pickSeriesBaseline, readScheduleData } from '@/lib/planning/service'
import { fmtDate } from '@/lib/format'
import { auditQuietly } from './audit'
import { classifiedCloudRefusal } from './classification'
import { inFlight } from './in-flight'
import { errorFields, log } from './log'
import { registerKey } from './register'
import { lockProject, turnKey } from './schedule-import'
import { readParsed } from './schedule-reading'
import { LOW_MATCH, projectShare } from './upload-series'
import { currentWorkspaceAccess, workspaceClause } from './workspace-scope'

/** Stored by an earlier version and not brought up to date yet: its dates and status are not to be shown. */
export const needsReading = (s: { analysis?: Pick<ScheduleAnalysis, 'engine'> | null }): boolean => (s.analysis?.engine ?? 1) < ANALYSIS_ENGINE
/** The same, for one this server may bring up to date (the commercial cloud does not process what is marked classified). */
export const canRefresh = (s: Pick<Schedule, 'analysis' | 'classification'>): boolean => needsReading(s) && !classifiedCloudRefusal(s.classification, deploymentKind())
/** Stored by an earlier version, and never brought up to date on this server: its old dates stay hidden, and it is not "updating". */
export const notProcessedHere = (s: Pick<Schedule, 'analysis' | 'classification'>): boolean => needsReading(s) && !canRefresh(s)

/** 'file': read again from the original; 'stored': its stored rows were recalculated; 'current': nothing to do; null: not found, or not processed here */
export type RereadOutcome = 'file' | 'stored' | 'current' | null
export interface RereadOptions {
  /** Read it again although it is up to date, and why */
  force?: 'uploaded_again' | 'data_date' | 'progress_mode' | 'asked' | /** Somebody chose the new reading although it has fewer activities */ 'accepted'
  /** The original, when the caller holds the same bytes (else the kept one is used) */
  file?: { fileName: string; content: Buffer }
}

const running = inFlight<RereadOutcome>()
export const rereadSchedule = (orgId: string, id: string, o: RereadOptions = {}): Promise<RereadOutcome> =>
  running(JSON.stringify([orgId, id, o.force ?? null]), () => reread(orgId, id, o))

/** The upload changed while it was being read again. */
class Changed extends Error {}

async function reread(orgId: string, id: string, o: RereadOptions): Promise<RereadOutcome> {
  await initSchema()
  for (let attempt = 1; ; attempt++) {
    const before = await rowState(query, id, orgId)
    const s = await getScheduleById(id, orgId)
    if (!s || !before || classifiedCloudRefusal(s.classification, deploymentKind())) return null
    if (!o.force && !needsReading(s)) return 'current'
    try {
      const read = await fromOriginal(orgId, s, o, before)
      if ('saved' in read) { await record(orgId, s, o, read.saved, read.counts); return 'file' }
      await record(orgId, s, o, await fromStored(orgId, s, o, read, before), { ...read })
      return 'stored'
    } catch (e) {
      if (!(e instanceof Changed) || attempt >= 5) throw e
      await new Promise(r => setTimeout(r, 50 + Math.random() * 200))
    }
  }
}

/** Changes whenever the upload's row or an activity of it does. */
async function rowState(q: Exec, id: string, orgId: string, lock = ''): Promise<string | null> {
  const s = await q(`SELECT xmin::text AS v FROM schedules WHERE id=$1 AND org_id=$2${lock}`, [id, orgId])
  if (!s.rows[0]) return null
  const a = await q('SELECT COUNT(*)::int AS n, MAX(a.xmin::text::bigint)::text AS v FROM activities a JOIN schedules s ON s.id=a.schedule_id WHERE s.org_id=$2 AND a.schedule_id=$1', [id, orgId])
  return `${s.rows[0].v}/${a.rows[0].n}/${a.rows[0].v}`
}

/** Saves under the project's lock (as uploads are), and only over the state that was read: whoever comes second starts again. */
async function save(orgId: string, s: Schedule, before: string, sha256: string, write: (q: Exec) => Promise<void>): Promise<void> {
  await withTransaction(async q => {
    await lockProject(q, orgId, turnKey(s.projectKey ?? null, sha256))
    if (await rowState(q, s.id, orgId, ' FOR UPDATE') !== before) throw new Changed()
    await write(q)
  })
}

interface Saved { forecastFinish: string | null; varianceDays: number | null; status: string }
const savedOf = (a: ScheduleAnalysis): Saved => ({ forecastFinish: a.forecastFinish, varianceDays: a.varianceDays, status: a.status })
async function record(orgId: string, s: Schedule, o: RereadOptions, after: Saved, more: Record<string, unknown>) {
  await auditQuietly({
    action: 'schedule.reread', orgId, targetType: 'schedule', targetId: s.id,
    // Bringing an upload up to date is RunF9's own doing, whoever happened to open it first.
    ...(o.force ? {} : { actor: { id: null, email: 'system' } }),
    detail: { name: s.name, version: s.version, why: o.force ?? 'new_version', engine: { before: s.analysis?.engine ?? null, after: ANALYSIS_ENGINE }, before: s.analysis ? savedOf(s.analysis) : null, after, ...more },
  })
}

/* ─── From the original file ────────────────────────── */

/** Why the stored rows stay; with 'fewer', how many activities the file gives now. */
interface Kept { kept: KeptReason; found?: number }

/** Import notes about how the upload came in, not about what the file says: they stay. */
const CONTEXT_NOTE = /^(Tags carried over from earlier uploads|Added as an update of |This file is a RunF9 export re-imported|Third-party schedules do not calibrate|This schedule is not as-built|Out of order: |This file's data date, |"[^"]*" in this series has the same data date|Rows were renumbered in MS Project)/

async function fromOriginal(orgId: string, s: Schedule, o: RereadOptions, before: string): Promise<Kept | { saved: Saved; counts: Record<string, unknown> }> {
  if (s.sourceType === 'generated') return { kept: 'built' }
  let file: { fileName: string; content: Buffer; sha256?: string } | undefined = o.file
  if (!file) {
    try { file = await getScheduleFile(s.id, orgId) } catch (e) { log('warn', 'kept original not available', { scheduleId: s.id, ...errorFields(e) }); return { kept: 'unreachable' } }
  }
  if (!file?.content?.length) return { kept: 'no_original' }
  const stored = await getActivities(s.id)
  let parsed: ParsedSchedule
  try { parsed = await parseSame(file, s, stored) } catch (e) { log('warn', 'kept original not read again', { scheduleId: s.id, error: (e as Error).message }); return { kept: 'unreadable' } }
  if (parsed.sourceType === 'ms_xml') alignMspIds(stored, parsed.activities, parsed.rowIds && new Set(parsed.rowIds))
  // A file with one project is that schedule however differently it reads now (an early version stored a whole PDF as one row).
  if ((parsed.projectsInFile?.length ?? 0) > 1 && stored.length && projectShare(stored, parsed.activities) < LOW_MATCH) return { kept: 'other_schedule' }
  if (o.force !== 'accepted' && parsed.activities.length < Math.max(stored.length, s.activityCount)) return { kept: 'fewer', found: parsed.activities.length }

  const { rowOf, gone, codesGone } = matchRows(stored, parsed.activities)
  if ((gone.length || codesGone.length) && await inUse(orgId, s, gone.map(a => a.id), codesGone)) return { kept: 'in_use' }
  const idOf = (id: string) => rowOf.get(id)?.id ?? id
  parsed.activities.forEach(a => { a.id = idOf(a.id) })
  parsed.relationships.forEach(r => { r.predecessorId = idOf(r.predecessorId); r.successorId = idOf(r.successorId) })
  if (parsed.fileTimes) parsed.fileTimes = Object.fromEntries(Object.entries(parsed.fileTimes).map(([id, t]) => [idOf(id), t]))

  parsed.warnings = parsed.warnings.filter(w => !w.startsWith(NO_DATA_DATE_ALERT))
  const undated = !parsed.dataDate
  if (s.dataDateEntered && s.dataDate && parsed.dataDate && parsed.dataDate.slice(0, 10) !== s.dataDate.slice(0, 10)) parsed.warnings.unshift(`The file states its own data date, ${fmtDate(parsed.dataDate)}, so the one entered (${fmtDate(s.dataDate)}) was not used.`)
  if (undated) parsed.dataDate = s.dataDate
  // A mode other than the file's was somebody's choice.
  const mode = s.analysis && s.analysis.progressMode !== (s.analysis.fileProgressMode ?? 'retained') ? s.analysis.progressMode : null
  const { warnings, baselineMeta, options, reportedFinish, completed } = readParsed(parsed, { projectType: s.projectType, progressMode: mode })
  // A category somebody corrected stays corrected.
  const corrected = new Set((await query(`SELECT detail->>'activityId' AS id FROM audit_events WHERE org_id=$1 AND target_id=$2 AND action='schedule.activity_category'`, [orgId, s.id])).rows.map(r => String(r.id)))
  if (corrected.size) { const was = new Map(stored.map(a => [a.id, a.category])); parsed.activities.forEach(a => { if (corrected.has(a.id)) a.category = was.get(a.id) ?? a.category }) }

  const seriesBaseline = await loadSeriesBaseline(orgId, { ...s, dataDate: parsed.dataDate })
  const baseline = resolveBaseline({ activities: parsed.activities, seriesBaseline, meta: baselineMeta, sourceType: parsed.sourceType })
  const analysis: ScheduleAnalysis = {
    ...analyzeSchedule({
      activities: applyBaseline(parsed.activities, baseline), links: parsed.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: completed.cpm,
      reportedFinish, mustFinishBy: parsed.mustFinishBy ?? null, fileValues: completed.fileValues, today: new Date().toISOString().slice(0, 10),
      dataDate: parsed.dataDate, finishMilestoneId: s.finishMilestoneId ?? null, enteredRequired: s.requiredFinish ?? null, baseline,
      calendars: parsed.calendars, defaultCalendarId: parsed.defaultCalendarId, fileProgressMode: parsed.progressMode ?? null,
    }),
    reread: { at: new Date().toISOString(), from: 'file' },
  }
  const differences = recalcWarning(analysis.recalc)
  if (differences) warnings.unshift(differences)
  const header = headerFinishNote(finishPosition(analysis), reportedFinish)
  if (header) warnings.unshift(headerFinishWarning(header))
  if (missingDataDate(parsed.dataDate, parsed.activities)) warnings.unshift(NO_DATA_DATE_WARNING)
  if (parsed.incomplete) warnings.unshift(...warnings.splice(warnings.findIndex(w => w.startsWith('This XER is cut off')), 1))
  warnings.push(...s.warnings.filter(w => CONTEXT_NOTE.test(w) && !warnings.includes(w)))

  await save(orgId, s, before, file.sha256 ?? s.id, async q => {
    await replaceActivities(s.id, orgId, parsed.activities, q)
    await q('DELETE FROM relationships r USING schedules s WHERE s.id=r.schedule_id AND s.org_id=$2 AND r.schedule_id=$1', [s.id, orgId])
    await createRelationships(parsed.relationships, q)
    if (parsed.wbsNodes?.length || parsed.wbsProject) await saveScheduleWbs(s.id, orgId, parsed.wbsNodes ?? [], q, parsed.wbsProject)
    else await q('DELETE FROM schedule_wbs WHERE schedule_id=$1 AND org_id=$2', [s.id, orgId])
    await q(`UPDATE schedules SET activity_count=$3, relationship_count=$4, project_start=$5, project_finish=$6, data_date=$7, data_date_entered=$8, variance_days=$9, critical_count=$10, percent_complete=$11,
      calendars=$12, default_calendar_id=$13, warnings=$14, analysis=$15, schedule_options=$16, baseline_meta=$17, import_exceptions=$18 WHERE id=$1 AND org_id=$2`,
    [s.id, orgId, parsed.activities.length, parsed.relationships.length, parsed.projectStart, analysis.forecastFinish, parsed.dataDate, undated && !!s.dataDateEntered, analysis.varianceDays,
      parsed.activities.filter(a => a.isCritical).length, schedulePercentComplete(parsed.activities), JSON.stringify(parsed.calendars), parsed.defaultCalendarId, JSON.stringify(warnings), JSON.stringify(analysis),
      options ? JSON.stringify(options) : null, JSON.stringify({ ...baselineMeta, ...(s.projectCode ? { projectCode: s.projectCode } : {}) }), JSON.stringify(parsed.exceptions ?? emptyReport('import', parsed.sourceType))])
  })
  return { saved: savedOf(analysis), counts: { activities: { before: s.activityCount, after: parsed.activities.length, removed: gone.length }, relationships: { before: s.relationshipCount, after: parsed.relationships.length } } }
}

const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').trim() === (b ?? '').trim()

/** The file as it was imported: of a P6 file with several projects, the one whose activities are stored. */
async function parseSame(file: { fileName: string; content: Buffer }, s: Schedule, stored: Activity[]): Promise<ParsedSchedule> {
  // Whether to import a cut-off file was answered when it was uploaded.
  const parse = (projectId: string | null) => parseScheduleFile(file.fileName, file.content, s.id, { projectId, allowIncomplete: true })
  const first = await parse(null)
  const others = stored.length ? (first.projectsInFile ?? []).filter(p => !p.imported) : []
  if (!others.length) return first
  // Without P6's ids in the stored rows, copies of a project differ in their data date at most.
  const ids = stored.some(a => a.sourceId), day = s.dataDateEntered ? null : s.dataDate?.slice(0, 10)
  const score = (p: ParsedSchedule) => projectShare(stored, p.activities) + (!ids && day && p.dataDate?.slice(0, 10) === day ? 1 : 0)
  let best = first, most = score(first)
  // The likeliest first: each one is a reading of the whole file.
  const off = (p: typeof others[number]) => (p.baseline ? 1e9 : 0) + Math.abs(p.activityCount - stored.length)
  for (const p of others.sort((a, b) => off(a) - off(b))) {
    if (most >= (ids || !day ? 1 : 2)) break
    const next = await parse(p.id).catch(() => null), n = next ? score(next) : 0
    if (next && n > most) { best = next; most = n }
  }
  return best
}

/**
 * Which stored row each activity of the file is: by code and name, then the source system's own id and name, then both
 * without the name, then a name only one activity has, then either of the two alone. (A sheet without activity IDs is numbered by RunF9, and another version may number it differently:
 * the name comes first, so an edit never moves to a neighbour.)
 */
export function matchRows(stored: Pick<Activity, 'id' | 'activityId' | 'sourceId' | 'name'>[], file: Pick<Activity, 'id' | 'activityId' | 'sourceId' | 'name'>[]) {
  type Row = typeof stored[number]
  const rowOf = new Map<string, Row>(), used = new Set<string>()
  // A sheet's row code is not a second identity.
  const src = (a: Row) => (a.sourceId && a.sourceId !== a.activityId ? a.sourceId : null)
  const count = (rows: Row[]) => rows.reduce((m, r) => m.set(r.name.trim(), (m.get(r.name.trim()) ?? 0) + 1), new Map<string, number>())
  const inStored = count(stored), inFile = count(file), unique = (n: string) => !!n && inStored.get(n) === 1 && inFile.get(n) === 1
  for (const key of [
    (a: Row) => a.activityId && src(a) && [a.activityId, src(a), a.name.trim()], (a: Row) => a.activityId && [a.activityId, a.name.trim()],
    (a: Row) => src(a) && [src(a), a.name.trim()], (a: Row) => a.activityId && src(a) && [a.activityId, src(a)],
    (a: Row) => unique(a.name.trim()) && [a.name.trim()], (a: Row) => a.activityId && [a.activityId], (a: Row) => src(a) && [src(a)],
  ]) {
    const at = new Map<string, Row[]>()
    for (const r of stored) { const k = !used.has(r.id) && key(r); if (k) { const j = JSON.stringify(k); at.set(j, [...(at.get(j) ?? []), r]) } }
    for (const a of file) {
      const k = !rowOf.has(a.id) && key(a), row = k ? at.get(JSON.stringify(k))?.shift() : undefined
      if (row) { rowOf.set(a.id, row); used.add(row.id) }
    }
  }
  const kept = new Set(file.filter(a => rowOf.has(a.id) && same(rowOf.get(a.id)!.activityId, a.activityId)).map(a => a.activityId.trim()))
  return { rowOf, gone: stored.filter(r => !used.has(r.id)), /** Codes that no longer name the activity they named */ codesGone: [...new Set(stored.map(r => (r.activityId ?? '').trim()).filter(c => c && !kept.has(c)))] }
}

/** Whether anything a person made in RunF9 points at these activities (row ids, or codes): edits, risk inputs, delay events, the milestone, master schedules, the register, site captures. */
async function inUse(orgId: string, s: Schedule, ids: string[], codes: string[]): Promise<boolean> {
  if (s.finishMilestoneId && [...ids, ...codes].some(x => x.toLowerCase() === s.finishMilestoneId!.toLowerCase())) return true
  const key = registerKey(s)
  const res = await query(`SELECT change::text AS t FROM schedule_edits WHERE org_id=$1 AND schedule_id=$2 AND reverted_at IS NULL
    UNION ALL SELECT concat(ranges::text, events::text, commitments::text) FROM schedule_risk_inputs WHERE org_id=$1 AND schedule_id=$2
    UNION ALL SELECT fragnet::text FROM delay_events WHERE org_id=$1 AND schedule_id=$2
    UNION ALL SELECT mapping::text FROM program_projects WHERE org_id=$1 AND project_key=$3
    UNION ALL SELECT activity_codes::text FROM project_items WHERE org_id=$1 AND project_key=$3
    UNION ALL SELECT activity_codes::text FROM site_captures WHERE org_id=$1 AND project_key=$3`, [orgId, s.id, key])
  const text = res.rows.map(r => String(r.t ?? '')).join('\n')
  return [...ids, ...codes].some(x => text.includes(JSON.stringify(x)))
}

/* ─── From the stored rows ──────────────────────────── */

/** The original cannot be used: what is stored is calculated once more, and says so when an earlier version stored it. */
async function fromStored(orgId: string, s: Schedule, o: RereadOptions, { kept: reason, found }: Kept, before: string): Promise<Saved> {
  const data = await readScheduleData(s.id, orgId, { keep: false })
  if (!data) throw new Changed()
  const was = s.analysis ?? null
  // A plan has no file to go back to: that is only worth saying when its numbers moved.
  const moved = !was || was.forecastFinish !== data.analysis.forecastFinish || was.minFloat !== data.analysis.minFloat || was.varianceDays !== data.analysis.varianceDays
  const say = ((was?.engine !== 0 && needsReading(s)) || was?.reread?.from === 'stored' || o.force === 'uploaded_again') && (reason !== 'built' || moved)
  const note = say ? { reread: { at: new Date().toISOString(), from: 'stored' as const, reason: data.complete ? reason : 'incomplete' as const, ...(found ? { found } : {}), ...(reason === 'built' && was ? { finishMoved: was.forecastFinish !== data.analysis.forecastFinish } : {}) } } : {}
  // Part of a schedule (from before uploads were saved in one step) gives no finish: its stored numbers stay as they are.
  const analysis: ScheduleAnalysis = { ...(data.complete || !was ? data.analysis : was), engine: ANALYSIS_ENGINE, ...note }
  await save(orgId, s, before, s.id, async q => {
    if (!data.complete) { await q('UPDATE schedules SET analysis=$3 WHERE id=$1 AND org_id=$2', [s.id, orgId, JSON.stringify(analysis)]); return }
    await writeActivityDates(s.id, orgId, data.fileActivities, q)
    // What the file's own target dates were judged to be is kept from before its dates are replaced.
    const meta = s.baselineMeta?.fileTargets ? s.baselineMeta : { ...s.baselineMeta, fileTargets: data.fileTargets }
    await q('UPDATE schedules SET analysis=$3, project_finish=$4, variance_days=$5, critical_count=$6, baseline_meta=$7 WHERE id=$1 AND org_id=$2',
      [s.id, orgId, JSON.stringify(analysis), analysis.forecastFinish, analysis.varianceDays, data.fileActivities.filter(a => a.isCritical).length, JSON.stringify(meta)])
  })
  return savedOf(analysis)
}

/* ─── What to bring up to date ──────────────────────── */

/** The visible uploads an earlier version stored: this one's project, or the whole organization. */
async function outdated(orgId: string, ofProjectOf?: string): Promise<Set<string>> {
  await initSchema()
  const ws = workspaceClause(await currentWorkspaceAccess(), 's.workspace_id', ofProjectOf ? 4 : 3)
  const res = await query(`SELECT s.id FROM schedules s WHERE s.org_id=$1 AND COALESCE((s.analysis->>'engine')::int, 1) < $2${ofProjectOf ? ` AND (s.id=$3 OR s.project_key=(SELECT o.project_key FROM schedules o WHERE o.id=$3 AND o.org_id=$1))` : ''}${ws.sql ? ` AND ${ws.sql}` : ''}`,
    [orgId, ANALYSIS_ENGINE, ...(ofProjectOf ? [ofProjectOf] : []), ...ws.params])
  return new Set(res.rows.map(r => String(r.id)))
}

/** Brings one upload up to date, after the upload it is measured against. Cheap when there is nothing to do. */
export async function ensureCurrent(orgId: string, id: string, seen: Set<string> = new Set()): Promise<void> {
  const old = await outdated(orgId, id)
  if (!old.size || seen.has(id)) return
  seen.add(id)
  const s = await getScheduleById(id, orgId)
  if (!s) return
  const base = s.projectKey ? pickSeriesBaseline(s, await getScheduleSeries(orgId, s.projectKey, s.workspaceId ?? null)) : null
  if (base && canRefresh(base)) await ensureCurrent(orgId, base.id, seen)
  if (canRefresh(s)) await rereadSchedule(orgId, id)
}

/** Brings the uploads of one project up to date, until `deadline`. */
export async function refreshProject(orgId: string, id: string, deadline: number): Promise<void> {
  for (const old of await outdated(orgId, id)) {
    if (Date.now() >= deadline) return
    await ensureCurrent(orgId, old).catch(e => log('error', 'upload not brought up to date', { scheduleId: old, ...errorFields(e) }))
  }
}

/**
 * Brings the organization's uploads that the caller may see up to date, one project after another, newest project first,
 * until `budgetMs` is used up; at least one upload each time. `skip`: uploads that failed before.
 */
export async function refreshOutdated(orgId: string, all: Schedule[], o: { budgetMs: number; skip?: ReadonlySet<string> }): Promise<{ refreshed: string[]; failed: string[]; remaining: number }> {
  const deadline = Date.now() + o.budgetMs
  const todo = all.filter(s => canRefresh(s) && !o.skip?.has(s.id))
  const projects = [...new Set(todo.map(registerKey))]
  const refreshed: string[] = [], failed: string[] = []
  // The order of each project's own uploads: what the others are measured against comes first by itself (ensureCurrent).
  for (const s of projects.flatMap(k => todo.filter(x => registerKey(x) === k))) {
    if (refreshed.length + failed.length && Date.now() >= deadline) break
    try { await ensureCurrent(orgId, s.id); refreshed.push(s.id) } catch (e) { log('error', 'upload not brought up to date', { scheduleId: s.id, ...errorFields(e) }); failed.push(s.id) }
  }
  return { refreshed, failed, remaining: todo.length - refreshed.length - failed.length }
}
