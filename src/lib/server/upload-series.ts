// Which project an uploaded file is an update of. The file's Project ID, its activities and what the person said can
// disagree: P6 numbers activities A1000, A1010, … by default, so unrelated projects share IDs; a copied project gets
// another Project ID; and a project kept separate shares its Project ID with another one. Where they disagree, the
// person is asked (or, without ask=true, a contradicting choice is refused) and nothing is joined silently.

import type { Activity, Schedule } from '@/lib/db'
import { findScheduleFilesBySha, getScheduleFamily, getScheduleSeries, getSchedules, query } from '@/lib/db'
import { isForkOf, baseProjectKey, separateKey } from './upload-keys'
import { registerKey } from './register'
import { nameWithId } from '@/lib/project-id'

/* ─── Comparing a file with uploads ─────────────────── */

type FileActivity = Pick<Activity, 'activityId' | 'name'> & { sourceId?: string | null }

/** What a file and an upload share. All shares are 0 to 1. */
export interface Match {
  scheduleId: string; name: string; version: string
  /** The upload's Project ID, where its name is P6's project name */
  projectCode: string | null
  /** Share of the file's activity IDs that are in the upload */
  codes: number
  /** Share of the upload's activity IDs that are in the file (a schedule that grew holds all of the earlier one) */
  covered: number
  /** Share of the smaller of the two with the same ID and the same name */
  names: number
  /** How many activities have the same ID and name, and how many the two hold */
  shared: number; fileSize: number; uploadSize: number
}

/**
 * Compares every activity ID of the file with each upload (all of them the caller's own, visible ones). MS Project
 * numbers tasks by row, so there a task is also found by its Unique ID: inserting a row does not make it another project.
 */
export async function matchUploads(orgId: string, activities: FileActivity[], uploads: Pick<Schedule, 'id' | 'name' | 'projectCode' | 'version' | 'activityCount' | 'sourceType'>[], sourceType?: string): Promise<Match[]> {
  const file = [...new Map(activities.filter(a => a.activityId).map(a => [a.activityId, a])).values()]
  if (!file.length || !uploads.length) return []
  const byUid = sourceType === 'ms_xml'
  const hits = (on: string) => `SELECT a.schedule_id, f.code, lower(a.name) = lower(f.name) AS same
    FROM unnest($3::text[], $4::text[], $5::text[]) AS f(code, name, uid) JOIN activities a ON ${on} JOIN schedules s ON s.id = a.schedule_id
    WHERE s.org_id=$1 AND a.schedule_id = ANY($2::text[])`
  const res = await query(`SELECT schedule_id, COUNT(DISTINCT code)::int AS codes, COUNT(DISTINCT code) FILTER (WHERE same)::int AS names
    FROM (${hits('a.activity_id = f.code')}${byUid ? ` UNION ALL ${hits('a.source_id = f.uid')}` : ''}) h GROUP BY schedule_id`,
  [orgId, uploads.map(u => u.id), file.map(a => a.activityId), file.map(a => a.name), file.map(a => (byUid ? a.sourceId || null : null))])
  const rows = new Map(res.rows.map(r => [String(r.schedule_id), r]))
  return uploads.map(u => {
    const codes = Number(rows.get(u.id)?.codes ?? 0), shared = Number(rows.get(u.id)?.names ?? 0)
    const fileSize = file.length, uploadSize = Math.max(1, u.activityCount)
    const share = (n: number, of: number) => Math.min(1, n / of)
    return { scheduleId: u.id, name: u.name, projectCode: u.projectCode ?? null, version: u.version, codes: share(codes, fileSize), covered: share(codes, uploadSize), names: share(shared, Math.min(fileSize, uploadSize)), shared, fileSize, uploadSize }
  })
}

/** Below half of the IDs (or names) in common, two schedules are not taken for the same project. */
export const LOW_MATCH = 0.5
const overlap = (m: Match) => Math.max(m.codes, m.covered)
/** Matches closer than this do not tell two projects apart. */
const CLEAR = 0.1
const score = (m: Match) => (m.names + overlap(m)) / 2

