// The parts of a schedule upload that are not analysis: cleaning the text a file carries, working out what only the
// person uploading can decide (which project of the file, whether it is an update of a project RunF9 already has, the data
// date a file lacks), and saving the upload in one transaction so nobody ever sees half of it.

import type { Activity, Exec, Schedule } from '@/lib/db'
import { getSchedules, query } from '@/lib/db'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { isDay } from '@/lib/planning/data-date'
import { emptyReport } from '@/lib/parsers/exceptions'
import { registerKey } from './register'

/* ─── Text ──────────────────────────────────────────── */

// Postgres stores neither NUL nor half a surrogate pair; a damaged or badly converted file can hold either.
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** Removes characters the database cannot store from every text of the parsed file, and records it. */
export function cleanParsedText(parsed: ParsedSchedule): void {
  let removed = 0
  const examples: string[] = []
  const clean = (v: unknown, owner?: string): unknown => {
    if (typeof v === 'string') {
      const out = v.replace(UNSTORABLE, '')
      if (out !== v) { removed += v.length - out.length; if (owner && examples.length < 5 && !examples.includes(owner)) examples.push(owner) }
      return out
    }
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = clean(v[i], owner); return v }
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      for (const k of Object.keys(o)) {
        const key = k.replace(UNSTORABLE, '')
        const value = clean(o[k], owner)
        if (key !== k) { delete o[k]; removed += k.length - key.length }
        o[key] = value
      }
    }
    return v
  }
  for (const a of parsed.activities) clean(a, String(a.activityId ?? '').replace(UNSTORABLE, ''))
  for (const k of Object.keys(parsed) as (keyof ParsedSchedule)[]) if (k !== 'activities') (parsed as unknown as Record<string, unknown>)[k] = clean(parsed[k])
  if (!removed) return
  const report = parsed.exceptions ?? emptyReport('import', parsed.sourceType)
  report.records.unshift({
    direction: 'import', format: report.format, severity: 'warning', entity: 'other', field: 'text', count: removed, examples, disposition: 'dropped',
    message: 'Unreadable control characters were removed from names and other text.',
  })
  parsed.exceptions = report
}

/* ─── What only the person uploading can decide ─────── */

export interface FileProject { id: string; name: string; activities: number | null; dataDate: string | null }

/** The projects a P6 file holds, without its baselines (read defensively: only the P6 readers give a list). */
export function projectsOf(parsed: ParsedSchedule): FileProject[] {
  const list = (parsed as { projectsInFile?: unknown }).projectsInFile
  if (!Array.isArray(list)) return []
  const text = (...v: unknown[]) => v.map(x => (x == null ? '' : String(x).trim())).find(Boolean) ?? ''
  return list.flatMap((p: Record<string, unknown>) => {
    const id = text(p?.id, p?.projectId)
    if (!id || p.isBaseline === true || p.baseline === true) return []
    const code = text(p.shortName, p.code), name = text(p.name)
    const n = Number(p.activityCount ?? p.activities)
    return [{ id, name: (code && name && code !== name ? `${code} · ${name}` : name || code || id).slice(0, 160), activities: Number.isFinite(n) ? n : null, dataDate: isDay(p.dataDate) ? p.dataDate : null }]
  })
}

/** The activity IDs (and names) a file and an upload share. */
export interface Match { scheduleId: string; name: string; version: string; /** share of the compared IDs also in the upload */ codes: number; /** same ID and the same name */ names: number }

