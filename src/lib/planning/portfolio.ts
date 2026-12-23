// Portfolio view: every plan and uploaded schedule in the organization on one screen, with the
// alerts a project controls lead looks for first (late against the required date, missed milestone
// targets, date conflicts, reviews, stale status updates). Pure, so it is unit tested.

import type { Plan, Schedule } from '@/lib/db'
import { elicit } from './elicitation'
import { reviewStatusOf, scheduleDateChecks } from './evaluation'
import { planFinish } from './published'
import { hasRecovery } from './recovery'
import { finishPosition, finishWho, measuredName, projectMissedLine, type FinishPosition } from '@/lib/analysis/finish-position'
import { STALE_DATA_DATE_DAYS } from '@/lib/analysis/data-age'
import { ANALYSIS_ENGINE } from '@/lib/analysis/schedule-analysis'
import { fmtDates } from '@/lib/format'
import { PLAN_SAMPLE_NAME, isSampleKey } from './sample-key'

export type AlertSeverity = 'error' | 'warning' | 'info'
export interface PortfolioAlert { code: string; severity: AlertSeverity; text: string }

export interface PortfolioRow {
  kind: 'plan' | 'schedule'
  id: string
  name: string
  /** Where to open it in the app */
  href: string
  /** Forecast finish held against `required`: the contract milestone's, or the last activity's for a Must Finish By (finish-position.ts) */
  finish: string | null
  /** The activity `finish` belongs to, when the milestone and the last activity finish on different days */
  finishOf?: string | null
  /** The other of those two dates, and whose it is */
  otherFinish?: string | null
  otherOf?: string | null
  required: string | null
  /** Calendar days after the required date (positive = late) */
  gapDays: number | null
  readiness: number | null
  updatedAt: string
  status: 'on_track' | 'attention' | 'at_risk' | 'no_baseline' | 'not_started' | 'complete'
  alerts: PortfolioAlert[]
  /** Uploaded schedules: how many updates of this project are on file (the row shows the latest) */
  updates?: number
  /** Uploaded schedules: the latest update's data date */
  dataDate?: string | null
  /** Uploaded schedules: what the variance was measured against (RunF9's analysis) */
  varianceBasis?: string | null
  /** The project's own name (without the upload's version label) */
  title: string
  /** Uploaded in a file, or built in RunF9 through the interview */
  source: 'uploaded' | 'built'
  /** Version label of the upload shown (Baseline, Update 3, ...); null for plans */
  version: string | null
  start: string | null
  /** Progress by duration, 0–100; null when unknown */
  percentComplete: number | null
  activities: number | null
  critical: number | null
  /** The project's ID: the one in the contractor's file (P6 project ID) when it has one, else an ID RunF9 assigns */
  projectId: string
  /** Who added the project (uploaded its first file or started the plan); null when that member has left */
  addedBy: string | null
  /** When the project was added: its first upload, or when the plan was started */
  addedAt: string | null
  /** The schedule a master schedule would read for this project; null for a plan with no published schedule */
  scheduleId: string | null
  /** Stored by an earlier version and being brought up to date: its dates and status are left out until then */
  updating?: boolean
  /** The same, but marked classified on the cloud service: it is never brought up to date here */
  notProcessed?: boolean
  /** One of RunF9's sample projects: tagged, and left out of firm history */
  sample?: boolean
}

/** An ID RunF9 assigns to a project that brought none: stable, short, and not a secret (it is not the record's id). */
export const assignedProjectId = (id: string) => `RF-${id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase()}`
/** The project ID from the contractor's file, when the upload's series key is one and not just the project's name. */
function fileProjectId(s: Schedule): string | null {
  const code = s.projectCode?.trim().toLowerCase(), own = (s.projectKey || '').trim()
  if (code && code === own) return s.projectCode!
  // A project kept apart from another with the same ID has "#" and part of a file hash after it (upload-keys.ts): that part is RunF9's.
  const k = own.replace(/(#[0-9a-f]{12}(-\d+)?)+$/, '')
  if (code && code === k) return s.projectCode!
  if (!k || k === s.name.trim().toLowerCase() || k.length > 40) return null
  return k.toUpperCase()
}

export interface Portfolio {
  rows: PortfolioRow[]
  totals: { projects: number; atRisk: number; attention: number; onTrack: number; alerts: number }
}

const DAY = 86_400_000
const days = (a: string, b: string) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / DAY)
const us = (x: string) => `${x.slice(5, 7)}/${x.slice(8, 10)}/${x.slice(0, 4)}`
/** Plans not touched in this many days are flagged as stale. */
export const STALE_PLAN_DAYS = 30

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)
/** Whose date each of a row's two finishes is, when there are two. */
const finishNames = (pos: FinishPosition | null): Pick<PortfolioRow, 'finishOf' | 'otherFinish' | 'otherOf'> => pos?.lead && pos.beside
  ? { finishOf: measuredName(pos.lead.activity ?? pos.lastActivity), otherFinish: pos.beside.date, otherOf: finishWho(pos.beside) } : { finishOf: null, otherFinish: null, otherOf: null }