const similarSize = (a: number, b: number) => Math.max(a, b) < 10 * Math.min(a, b)

/** Alike enough to suggest unasked: a handful of shared IDs, or schedules of very different size, are not. */
export const looksLikeUpdate = (m: Match): boolean =>
  overlap(m) >= 0.6 && m.names >= LOW_MATCH && m.shared >= Math.min(20, m.fileSize, m.uploadSize) && similarSize(m.fileSize, m.uploadSize)

/** The project this file is probably an update of, whatever its Project ID. */
export async function likelyProject(orgId: string, activities: FileActivity[], sourceType?: string): Promise<Match | null> {
  const size = new Set(activities.map(a => a.activityId)).size
  if (size < 5) return null
  const latest = new Map<string, Schedule>() // newest upload first
  for (const s of await getSchedules(orgId)) if (s.sourceType !== 'generated' && similarSize(s.activityCount, size) && !latest.has(registerKey(s))) latest.set(registerKey(s), s)
  const matches = await matchUploads(orgId, activities, [...latest.values()].slice(0, 60), sourceType)
  return matches.filter(looksLikeUpdate).sort((a, b) => score(b) - score(a))[0] ?? null
}

/* ─── The same upload again ─────────────────────────── */

type Identity = Pick<Activity, 'activityId'> & { sourceId?: string | null }
/**
 * How much of a stored schedule is in this project of its file, 0 to 1. Copies of a project share their activity codes;
 * P6's own task id tells them apart, so the codes only count where one side has no ids.
 */
export function projectShare(stored: Identity[], file: Identity[]): number {
  const known = stored.filter(a => a.sourceId), byId = known.length > 0 && file.some(a => a.sourceId)
  const has = new Set(file.map(a => (byId ? a.sourceId : a.activityId))), of = byId ? known : stored
  return of.length ? of.filter(a => has.has((byId ? a.sourceId : a.activityId)!)).length / of.length : 0
}

export interface UploadedFile { sha256: string; activities: Identity[]; dataDate: string | null; /** The file holds more than one project, baselines included */ severalProjects: boolean }
/** Those of `ids` that are this very upload: the same bytes and, for a P6 file with several projects, the same project of it. */
export async function sameUploads(orgId: string, file: UploadedFile, ids: string[]): Promise<string[]> {
  const same = await findScheduleFilesBySha(orgId, file.sha256, ids)
  if (!same.length || !file.severalProjects) return same
  const res = await query(`SELECT a.schedule_id, a.activity_id, a.source_id, s.data_date, s.data_date_entered FROM activities a JOIN schedules s ON s.id = a.schedule_id
    WHERE s.org_id=$1 AND a.schedule_id = ANY($2::text[])`, [orgId, same])
  return same.filter(id => {
    const rows = res.rows.filter(r => String(r.schedule_id) === id), stored = rows.map(r => ({ activityId: String(r.activity_id ?? ''), sourceId: (r.source_id as string) ?? null }))
    // Without P6's ids a copy looks the same: its data date has to be the same too.
    const dated = stored.some(a => a.sourceId) || rows[0]?.data_date_entered || !rows[0]?.data_date || String(rows[0].data_date).slice(0, 10) === file.dataDate?.slice(0, 10)
    return dated && projectShare(stored, file.activities) >= LOW_MATCH
  })
}

/* ─── Choosing ──────────────────────────────────────── */

export interface SeriesChoice extends Match { /** The file's Project ID is this project's */ sameId: boolean }
export interface SeriesQuestion {
  /**
   * suggested      its activities are those of a project with another Project ID
   * low_match      few of its activities are in the project it was added to
   * other_project  added to one project while its Project ID is another's
   * same_id        its Project ID is known, but its activities do not settle which project it is
   * id_in_use      asked for as a separate project although its Project ID is already in use
   */
  reason: 'suggested' | 'low_match' | 'other_project' | 'same_id' | 'id_in_use'
  /** The Project ID (or name) in the file */
  fileProject: string | null
  /** The projects it may be an update of, best match first; it may always be a separate one */
  choices: SeriesChoice[]
  /** The choice the file's contents point to, when they point to one */
  suggested: string | null
}
export interface SeriesDecision {
  projectKey: string | null
  /** The uploads it is an update of: all of the project's, in every workspace the caller sees */
  namesakes: Schedule[]
  /** The upload with the same bytes, when that is what decided the project */
  twin?: Schedule
  question?: SeriesQuestion
}