const SAMPLE = 400
/** Compares up to 400 activities spread over the file with each upload (all of them the caller's own, visible ones). */
export async function matchUploads(orgId: string, activities: Pick<Activity, 'activityId' | 'name'>[], uploads: Pick<Schedule, 'id' | 'name' | 'version' | 'activityCount'>[]): Promise<Match[]> {
  const byCode = new Map(activities.filter(a => a.activityId).map(a => [a.activityId, a.name]))
  const all = [...byCode]
  if (!all.length || !uploads.length) return []
  const step = Math.max(1, all.length / SAMPLE)
  const sample = Array.from({ length: Math.min(all.length, SAMPLE) }, (_, i) => all[Math.floor(i * step)])
  const res = await query(`SELECT a.schedule_id, COUNT(DISTINCT f.code)::int AS codes, COUNT(DISTINCT f.code) FILTER (WHERE lower(a.name) = lower(f.name))::int AS names
    FROM unnest($3::text[], $4::text[]) AS f(code, name) JOIN activities a ON a.activity_id = f.code JOIN schedules s ON s.id = a.schedule_id
    WHERE s.org_id=$1 AND a.schedule_id = ANY($2::text[]) GROUP BY a.schedule_id`, [orgId, uploads.map(u => u.id), sample.map(x => x[0]), sample.map(x => x[1])])
  const rows = new Map(res.rows.map(r => [String(r.schedule_id), r]))
  return uploads.map(u => {
    // A file that grew a lot still matches when it holds most of the earlier, shorter one.
    const of = sample.length * Math.min(1, u.activityCount > 0 ? u.activityCount / all.length : 1)
    const share = (n: unknown) => Math.min(1, Number(n ?? 0) / Math.max(1, of))
    return { scheduleId: u.id, name: u.name, version: u.version, codes: share(rows.get(u.id)?.codes), names: share(rows.get(u.id)?.names) }
  })
}
/** Fewer than half of the activity IDs in common: ask before joining. */
export const LOW_MATCH = 0.5

/**
 * The project this file is probably an update of. P6 numbers activities A1000, A1010, … by default, so shared IDs
 * alone say little: most of the names must be the same too.
 */
export async function likelyProject(orgId: string, activities: Pick<Activity, 'activityId' | 'name'>[]): Promise<Match | null> {
  if (new Set(activities.map(a => a.activityId)).size < 5) return null
  const latest = new Map<string, Schedule>() // newest upload first
  for (const s of await getSchedules(orgId)) if (s.sourceType !== 'generated' && s.activityCount > 0 && !latest.has(registerKey(s))) latest.set(registerKey(s), s)
  const best = (await matchUploads(orgId, activities, [...latest.values()].slice(0, 60))).sort((a, b) => b.names - a.names || b.codes - a.codes)[0]
  return best && best.codes >= 0.6 && best.names >= 0.5 ? best : null
}

/* ─── Saving ────────────────────────────────────────── */

/** The update series changed between reading it and saving the upload: everything measured against it is out of date. */
export class SeriesChanged extends Error {}

/**
 * What the upload was measured against: the project's uploads, their labels, data dates and chosen baselines. For a file
 * that names no project, the uploads of the same bytes.
 */
export async function seriesState(orgId: string, projectKey: string | null, sha256: string, q: Exec = query): Promise<string> {
  const res = projectKey
    ? await q(`SELECT id, version, data_date, baseline_schedule_id FROM schedules WHERE org_id=$1 AND project_key=$2 AND source_type <> 'generated' ORDER BY id`, [orgId, projectKey])
    : await q(`SELECT s.id FROM schedules s JOIN schedule_files f ON f.schedule_id = s.id WHERE s.org_id=$1 AND f.org_id=$1 AND f.sha256=$2 AND s.project_key IS NULL ORDER BY s.id`, [orgId, sha256])
  return JSON.stringify(res.rows)
}

/**
 * Uploads of one project are saved one after the other: takes the project's lock until the transaction ends, then
 * checks the series is still the one the upload was measured against.
 */
export async function lockSeries(q: Exec, orgId: string, projectKey: string | null, sha256: string, expected: string): Promise<void> {
  await q('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`schedule-upload:${orgId}:${projectKey ?? `file:${sha256}`}`])
  if (await seriesState(orgId, projectKey, sha256, q) !== expected) throw new SeriesChanged()
}