function statusOf(alerts: PortfolioAlert[], started: boolean): PortfolioRow['status'] {
  if (!started) return 'not_started'
  if (alerts.some(a => a.severity === 'error')) return 'at_risk'
  if (alerts.some(a => a.severity === 'warning')) return 'attention'
  return 'on_track'
}

/** `published`: the schedule this plan was last published as, whose Overview may set the milestone or the required date. */
export function planRow(p: Plan, today: string, names: Record<string, string> = {}, published?: Schedule): PortfolioRow {
  const alerts: PortfolioAlert[] = []
  const g = p.generated
  const elic = elicit({ answers: p.answers }, { extraQuestions: p.extraQuestions, today })
  // The same milestone, dates and days as the Overview of the published schedule (published.ts).
  const pos = planFinish(g, published)
  const finish = pos?.lead?.date ?? null
  const required = pos?.required?.date ?? g?.mustFinishBy ?? null
  const gapDays = pos?.daysLate ?? null
  if (!g) {
    alerts.push({ code: 'not_generated', severity: 'info', text: `Interview ${elic.readiness}% complete; no schedule generated yet.` })
  } else {
    // A date entered on the Overview can be missed while the plan's own is not: the plan then has no recovery options to point to.
    const ways = hasRecovery(g) ? ' Recovery options are on the plan.' : ''
    if (gapDays != null && gapDays > 0) alerts.push({ code: 'late', severity: 'error', text: `${pos?.beside && pos.lead ? `${cap(finishWho(pos.lead))} is forecast ${us(finish!)},` : `Forecast finish ${us(finish!)} is`} ${gapDays} ${gapDays === 1 ? 'day' : 'days'} after the required ${us(required!)}.${ways}` })
    if (pos?.projectMissed) alerts.push({ code: 'late', severity: 'error', text: `${projectMissedLine(pos.projectMissed)}.` })
    const late = scheduleDateChecks(g).filter(c => c.severity === 'error')
    if (late.length) alerts.push({ code: 'milestone_late', severity: 'error', text: `${late.length} milestone target${late.length > 1 ? 's are' : ' is'} forecast late.` })
    const near = Object.values(g.cpm?.times || {}).filter(t => t.totalFloat > 0 && t.totalFloat <= 5).length
    if (near >= 10) alerts.push({ code: 'near_critical', severity: 'info', text: `${near} activities have 5 or fewer days of float.` })
    const review = reviewStatusOf(g, p.reviews)
    if (review === 'changes_requested') alerts.push({ code: 'review_rejected', severity: 'warning', text: 'The last expert review requested changes.' })
    else if (review === 'stale') alerts.push({ code: 'review_stale', severity: 'warning', text: 'The schedule changed after its last expert review.' })
    else if (review === 'none') alerts.push({ code: 'review_none', severity: 'info', text: 'No expert review recorded yet.' })
    if (!p.scheduleId) alerts.push({ code: 'unpublished', severity: 'info', text: 'Not published as a baseline yet.' })
  }
  if (elic.dateIssues?.length) alerts.push({ code: 'date_conflict', severity: 'warning', text: `${elic.dateIssues.length} date conflict${elic.dateIssues.length > 1 ? 's' : ''} in the interview answers.` })
  if (elic.readiness < 60 && g) alerts.push({ code: 'low_readiness', severity: 'warning', text: `Only ${elic.readiness}% of the interview is answered; much of the schedule rests on assumptions.` })
  // updatedAt comes from Postgres as a timestamp string in whatever format the driver produced.
  const updated = new Date(p.updatedAt)
  const idle = isNaN(updated.getTime()) ? 0 : days(updated.toISOString(), today)
  if (idle > STALE_PLAN_DAYS) alerts.push({ code: 'stale', severity: 'warning', text: `Not updated for ${idle} days.` })
  return {
    kind: 'plan', id: p.id, name: p.name, href: `/dashboard/plan/${p.id}`, finish, required, gapDays, readiness: elic.readiness,
    ...finishNames(pos),
    updatedAt: isNaN(updated.getTime()) ? p.updatedAt : updated.toISOString(), status: statusOf(alerts, !!g), alerts,
    title: p.name, source: 'built', version: null, start: g?.projectStart ?? null, percentComplete: g ? 0 : null,
    activities: g ? g.activities.length : null, critical: g?.cpm ? Object.values(g.cpm.times).filter(t => t.critical).length : null,
    projectId: assignedProjectId(p.id), addedBy: names[p.userId] ?? null, addedAt: isNaN(Date.parse(p.createdAt)) ? null : new Date(p.createdAt).toISOString(), scheduleId: p.scheduleId,
    ...(p.name === PLAN_SAMPLE_NAME ? { sample: true } : {}),
  }
}