export interface SeriesInput {
  orgId: string
  /** The project key the file itself carries, and how the file spells it */
  fileKey: string | null; fileProject: string | null
  activities: FileActivity[]; sourceType: string; sha256: string; dataDate: string | null; severalProjects: boolean
  /** The project the person added it to */
  joined?: Schedule
  separate: boolean
  /** The person has seen the question and answered it */
  confirmed: boolean
  ask: boolean
  allowDuplicate: boolean
  /** The workspace asked for, when one was */
  workspace?: string | null
}

export async function chooseSeries(i: SeriesInput): Promise<SeriesDecision> {
  const inPlace = (s: Schedule) => i.workspace === undefined || (s.workspaceId ?? null) === i.workspace
  // Every project the caller sees under this Project ID: the one filed under it and those kept separate from it.
  const family = i.fileKey ? (await getScheduleFamily(i.orgId, baseProjectKey(i.fileKey))).filter(s => s.projectKey === i.fileKey || isForkOf(s.projectKey, i.fileKey!)) : []
  const compare = (uploads: Schedule[]) => matchUploads(i.orgId, i.activities, uploads, i.sourceType)
  const latestOf = (uploads: Schedule[]) => [...new Map(uploads.map(s => [registerKey(s), s])).values()]
  const inFamily = (s: Schedule) => family.some(f => f.id === s.id)
  const question = (reason: SeriesQuestion['reason'], matches: SeriesChoice[]): SeriesQuestion => {
    const choices = matches.sort((a, b) => score(b) - score(a))
    const [best] = choices
    const convincing = !!best && overlap(best) >= LOW_MATCH && (best.sameId || best.names >= LOW_MATCH)
    const rivals = choices.slice(1).filter(m => score(best) - score(m) < CLEAR)
    // Equal matches: the one with the file's own Project ID, if only one has it.
    const tied = [best, ...rivals].filter(m => m?.sameId)
    const pick = !convincing ? null : !rivals.length ? best : tied.length === 1 ? tied[0] : null
    return { reason, fileProject: i.fileProject, choices, suggested: reason === 'id_in_use' ? null : pick?.scheduleId ?? null }
  }
  /** Adds the project its activities point to, unless it is among the choices already. */
  const withLikely = async (choices: SeriesChoice[], listed: Schedule[]): Promise<SeriesChoice[]> => {
    const m = await likelyProject(i.orgId, i.activities, i.sourceType)
    if (!m) return choices
    const its = (await getSchedules(i.orgId)).find(s => s.id === m.scheduleId)
    return !its || listed.some(s => registerKey(s) === registerKey(its)) ? choices : [...choices, { ...m, sameId: false }]
  }

  if (i.joined) {
    const { joined } = i
    const projectKey = joined.projectKey ?? `upload:${joined.id}`
    const namesakes = joined.projectKey ? await getScheduleSeries(i.orgId, projectKey) : [joined]
    if (i.confirmed || (await sameUploads(i.orgId, i, namesakes.map(s => s.id))).length) return { projectKey, namesakes }
    // Measured on the upload it was added to and on the project's newest, whichever is closer.
    const newest = namesakes.filter(s => (s.workspaceId ?? null) === (joined.workspaceId ?? null)).at(-1) ?? joined
    const [own] = (await compare(newest.id === joined.id ? [joined] : [joined, newest])).sort((a, b) => score(b) - score(a))
    if (!own) return { projectKey, namesakes }
    const sameId = !!i.fileKey && joined.projectKey === i.fileKey || inFamily(joined)
    const others = latestOf(family.filter(s => registerKey(s) !== registerKey(joined)))
    const rivals = (await compare(others)).map(m => ({ ...m, sameId: true }))
    const mine: SeriesChoice = { ...own, scheduleId: joined.id, name: joined.name, projectCode: joined.projectCode ?? null, sameId }
    const fewIds = overlap(own) < LOW_MATCH
    // Its Project ID is another project's; or, where both have it, the other project fits better.
    if (sameId ? rivals.some(r => score(r) - score(own) >= CLEAR) : rivals.length) return { projectKey, namesakes, question: question('other_project', [mine, ...rivals]) }
    // Default P6 numbering makes unrelated projects share IDs: unless the Project ID agrees, the names must too.
    if (fewIds || (!sameId && own.names < LOW_MATCH)) return { projectKey, namesakes, question: question('low_match', await withLikely([mine, ...rivals], [joined, ...others])) }
    return { projectKey, namesakes }
  }

  // The same bytes again are the same upload, also where they were kept as a separate project.
  if (!i.allowDuplicate && family.length) {
    const candidates = family.filter(s => inPlace(s) && (i.separate || s.projectKey !== i.fileKey))
    const same = new Set(await sameUploads(i.orgId, i, candidates.map(s => s.id)))
    const twin = candidates.find(s => same.has(s.id))
    if (twin) return { projectKey: twin.projectKey ?? null, namesakes: family.filter(s => s.projectKey === twin.projectKey), twin }
  }

  if (i.separate) {
    if (!family.length) return { projectKey: i.fileKey, namesakes: [] }
    const decision: SeriesDecision = { projectKey: separateKey(i.fileKey!, i.sha256, new Set(family.map(s => s.projectKey))), namesakes: [] }
    if (i.ask && !i.confirmed) decision.question = question('id_in_use', (await compare(latestOf(family))).map(m => ({ ...m, sameId: true })))
    return decision
  }

  const plain = family.filter(s => s.projectKey === i.fileKey)
  const decision: SeriesDecision = { projectKey: i.fileKey, namesakes: plain }
  if (!i.ask) return decision
  // The project it joins by its Project ID: the newest one's workspace, or the workspace asked for.
  const joins = plain.filter(inPlace).at(-1)
  const kept = latestOf(family.filter(s => s.projectKey !== i.fileKey && inPlace(s)))
  if (!joins && !kept.length) {
    const m = await likelyProject(i.orgId, i.activities, i.sourceType)
    if (m) decision.question = question('suggested', [{ ...m, sameId: false }])
    return decision
  }
  const listed = [...(joins ? [joins] : []), ...kept]
  const matches: SeriesChoice[] = (await compare(listed)).map(m => ({ ...m, sameId: true }))
  const own = joins && matches[0]
  const settled = own && overlap(own) >= LOW_MATCH && matches.slice(1).every(m => score(own) - score(m) >= CLEAR)
  if (!settled) decision.question = question('same_id', await withLikely(matches, listed))
  return decision
}

/** What a caller that does not take questions is told instead. */
export function refusalFor(q: SeriesQuestion, joined: Pick<Schedule, 'id' | 'name' | 'projectCode'>): { error: string; code: string } {
  const to = nameWithId(joined)
  if (q.reason === 'other_project') {
    const other = q.choices.find(c => c.scheduleId !== joined.id)
    return { error: `This file's Project ID, ${q.fileProject}, belongs to ${other ? `${nameWithId(other)}, upload ${other.scheduleId}` : 'another project'}, not to ${to}. Leave out seriesOf to update that project, or send confirmSeries=true to add it to ${to} anyway.`, code: 'other_project' }
  }
  const own = q.choices.find(c => c.scheduleId === joined.id)!
  const what = overlap(own) < LOW_MATCH ? `Only ${Math.round(own.codes * 100)}% of this file's activity IDs are in ${to}.` : `This file shares activity IDs with ${to}, but only ${Math.round(own.names * 100)}% of the names are the same.`
  return { error: `${what} Send confirmSeries=true to add it as an update anyway.`, code: 'low_match' }
}