/**
 * One uploaded schedule. Status, variance and their reasons come from RunF9's stored analysis
 * (src/lib/analysis/schedule-analysis.ts) — the same numbers the dashboard overview shows — never
 * from a separate computation here. Uploads without a stored analysis show no status until opened.
 */
export function scheduleRow(s: Schedule, today: string, updates = 1, first: Schedule = s, names: Record<string, string> = {}, notProcessed = false): PortfolioRow {
  const alerts: PortfolioAlert[] = []
  const old = !!s.analysis && (s.analysis.engine ?? 1) < ANALYSIS_ENGINE
  const updating = old && !notProcessed
  const an = old ? null : s.analysis ?? null
  const v = an ? an.varianceDays : null
  if (an) {
    for (const reason of an.statusReasons ?? []) alerts.push(reasonAlert(reason, an.varianceDays))
  } else if (old && notProcessed) {
    alerts.push({ code: 'not_processed', severity: 'info', text: 'This upload is marked classified, and the cloud service does not process classified schedules. The dates an earlier version of RunF9 stored are not shown.' })
  } else if (updating) {
    alerts.push({ code: 'updating', severity: 'info', text: 'RunF9 is reading this upload again with the current version. Its dates and status appear when that is done.' })
  } else {
    alerts.push({ code: 'not_analyzed', severity: 'info', text: 'RunF9 has not analyzed this upload yet; open it to calculate status and variance.' })
  }
  if (s.dataDate) {
    const age = days(s.dataDate, today)
    if (age > STALE_DATA_DATE_DAYS && s.percentComplete < 100 && an?.status !== 'complete') alerts.push({ code: 'stale_status', severity: 'warning', text: `Data date ${us(s.dataDate)} is ${age} days old; a status update is overdue.` })
  }
  if (s.warnings.length) alerts.push({ code: 'import_warnings', severity: 'info', text: `${s.warnings.length} import warning${s.warnings.length > 1 ? 's' : ''}.` })
  // The forecast that the required date is held against, named; the variance is the contract milestone's (finish-position.ts).
  const pos = an ? finishPosition(an) : null
  const finish = pos ? pos.lead?.date ?? s.projectFinish : old ? null : s.projectFinish
  // Exactly the analysis status (the overview badge); 'not_started' = not analyzed yet.
  const status: PortfolioRow['status'] = an ? an.status : 'not_started'
  return {
    kind: 'schedule', id: s.id, name: `${s.name} (${s.version})`, href: `/dashboard/project?schedule=${s.id}`, finish, required: pos?.required?.date ?? null,
    ...finishNames(pos),
    gapDays: v, readiness: null, updatedAt: isNaN(Date.parse(s.uploadedAt)) ? s.uploadedAt : new Date(s.uploadedAt).toISOString(), status, alerts,
    updates, dataDate: s.dataDate, varianceBasis: an ? fmtDates([an.baseline?.header ? `${an.baseline.header}.` : '', an.varianceBasis].filter(Boolean).join(' ')) || null : null,
    title: s.name, source: 'uploaded', version: s.version || null, start: s.projectStart, percentComplete: Number.isFinite(s.percentComplete) ? s.percentComplete : null,
    activities: s.activityCount, critical: old ? null : s.criticalCount, ...(updating ? { updating } : old ? { notProcessed } : {}),
    projectId: fileProjectId(s) ?? assignedProjectId(first.id), addedBy: names[first.userId] ?? null,
    addedAt: isNaN(Date.parse(first.uploadedAt)) ? null : new Date(first.uploadedAt).toISOString(), scheduleId: s.id,
    ...(isSampleKey(s.projectKey) ? { sample: true } : {}),
  }
}

/** One analysis status reason as an alert, with the severity the analysis gave it. */
function reasonAlert(reason: string, varianceDays: number | null): PortfolioAlert {
  const text = fmtDates(reason)
  if (/negative float/i.test(reason)) return { code: 'negative_float', severity: 'error', text }
  if (/overrules? logic|held by the Mandatory/i.test(reason)) return { code: 'constraint_overrules_logic', severity: 'error', text }
  // A typed date on the driving path is something to look at; nothing is overruled.
  if (/^The driving path .*constraint/i.test(reason)) return { code: 'analysis', severity: 'warning', text }
  if (/behind baseline/i.test(reason)) return { code: 'behind', severity: varianceDays != null && varianceDays > 14 ? 'error' : 'warning', text }
  if (/required finish/i.test(reason)) return { code: 'late', severity: 'error', text }
  if (/already passed/i.test(reason)) return { code: 'finish_passed', severity: 'error', text }
  return { code: 'analysis', severity: 'warning', text }
}

/** Latest update first: by data date, then upload time. */
const newer = (a: Schedule, b: Schedule) =>
  (b.dataDate || '').localeCompare(a.dataDate || '') || (Date.parse(b.uploadedAt) || 0) - (Date.parse(a.uploadedAt) || 0)

/**
 * Uploads of one project (same project_key in the same workspace) form an update series; the portfolio shows only the
 * latest update of each, with the count. Uploads without a project key stay separate.
 */
export function latestUpdates(schedules: Schedule[]): { schedule: Schedule; updates: number; first: Schedule }[] {
  const series = new Map<string, Schedule[]>()
  const out: { schedule: Schedule; updates: number; first: Schedule }[] = []
  const added = (x: Schedule) => Date.parse(x.uploadedAt) || 0
  for (const s of schedules) {
    if (s.sourceType === 'generated') continue
    if (!s.projectKey) { out.push({ schedule: s, updates: 1, first: s }); continue }
    const key = `${s.workspaceId ?? ''}|${s.projectKey}`
    const list = series.get(key) ?? []
    list.push(s)
    series.set(key, list)
  }
  for (const list of series.values()) out.push({ schedule: [...list].sort(newer)[0], updates: list.length, first: [...list].sort((x, y) => added(x) - added(y))[0] })
  return out
}

const RANK: Record<PortfolioRow['status'], number> = { at_risk: 0, attention: 1, on_track: 2, no_baseline: 3, not_started: 4, complete: 5 }

export function buildPortfolio(plans: Plan[], schedules: Schedule[], today = new Date().toISOString().slice(0, 10), names: Record<string, string> = {}, notProcessed: ReadonlySet<string> = new Set()): Portfolio {
  // A published plan's generated schedule is represented by the plan row.
  const byId = new Map(schedules.map(s => [s.id, s]))
  const rows = [
    ...plans.map(p => planRow(p, today, names, p.scheduleId ? byId.get(p.scheduleId) : undefined)),
    ...latestUpdates(schedules).map(({ schedule, updates, first }) => scheduleRow(schedule, today, updates, first, names, notProcessed.has(schedule.id))),
  ].sort((a, b) => RANK[a.status] - RANK[b.status] || b.alerts.length - a.alerts.length || b.updatedAt.localeCompare(a.updatedAt))
  return {
    rows,
    totals: {
      projects: rows.length,
      atRisk: rows.filter(r => r.status === 'at_risk').length,
      attention: rows.filter(r => r.status === 'attention').length,
      onTrack: rows.filter(r => r.status === 'on_track').length,
      alerts: rows.reduce((n, r) => n + r.alerts.filter(a => a.severity !== 'info').length, 0),
    },
  }
}
