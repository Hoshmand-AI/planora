// Deterministic schedule reports, built from the recalculated network with no AI model (offline,
// air-gapped, or when the model fails). Each report type has its own content:
//   executive_summary — status and why, finish vs baseline, milestones, the next 14 days, top issues
//   critical_path     — the longest (driving) path in sequence with the real driving relationship
//                       types, every tied driving branch (relationship free float 0), near-critical
//                       work, constraints
//   variance          — finish-milestone variance, milestones with contract/constraint dates, a WBS
//                       roll-up, every activity's variance, the change since the previous update, and
//                       in an update series the windows analysis and the float / BEI trend
//   qa_qc             — DCMA 14-point table with every offender, recalculation differences,
//                       overruled constraints, the data questions and the reviewer's dispositions
// Every report starts with a provenance block (source file, SHA-256, release, settings, data date)
// and states the one baseline all of its tables, the variance and BEI / missed tasks measure against
// (src/lib/analysis/baseline.ts): the activities' baseline dates are the resolved baseline's.
// Dates are MM/DD/YYYY; variances are calendar days, float is work days. Pure, so it is unit tested.

import type { Activity, Relationship, Schedule } from '@/lib/db'
import type { DcmaReport, SourceWbs } from '@/lib/planning/types'
import { leadLevel, lineage, nodeLabel, placeNodes, type PlacedNode } from './wbs'
import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import { FINISH_LABELS } from '@/lib/analysis/schedule-analysis'
import { datePair } from '@/lib/analysis/recalc-warning'
import type { ScheduleComparison } from '@/lib/analysis/compare'
import type { ProjectBrief } from '@/lib/analysis/brief'
import type { CpmLinkFloat } from '@/lib/planning/types'
import type { WindowsAnalysis } from '@/lib/analysis/windows'
import { trendMarkdown, windowsMarkdown } from '@/lib/analysis/windows'
import type { ReviewState } from '@/lib/analysis/review'
import { reviewMarkdown } from '@/lib/analysis/review'
import { provenanceMarkdown, type Provenance } from './provenance'
import { evmMarkdown, type EvmAnalysis, type EvmTrendPoint } from '@/lib/analysis/evm'
import { againstRequired, finishLabel, finishPosition, finishWho, projectMissedLine, type FinishDate } from '@/lib/analysis/finish-position'
import { fmtDate, fmtDates } from '@/lib/format'
import { nearTermOutlook, type NearTermRow } from '@/lib/analysis/near-term'
import { finishLimitOf, MUST_FINISH } from '@/lib/planning/contract-target'
import { constraintText } from '@/lib/planning/uploaded-edits'
import { fileBaselineLabel } from '@/lib/analysis/baseline'
import { criticalText, ELAPSED_NOTE, isCriticalBy, lagIsElapsed, lagText, num2 } from '@/lib/figures'
import { mdText } from '@/lib/md-text'

export type ReportType = 'executive_summary' | 'critical_path' | 'variance' | 'qa_qc'
export const REPORT_TITLES: Record<ReportType, string> = {
  executive_summary: 'Executive Summary',
  critical_path: 'Critical Path Analysis',
  variance: 'Baseline vs Current Variance',
  qa_qc: 'Schedule QA/QC Audit (DCMA 14-Point)',
}

/** The published versions of a plan are not a series of uploads: an earlier version may exist. */
export const NO_VERSION_COMPARISON = 'No comparison: RunF9 does not compare the published versions of a plan.'

export interface ReportInput {
  schedule: Schedule
  activities: Activity[]
  relationships: Relationship[]
  analysis: ScheduleAnalysis
  dcma: DcmaReport
  brief?: ProjectBrief | null
  comparison?: ScheduleComparison | null
  dataQuestions?: { id?: string; severity: string; question: string; activityCodes?: string[] }[]
  /** For the 14-day outlook; defaults to the data date */
  today?: string
  /** Source file, SHA-256, release, settings and data date (printed first) */
  provenance?: Provenance | null
  /** Windows analysis and float / BEI trend of the update series (variance report) */
  windows?: WindowsAnalysis | null
  /** Reviewer dispositions of this submission (QA/QC report) */
  review?: ReviewState | null
  /** Relationship free float from the recalculation (critical path report: tied driving branches) */
  linkFloat?: CpmLinkFloat[] | null
  /** Earned value (variance and executive reports): one section when available, omitted otherwise */
  evm?: EvmAnalysis | null
  /** Earned value trend over the update series (variance report) */
  evmTrend?: EvmTrendPoint[] | null
  /** The file's WBS (variance report); without nodes the tables use the activities' WBS path text */
  wbs?: SourceWbs | null
}

const DAY = 86_400_000
const calDays = (a: string | null | undefined, b: string | null | undefined) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / DAY) : null)
const d = (v: string | null | undefined) => (v ? fmtDate(v) : '—')
const signed = (n: number | null | undefined) => (n == null ? '—' : n > 0 ? `+${num2(n)}` : String(num2(n)))
const line = (v: unknown) => String(typeof v === 'number' ? num2(v) : v ?? '—').replace(/\s+/g, ' ')
/** A table of plain values: names print as the file writes them. `marked` columns hold RunF9's own Markdown (bold). */
const tableWith = (marked: number[]) => (head: string[], rows: unknown[][]) => rows.length
  ? [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.map((v, i) => (marked.includes(i) ? line(v) : mdText(line(v)))).join(' | ')} |`)].join('\n')
  : '_None._'
const table = tableWith([])
/** The first `max` rows of a table, with the number left out said under it: a cut list never reads as the whole one. */
const cutTable = (head: string[], rows: unknown[][], max: number) => `${table(head, rows.slice(0, max))}${rows.length > max ? `\n\n_and ${rows.length - max} more._` : ''}`
/** Rows printed of a table with one row per activity: about 200 pages. A report stays small enough to send, open and render. */
export const MAX_ACTIVITY_ROWS = 10_000
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)
const open = (a: Activity) => a.status !== 'complete' && !a.actualFinish
const isWork = (a: Activity) => a.activityType !== 'summary' && a.activityType !== 'loe'
/** A schedule's status in words. */
export const STATUS = { on_track: 'On track', attention: 'Watch', at_risk: 'At risk', complete: 'Complete', no_baseline: 'No baseline yet' } as const

/** "Baseline: Update 0 'Baseline' uploaded MM/DD/YYYY" — the source every table here measures against. */
export function baselineLine(r: Pick<ReportInput, 'analysis' | 'activities'> & { schedule?: Pick<Schedule, 'sourceType'> }): string {
  if (r.analysis.baseline?.header) return r.analysis.baseline.header
  return r.activities.some(a => a.baselineFinish) ? `Baseline: ${fileBaselineLabel(r.schedule?.sourceType)}` : 'Baseline: none. The file has no baseline dates.'
}

function statusSection(r: ReportInput): string[] {
  const { analysis: an, schedule: s } = r
  const fm = an.finishMilestone
  const pos = finishPosition(an)
  const date = (f: FinishDate): [string, string] => [finishLabel(f), `${d(f.date)}${(f.last || !pos.separate ? an.forecastBasis : fm?.basis) === 'logic' ? ' (logic-driven)' : ''}`]
  return [
    `**Status: ${STATUS[an.status] ?? an.status}.** ${mdText(an.statusReasons.join(' ')) || (an.status === 'no_baseline' ? 'No negative float and no overruled constraints, but there is no baseline and no required finish to measure the forecast against.' : 'No negative float, no overruled constraints and no slip against the baseline.')}`,
    '',
    table(['Item', 'Value'], [
      ['Baseline', baselineLine(r).replace(/^Baseline:\s*/, '')],
      ['Data date', d(s.dataDate)],
      // The date held against the required date first; when the milestone and the last activity finish on different days, both, named.
      ...(pos.lead ? [date(pos.lead)] : [['Forecast finish', '—']]), ...(pos.beside ? [date(pos.beside)] : []),
      ...(pos.required ? [[`Required date (${pos.required.source})`, d(pos.required.date)]] : []),
      ...(pos.required && pos.lead ? [[`${cap(finishWho(pos.lead))} against the required date (calendar days, + = late)`, signed(pos.daysLate)]] : []),
      ...(an.scheduledFinish && an.logicFinish && an.scheduledFinish !== an.logicFinish
        ? [[FINISH_LABELS.scheduled, d(an.scheduledFinish)], [FINISH_LABELS.logic, d(an.logicFinish)]]
        : []),
      ['Finish written in the file header', d(an.reportedFinish)],
      // The file's own project date, where another required date replaces it above.
      ...(an.mustFinishBy && pos.required?.source !== MUST_FINISH ? [['Required finish in the file (Must Finish By)', d(an.mustFinishBy)]] : []),
      ...(pos.projectMissed ? [[`${cap(finishWho(pos.projectMissed.finish))} against the Must Finish By (calendar days, + = late)`, signed(pos.projectMissed.days)]] : []),
      ['Finish milestone', fm ? `${fm.code} ${fm.name}` : '—'],
      ['Finish milestone baseline / forecast', fm ? `${d(fm.baselineFinish)} / ${d(fm.forecastFinish)}` : '—'],
      ['Variance (calendar days, + = late)', signed(an.varianceDays)],
      ['Lowest total float on open work (work days of that activity\'s calendar)', an.minFloat == null ? '—' : `${num2(an.minFloat)}${an.minFloatAt ? ` (${an.minFloatAt.code}, ${an.minFloatAt.calendar === 'own' ? 'own' : an.minFloatAt.calendar} calendar)` : ''}`],
      ['Activities with negative float', an.negativeFloatCount],
      ['Scheduling of out-of-sequence progress', an.progressMode === 'retained' ? 'Retained logic' : 'Progress override'],
    ]),
    '',
    `_Variance basis: ${mdText(an.varianceBasis)}_`,
  ]
}

/**
 * The forecast an activity's logic produces. Where a mandatory constraint (MFO/MSO) on it or
 * upstream of it pins the displayed date earlier than logic allows, the logic-driven date is the
 * forecast (analysis.logicDates) — the same rule the headline variance uses
 * (src/lib/analysis/schedule-analysis.ts), so tables agree with it, successors of the constraint included.
 */
function forecastOf(r: ReportInput, a: Activity): { start: string | null; finish: string | null; pinned: ScheduleAnalysis['violations'][number] | null; logic: boolean } {
  if (!open(a)) return { start: a.actualStart || a.earlyStart, finish: a.actualFinish || a.earlyFinish, pinned: null, logic: false }
  const v = r.analysis.violations.find(x => x.id === a.id) ?? null
  const l = r.analysis.logicDates?.[a.id]
  if (l) return { start: a.actualStart || l.start, finish: l.finish, pinned: v, logic: true }
  // Analyses stored before logicDates: the violation's own logic dates.
  if (!v) return { start: a.actualStart || a.earlyStart, finish: a.earlyFinish, pinned: null, logic: false }
  const finish = v.logicFinish ?? (v.type === 'MFO' || a.activityType === 'milestone' ? v.logicDate : a.earlyFinish)
  return { start: a.actualStart || v.logicStart || (a.activityType === 'milestone' ? v.logicDate : a.earlyStart), finish, pinned: v, logic: true }
}

/**
 * The contract / constraint date a milestone is held to: its own constraint date, else, for the last activity, the
 * required finish the file imposes on the project (P6 Must Finish By).
 */
function contractOf(r: ReportInput, m: Activity): { label: string; date: string } | null {
  const pos = r.analysis.finishMilestone?.id === m.id ? finishPosition(r.analysis) : null
  if (pos?.required?.entered) return { label: 'Required date entered in RunF9', date: pos.required.date }
  const limit = finishLimitOf(m)
  if (limit) return { label: limit.type, date: limit.date }
  if (m.constraintType && m.constraintDate) return { label: m.constraintType, date: m.constraintDate }
  // Analyses stored before the last activity was kept have no name for it: the milestone only when it finishes last.
  const lastId = r.analysis.lastActivity?.id ?? (finishPosition(r.analysis).separate ? null : r.analysis.finishMilestone?.id)
  if (r.analysis.mustFinishBy && lastId === m.id) return { label: MUST_FINISH, date: r.analysis.mustFinishBy }
  return null
}

const MILESTONE_HEAD = ['ID', 'Milestone', 'Baseline', 'Forecast/actual', '', 'Contract / constraint', 'Days late vs contract (cd)', 'Variance vs baseline (cd)', 'Float (wd)']

function milestoneRows(r: ReportInput) {
  return r.activities.filter(a => a.activityType === 'milestone')
    .map(m => ({ m, f: forecastOf(r, m), k: contractOf(r, m) }))
    .sort((x, y) => (x.f.finish || '').localeCompare(y.f.finish || ''))
    .map(({ m, f, k }) => [m.activityId, m.name, d(m.baselineFinish), d(f.finish),
      m.actualFinish ? 'Actual' : f.pinned ? `Forecast by logic (${f.pinned.type} ${d(f.pinned.constraintDate)} overruled)` : f.logic ? `Forecast by logic (${d(m.earlyFinish)} as scheduled; a mandatory constraint upstream is overruled)` : 'Forecast',
      k ? `${k.label} ${d(k.date)}` : '—', k ? signed(calDays(k.date, f.finish)) : '—',
      signed(calDays(m.baselineFinish, f.finish)), open(m) ? m.totalFloat : '—'])
}

/** The driving path to present: traced through constraints that hold it (analysis.drivingPath), else the P6 longest path. */
function drivingPath(r: ReportInput): Activity[] {
  const byId = new Map(r.activities.map(a => [a.id, a]))
  const ids = r.analysis.drivingPath?.ids.length ? r.analysis.drivingPath.ids : r.analysis.longestPath
  return ids.map(id => byId.get(id)).filter((a): a is Activity => !!a && open(a))
}

function executiveSummary(r: ReportInput): string[] {
  const work = r.activities.filter(isWork)
  const done = work.filter(a => !open(a)).length
  const from = r.today || r.schedule.dataDate || new Date().toISOString().slice(0, 10)
  const to = new Date(Date.parse(from) + 14 * DAY).toISOString().slice(0, 10)
  // The same reading of the next two weeks as the Overview: work under way counts, not only what starts.
  const next = nearTermOutlook(r.activities, from, from, Infinity)
  const due = (a: { earlyFinish: string | null }) => !!a.earlyFinish && a.earlyFinish.slice(0, 10) <= to
  const finishing = [...next.inProgress, ...next.starting].filter(due).sort((x, y) => (x.earlyFinish ?? '').localeCompare(y.earlyFinish ?? ''))
  const soon = (title: string, xs: NearTermRow[]) => [`**${title}: ${xs.length || 'none'}**`, '', ...(xs.length ? [cutTable(['ID', 'Activity', 'Start', 'Remaining (wd)', 'Finish', 'Float (wd)'],
    xs.map(a => [a.activityId, a.name, `${d(a.actualStart ?? a.earlyStart)}${a.actualStart ? ' (actual)' : ''}`, a.remainingDuration, d(a.earlyFinish), a.totalFloat]), 15), ''] : [])]
  const path = drivingPath(r)
  const failing = r.dcma.checks.filter(c => c.result === 'fail')
  return [
    ...(r.brief ? ['## 1. Project overview', mdText(r.brief.summary), ''] : ['## 1. Project overview', `${mdText(`${r.schedule.name}, ${r.schedule.version}`)}.`, '']),
    '## 2. Schedule status', ...statusSection(r), '',
    `Progress: ${done} of ${work.length} activities complete (${work.length ? Math.round((100 * done) / work.length) : 0}%).`, '',
    ...(r.comparison ? ['## 3. Since the previous update', ...r.comparison.summary.map(x => `- ${mdText(x)}`), ''] : ['## 3. Since the previous update', r.schedule.sourceType === 'generated' ? `_${NO_VERSION_COMPARISON}_` : '_No earlier upload of this project to compare with._', '']),
    '## 4. Key milestones', cutTable(MILESTONE_HEAD, milestoneRows(r), 15), '',
    '## 5. Driving path (first 10 open activities)', cutTable(['ID', 'Activity', 'Start', 'Finish', 'Float (wd)'], path.map(a => [a.activityId, a.name, d(a.earlyStart), d(a.earlyFinish), a.totalFloat]), 10), '',
    `## 6. Next 14 days (${d(from)}–${d(to)})`, ...soon('Under way', next.inProgress), ...soon('Starting or due to start', next.starting), ...soon('Finishing', finishing),
    '## 7. Issues to resolve',
    ...issues(r, failing),
    ...withBlank(evmMarkdown(r.evm)),
  ]
}

function issues(r: ReportInput, failing: DcmaReport['checks']): string[] {
  const out = [
    ...r.analysis.violations.map(v => `- ${mdText(codeOf(r, v.id))}: mandatory ${v.type === 'MSO' ? 'start' : 'finish'} ${d(v.constraintDate)} overrules logic by ${v.days} work days (logic date ${d(v.logicDate)}).`),
    ...failing.map(c => `- DCMA #${c.id} ${c.name} (${c.metric}): ${mdText(c.explanation)}`),
  ]
  if (r.analysis.recalc?.differing) out.push(`- ${r.analysis.recalc.differing} of ${r.analysis.recalc.compared} open activities carry dates or float in the file that differ from RunF9's recalculation${r.analysis.recalc.precision ? '' : ' by more than 1 day'}.`)
  return out.length ? out : ['_None found._']
}

function codeOf(r: ReportInput, id: string) {
  const a = r.activities.find(x => x.id === id)
  return a ? `${a.activityId} ${a.name}` : id
}

function criticalPath(r: ReportInput): string[] {
  const path = drivingPath(r)
  const opens = r.activities.filter(a => isWork(a) && open(a))
  const opts = r.schedule.options, critical = opens.filter(a => isCriticalBy(a, opts))
  const near = opens.filter(a => a.totalFloat > 0 && a.totalFloat <= 10).sort((x, y) => x.totalFloat - y.totalFloat)
  const constrained = opens.filter(a => constraintText(a))
  // Work the schedule's own rule already calls critical is not also near-critical.
  const nearCritical = near.filter(a => !isCriticalBy(a, opts))
  const preds = new Map<string, Relationship[]>()
  for (const rel of r.relationships) { const l = preds.get(rel.successorId); if (l) l.push(rel); else preds.set(rel.successorId, [rel]) }
  const lf = r.linkFloat ?? null
  // How far the link is from moving its successor: 0 when it drives, an overrun first of all.
  const relGap = (rel: Relationship) => { const l = lf?.find(x => x.from === rel.predecessorId && x.to === rel.successorId && x.type === rel.type); return l ? (l.gap > 0 ? l.gap : Math.min(0, l.freeFloat)) : 1e9 }
  const fmtRel = (p: Relationship) => [p.type, lagText(p.lag, lagIsElapsed(p, opts))].filter(Boolean).join(' ')
  // The relationship that actually drives each path activity: the one from the previous activity on
  // the path; with several between the same pair, the one that drives, else the closest to it.
  const linkInto = (a: Activity, i: number) => {
    const prev = i > 0 ? path[i - 1] : null
    const cands = (preds.get(a.id) || []).filter(x => prev && x.predecessorId === prev.id)
    if (!cands.length) return i === 0 ? 'start' : '—'
    const best = [...cands].sort((x, y) => relGap(x) - relGap(y))[0]
    return fmtRel(best)
  }
  const branches = drivingBranches(r, path)
  const an = r.analysis
  const dp = an.drivingPath
  // The path runs to the last activity, so its two dates are that activity's; the contract milestone's is named apart.
  const pos = finishPosition(an), against = againstRequired(pos), milestone = [pos.lead, pos.beside].find(f => f && !f.last)
  const lastDate: FinishDate = { activity: pos.lastActivity ?? (pos.separate ? null : pos.measured), date: '', finished: false, last: true }
  const flags = new Map((dp?.constraints ?? []).map(c => [c.id, c]))
  const flagText = (c: NonNullable<ScheduleAnalysis['drivingPath']>['constraints'][number]) =>
    c.effect === 'start' ? `path starts at its ${c.type} ${d(c.date)}` : `${c.type} ${d(c.date)} holds it ${c.effect} than logic`
  const p6 = an.longestPath.filter(id => { const a = r.activities.find(x => x.id === id); return a && open(a) }).length
  return [
    '## 1. Summary',
    `- ${dp?.basis === 'logic' ? 'Logic-driven path (mandatory constraints relaxed) to the finish' : 'Longest (driving) path to the finish'}: ${path.length} open activities, from ${path[0] ? mdText(`${path[0].activityId} ${path[0].name}`) : '—'} to ${path.length ? mdText(`${path[path.length - 1].activityId} ${path[path.length - 1].name}`) : '—'}.`,
    ...(dp?.constraints.length ? [`- Constraints on the driving path (flagged in the table): ${dp.constraints.map(c => `${c.code} (${flagText(c)})`).join('; ')}.${p6 < path.length ? ` P6's longest path stops at the constraint (${p6} open ${p6 === 1 ? 'activity' : 'activities'}); the path is traced back through it to the logic that feeds it.` : ''}`] : []),
    ...(dp?.openEnd ? [`- ${dp.openEnd.code} has no successor but drives the project finish (an open end).`] : []),
    `- Critical (${opts?.criticalRule ? criticalText(opts) : 'total float ≤ 0'}): ${critical.length} of ${opens.length} open activities (${opens.length ? Math.round((100 * critical.length) / opens.length) : 0}%).`,
    `- Near-critical (more than 0, up to 10 work days of float): ${nearCritical.length}.`,
    `- ${mdText(cap(finishWho(lastDate)))}. ${FINISH_LABELS.scheduled}: ${d(an.scheduledFinish ?? an.forecastFinish)}; ${FINISH_LABELS.logic.charAt(0).toLowerCase() + FINISH_LABELS.logic.slice(1)}: ${d(an.logicFinish ?? an.forecastFinish)}.`,
    ...(pos.separate && milestone ? [`- ${finishLabel(milestone)}: ${d(milestone.date)}.`] : []),
    ...(pos.lead && against ? [`- ${cap(mdText(finishWho(pos.lead)))} ${pos.lead.finished ? 'finished' : 'is forecast'} ${against}.`] : []),
    ...(pos.projectMissed ? [`- ${mdText(projectMissedLine(pos.projectMissed))}.`] : []),
    `- Lowest float on open work: ${an.minFloat == null ? '—' : num2(an.minFloat)} work days.`,
    `- Out-of-sequence progress scheduled with ${r.analysis.progressMode === 'retained' ? 'retained logic' : 'progress override'}.`,
    '',
    '## 2. Driving path in sequence', tableWith([8])(['#', 'ID', 'Activity', 'Relationship in', 'Duration (wd)', 'Start', 'Finish', 'Float (wd)', 'Constraint'],
      path.map((a, i) => {
        const fc = forecastOf(r, a)
        const k = flags.get(a.id)
        return [i + 1, a.activityId, a.name, linkInto(a, i), a.status === 'in_progress' ? `${num2(a.remainingDuration)} rem.` : a.duration,
          d(fc.start), fc.logic ? `${d(fc.finish)} (logic; ${d(a.earlyFinish)} as scheduled)` : d(fc.finish), a.totalFloat,
          k ? `**${k.type} ${d(k.date)}: ${flagText(k)}**` : fmtDates(constraintText(a))]
      })), '',
    ...(path.some(a => forecastOf(r, a).logic) ? ['_Start/finish: the logic-driven date where an overruled mandatory constraint on or upstream of the activity holds the scheduled date (shown after it)._', ''] : []),
    '## 3. All driving branches to the finish',
    ...(branches ? [
      branches.ties.length
        ? `${branches.links.length} driving relationships reach the finish; ${branches.ties.length} ${branches.ties.length === 1 ? 'activity is' : 'activities are'} driven by more than one tied predecessor (${branches.ties.slice(0, 8).map(x => x.activityId).join(', ')}${branches.ties.length > 8 ? ` and ${branches.ties.length - 8} more` : ''}), so at least ${branches.parallel} tied branches drive the finish. Shortening one tied branch alone does not move the finish.`
        : `${branches.links.length} driving relationships reach the finish along a single chain (no ties).`,
      '',
      table(['Successor', 'Predecessor', 'Relationship', 'Rel. free float (wd)', 'On the path above'], branches.links.map(x => [`${x.succ.activityId} ${x.succ.name}`, `${x.pred.activityId} ${x.pred.name}`, fmtRel(x.rel), x.float, x.onPath ? 'yes' : 'tied branch'])),
      ...([...path.flatMap(p => preds.get(p.id) ?? []), ...branches.links.map(x => x.rel)].some(x => x.lag && lagIsElapsed(x, opts)) ? ['', `_${ELAPSED_NOTE}_`] : []),
    ] : ['_Relationship free float was not calculated for this schedule (no logic)._']), '',
    '## 4. Near-critical activities (more than 0, up to 10 work days of float)', cutTable(['ID', 'Activity', 'Finish', 'Float (wd)'], nearCritical.map(a => [a.activityId, a.name, d(a.earlyFinish), a.totalFloat]), 30), '',
    '## 5. Constraints on open work', table(['ID', 'Activity', 'Constraint', 'Date', 'Float (wd)'], constrained.flatMap(a => [
      ...(a.constraintType && a.constraintDate ? [[a.activityId, a.name, a.constraintType, d(a.constraintDate), a.totalFloat]] : []),
      ...(a.constraint2Type && a.constraint2Date ? [[a.activityId, a.name, `${a.constraint2Type} (second${a.constraintType === 'MSO' || a.constraintType === 'MFO' ? ', not used beside a mandatory one' : ''})`, d(a.constraint2Date), a.totalFloat]] : []),
    ])), '',
    '## 6. Mandatory constraints that overrule logic',
    r.analysis.violations.length ? table(['Activity', 'Type', 'Constraint date', 'Logic date (predecessor-driven)', 'Work days hidden (constraint to logic date)'], r.analysis.violations.map(v => [codeOf(r, v.id), v.type, d(v.constraintDate), d(v.logicDate), v.days])) : '_None._',
  ]
}

/**
 * Every driving relationship (the engine's test, or overrun where a mandatory constraint holds the successor) leading back from the end of the driving
 * path, so tied parallel branches show instead of one arbitrarily chosen chain.
 */
export function drivingBranches(r: Pick<ReportInput, 'activities' | 'relationships' | 'linkFloat'>, path: Activity[]) {
  const lf = r.linkFloat
  if (!lf || !path.length) return null
  const byId = new Map(r.activities.map(a => [a.id, a]))
  const rels = new Map(r.relationships.map(x => [`${x.predecessorId}|${x.successorId}|${x.type}`, x]))
  const into = new Map<string, CpmLinkFloat[]>()
  for (const l of lf) if (l.driving || l.freeFloat < 0) into.set(l.to, [...(into.get(l.to) || []), l])
  const onPath = new Set(path.map(a => a.id))
  const seen = new Set<string>()
  const queue = [path[path.length - 1].id]
  const links: { pred: Activity; succ: Activity; rel: Relationship; float: number; onPath: boolean }[] = []
  const driverCount = new Map<string, number>()
  while (queue.length) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const ins = (into.get(id) || []).filter(l => { const p = byId.get(l.from); return p && open(p) })
    driverCount.set(id, new Set(ins.map(l => l.from)).size)
    for (const l of ins) {
      const pred = byId.get(l.from)!, succ = byId.get(l.to)!
      const rel = rels.get(`${l.from}|${l.to}|${l.type}`) ?? { id: '', scheduleId: '', predecessorId: l.from, successorId: l.to, type: l.type, lag: l.lag }
      links.push({ pred, succ, rel, float: l.freeFloat, onPath: onPath.has(l.from) && onPath.has(l.to) })
      queue.push(l.from)
    }
  }
  const ties = [...driverCount].filter(([, n]) => n > 1).map(([id]) => byId.get(id)!).filter(Boolean)
  // Each extra tied driver at a merge point adds one parallel driving branch.
  const parallel = 1 + [...driverCount.values()].reduce((t, n) => t + Math.max(0, n - 1), 0)
  links.sort((x, y) => Number(y.onPath) - Number(x.onPath) || (x.succ.earlyStart || '').localeCompare(y.succ.earlyStart || '') || x.succ.activityId.localeCompare(y.succ.activityId))
  return { links, ties, parallel }
}

/** Top-level WBS of an activity: the first segment of its WBS path ("CIV.EARTH Earthwork" -> "CIV"). */
const topOfPath = (a: Activity) => (a.wbs || '').trim().split('.')[0].trim().split(/\s+/)[0] || '(no WBS)'

/** The top-level WBS each activity belongs to, by the code and name of the file's own node, with its place in the file. */
function topWbsOf(r: ReportInput): (a: Activity) => { key: string; label: string; place: number } {
  const placed = placeNodes(r.wbs?.nodes ?? [], r.schedule.sourceType === 'ms_xml')
  const nodeOf = (a: Activity) => (a.wbsId ? placed.get(a.wbsId) : undefined)
  const used = r.activities.filter(isWork).map(nodeOf).filter((n): n is PlacedNode => !!n)
  if (!used.length) return a => ({ key: topOfPath(a), label: topOfPath(a), place: 0 })
  const lead = leadLevel(used), place = new Map([...placed.keys()].map((id, i) => [id, i]))
  return a => {
    const n = nodeOf(a), top = n && lineage(n)[lead - 1]
    return top ? { key: top.id, label: nodeLabel(top), place: place.get(top.id)! } : { key: '', label: '(no WBS)', place: placed.size }
  }
}

function wbsRollup(r: ReportInput) {
  const topOf = topWbsOf(r)
  const groups = new Map<string, { top: ReturnType<typeof topOf>; acts: Activity[] }>()
  for (const a of r.activities.filter(isWork)) { const top = topOf(a), g = groups.get(top.key); if (g) g.acts.push(a); else groups.set(top.key, { top, acts: [a] }) }
  return [...groups.values()].map(({ top, acts }) => {
    const fin = acts.map(a => ({ a, f: forecastOf(r, a).finish })).filter(x => x.f)
    const bl = acts.map(a => a.baselineFinish).filter((x): x is string => !!x).sort()
    const forecast = fin.map(x => x.f!).sort().pop() ?? null
    const worst = acts.filter(a => a.baselineFinish).map(a => ({ a, v: calDays(a.baselineFinish, forecastOf(r, a).finish) })).filter(x => x.v != null).sort((x, y) => y.v! - x.v!)[0]
    return { wbs: top.label, place: top.place, n: acts.length, done: acts.filter(a => !open(a)).length, bl: bl[bl.length - 1] ?? null, forecast, v: calDays(bl[bl.length - 1], forecast), late: acts.filter(a => (calDays(a.baselineFinish, forecastOf(r, a).finish) ?? 0) > 0).length, worst }
  // File order; without the file's nodes, the latest first.
  }).sort((x, y) => x.place - y.place || (y.v ?? -1e9) - (x.v ?? -1e9) || x.wbs.localeCompare(y.wbs))
}

function variance(r: ReportInput): string[] {
  const work = r.activities.filter(isWork)
  const withBl = work.filter(a => a.baselineFinish)
  const rows = withBl.map(a => {
    const { start: s, finish: f } = forecastOf(r, a)
    return { a, startVar: calDays(a.baselineStart, s), finishVar: calDays(a.baselineFinish, f), f, s }
  })
  const late = rows.filter(x => (x.finishVar ?? 0) > 0).sort((x, y) => (y.finishVar ?? 0) - (x.finishVar ?? 0))
  const early = rows.filter(x => (x.finishVar ?? 0) < 0)
  // Every activity, latest against baseline first; activities without a baseline last.
  const all = work.map(a => {
    const { start: s, finish: f } = forecastOf(r, a)
    return { a, startVar: calDays(a.baselineStart, s), finishVar: calDays(a.baselineFinish, f), f, s }
  }).sort((x, y) => (x.finishVar == null ? 1 : 0) - (y.finishVar == null ? 1 : 0) || (y.finishVar ?? 0) - (x.finishVar ?? 0) || x.a.activityId.localeCompare(y.a.activityId))
  const c = r.comparison
  const w = r.windows
  const topOf = topWbsOf(r)
  const shown = all.slice(0, MAX_ACTIVITY_ROWS), cut = all.length - shown.length
  const lag = (n: number, elapsed?: boolean) => (elapsed && n ? `${num2(n)}ed` : num2(n))
  const anyElapsed = !!c && [...c.logicAdded, ...c.logicDeleted, ...c.lagChanged].slice(0, 40).some(x => x.elapsed || ('beforeElapsed' in x && x.beforeElapsed))
  return [
    '## 1. Overall variance', ...statusSection(r), '',
    withBl.length ? `${withBl.length} of ${work.length} activities have a baseline (${baselineLine(r).replace(/^Baseline:\s*/, '')}): ${late.length} forecast or finished late, ${early.length} early, ${withBl.length - late.length - early.length} on time.`
      : `${r.analysis.baseline?.note ?? 'The file carries no baseline dates.'} Activity variance cannot be measured. Mark an upload of this project as Baseline, or export the project baseline into the update (P6: assign the project baseline before export), to enable this report.`,
    '',
    '## 2. Milestones: baseline, contract and forecast', table(MILESTONE_HEAD, milestoneRows(r)),
    '', '_Days late vs contract: forecast (or actual) minus the milestone\'s constraint date, or for the last activity the file\'s Must Finish By; + = late._', '',
    '## 3. Finish variance by top-level WBS', table(['WBS', 'Activities', 'Complete', 'Latest baseline finish', 'Latest forecast finish', 'Finish variance (cd)', 'Activities late', 'Worst activity'],
      wbsRollup(r).map(g => [g.wbs, g.n, g.done, d(g.bl), d(g.forecast), signed(g.v), g.late, g.worst && g.worst.v! > 0 ? `${g.worst.a.activityId} (${signed(g.worst.v)})` : '—'])), '',
    ...(withBl.length ? [`## 4. Activities finishing latest against baseline (${cut ? `first ${shown.length} of ${all.length}` : `all ${all.length}`} activities, by finish variance)`, ...(cut ? [`_The ${shown.length} latest against baseline are listed. The Excel downloads of this schedule have all ${all.length}._`, ''] : []), table(['ID', 'Activity', 'WBS', 'BL start', 'Start', 'Start var (cd)', 'BL finish', 'Finish', 'Finish var (cd)', 'Float (wd)'],
      shown.map(x => [x.a.activityId, x.a.name, topOf(x.a).label, d(x.a.baselineStart), d(x.s), signed(x.startVar), d(x.a.baselineFinish), d(x.f), signed(x.finishVar), open(x.a) ? x.a.totalFloat : 'done']))]
      // Without a baseline every variance would be a dash: say so instead of listing every activity.
      : ['## 4. Activities finishing latest against baseline', '_No activity has a baseline date, so there is no variance to list._']), '',
    '## 5. Change since the previous update',
    ...(c ? [
      `Compared with ${mdText(c.before.version)} (data date ${d(c.before.dataDate)}).`, '',
      ...c.summary.map(x => `- ${mdText(x)}`), '',
      '### Duration and constraint changes', cutTable(['ID', 'Activity', 'Change', 'Before', 'After', 'Delta'], c.changes.filter(x => x.field === 'duration' || x.field === 'constraint' || x.field === 'calendar').map(x => [x.code, x.name, x.field, x.before, x.after, signed(x.delta)]), 30), '',
      '### Largest float erosion', cutTable(['ID', 'Activity', 'Float before (wd)', 'Float after (wd)', 'Change'], c.floatErosion.map(x => [x.code, x.name, x.before, x.after, x.delta]), 20), '',
      '### Logic changes', cutTable(['Change', 'Predecessor', 'Successor', 'Type', 'Lag'], [
        ...c.logicAdded.map(x => ['added', x.pred, x.succ, x.type, lag(x.lag, x.elapsed)]), ...c.logicDeleted.map(x => ['deleted', x.pred, x.succ, x.type, lag(x.lag, x.elapsed)]),
        ...c.lagChanged.map(x => ['lag changed', x.pred, x.succ, x.type, `${lag(x.before, x.beforeElapsed)} → ${lag(x.after, x.elapsed)}`])], 40), '',
      ...(anyElapsed ? [`_${ELAPSED_NOTE}_`, ''] : []),
      ...(c.actualsRewritten.length ? ['### Actual dates rewritten after they were reported', table(['ID', 'Activity', 'Field', 'Before', 'After'], c.actualsRewritten.map(x => [x.code, x.name, x.field, d(String(x.before)), d(String(x.after))]))] : []),
    ] : r.schedule.sourceType === 'generated' ? [`_${NO_VERSION_COMPARISON}_`] : ['_No earlier upload of this project. Upload the next update with the same P6 project ID (or MS Project title) to see what changed._']),
    ...(w && w.windows.length ? [
      '', '## 6. Windows analysis', ...windowsMarkdown(w, d), '',
      '## 7. Driving-path float and execution trend', 'Finish-milestone total float (the driving path\'s float), lowest float, BEI and missed tasks (baseline finishes before each data date) per update.', '',
      ...trendMarkdown(w.trend, d),
    ] : []),
    ...withBlank(evmMarkdown(r.evm, r.evmTrend)),
  ]
}

/** A section preceded by a blank line, or nothing. */
const withBlank = (lines: string[]) => (lines.length ? ['', ...lines] : [])

/**
 * QA/QC section 5: every activity whose file dates or float differ from RunF9's recalculation, with
 * file vs RunF9 ES/EF/LS/LF/TF; the count in the text is the number of rows. Analyses stored before
 * every difference was kept hold at most 10, which the text says.
 */
export function recalcSection(rc: NonNullable<ReportInput['analysis']['recalc']>): string {
  /** Both dates, with their times where only the time differs */
  const pair = (f: string | null | undefined, p: string | null | undefined) => (f && p ? datePair(f, p) : [d(f), d(p)])
  const cut = Math.max(0, rc.samples.length - MAX_ACTIVITY_ROWS)
  const rows = rc.samples.slice(0, MAX_ACTIVITY_ROWS).map(x => [
    x.code, x.name, ...pair(x.fileStart, x.runf9Start), ...pair(x.fileFinish, x.runf9Finish), ...pair(x.fileLateStart, x.runf9LateStart),
    ...pair(x.fileLateFinish, x.runf9LateFinish), x.fileFloat ?? '—', x.runf9Float ?? '—',
  ])
  const head = rc.samples.length === rc.differing
    ? `${rc.differing} of ${rc.compared} open activities differ${rc.precision ? '' : ' by more than 1 day'} in early/late dates or total float${!rc.differing ? '' : cut ? `; the first ${rows.length} are listed. The download "File vs RunF9" has all of them` : '; all are listed'}.`
    : `${rc.differing} of ${rc.compared} open activities differ by more than 1 day in finish or total float. This upload was analyzed before every difference was kept, so only ${rc.samples.length} are listed; upload the file again to list all ${rc.differing}.`
  return rows.length
    ? `${head}\n\n${table(['ID', 'Activity', 'File ES', 'RunF9 ES', 'File EF', 'RunF9 EF', 'File LS', 'RunF9 LS', 'File LF', 'RunF9 LF', 'File TF', 'RunF9 TF'], rows)}`
    : head
}

function qaqc(r: ReportInput): string[] {
  const fail = r.dcma.checks.filter(c => c.result === 'fail')
  return [
    '## 1. Score', `${r.dcma.passed} of ${r.dcma.applicable} applicable DCMA 14-point checks pass (score ${r.dcma.score}). Checks that cannot be evaluated are marked n/a and excluded.`, '',
    '## 2. DCMA 14-point results', table(['#', 'Check', 'Metric', 'Threshold', 'Result'], r.dcma.checks.map(c => [c.id, c.name, c.metric, c.threshold, c.result.toUpperCase()])), '',
    '## 3. Findings and the activities involved',
    ...(fail.length ? fail.map(c => `- **#${c.id} ${c.name} (${c.metric}).** ${mdText(c.explanation)}${c.offenders.length ? ` Activities (${c.offenders.length}): ${mdText(c.offenders.join(', '))}.` : ''}`) : ['_All applicable checks pass._']), '',
    '## 4. Mandatory constraints that overrule logic',
    r.analysis.violations.length ? table(['Activity', 'Type', 'Constraint date', 'Logic date', 'Work days hidden'], r.analysis.violations.map(v => [codeOf(r, v.id), v.type, d(v.constraintDate), d(v.logicDate), v.days])) : '_None._', '',
    '## 5. File vs RunF9 recalculation',
    r.analysis.recalc ? recalcSection(r.analysis.recalc) : '_The file carried no calculated dates, so RunF9 scheduled it from logic; there is nothing to compare._', '',
    '## 6. Data questions for the scheduler',
    ...(r.dataQuestions?.length ? r.dataQuestions.slice(0, 30).map(q => `- (${q.severity}) ${mdText(`${q.question}${q.activityCodes?.length ? ` [${q.activityCodes.slice(0, 8).join(', ')}${q.activityCodes.length > 8 ? ` and ${q.activityCodes.length - 8} more` : ''}]` : ''}`)}`) : ['_None._']), ...((r.dataQuestions?.length ?? 0) > 30 ? ['', `_and ${r.dataQuestions!.length - 30} more._`] : []), '',
    '## 7. Reviewer disposition',
    ...reviewMarkdown(r.review, { dcma: r.dcma.checks.map(c => ({ id: c.id, name: c.name, result: c.result })), questions: (r.dataQuestions ?? []).filter(q => q.id).map(q => ({ id: q.id!, question: q.question })) }),
  ]
}

/**
 * "Edits made in RunF9": every change made to the uploaded schedule inside RunF9, with who, when,
 * before/after and the reason, so a report never presents an edited network as the contractor's file.
 * Empty string when there are none.
 */
export function editsSection(edits: { label: string; before: string; after: string; reason: string; by: string; byName?: string | null; at: string; status: 'applied' | 'skipped'; note?: string; source?: string }[],
  reverted: { reason: string; at: string; revertedAt: string | null; revertReason: string | null; change: { kind: string } }[] = [],
  /** false when the report is on the schedule as submitted: the edits are listed but not in its figures */
  inFigures = true): string {
  if (!edits.length && !reverted.length) return ''
  const applied = edits.filter(e => e.status === 'applied')
  const skipped = edits.filter(e => e.status === 'skipped')
  return fmtDates([
    '## Edits made in RunF9',
    inFigures
      ? `The forecast, float and driving path in this report include ${applied.length} edit${applied.length === 1 ? '' : 's'} made in RunF9 to the uploaded file (a what-if scenario; the original file is unchanged and kept with its SHA-256).`
      : `This report is on the schedule as submitted: its forecast, float and driving path do NOT include the ${applied.length} edit${applied.length === 1 ? '' : 's'} made in RunF9 listed below (a what-if scenario).`, '',
    table(['Date', 'By', 'Change', 'Before', 'After', 'Reason', 'Source'], applied.map(e => [d(e.at), e.byName || e.by, e.label, e.before, e.after, e.reason, e.source === 'recovery' ? 'Recovery option' : 'Manual'])),
    ...(skipped.length ? ['', `${skipped.length} edit${skipped.length === 1 ? ' no longer applies' : 's no longer apply'}: ${skipped.map(e => `${e.label} (${e.note ?? 'not applicable'})`).join('; ')}.`] : []),
    ...(reverted.length ? ['', `${reverted.length} earlier edit${reverted.length === 1 ? ' was' : 's were'} reverted: ${reverted.map(e => `${e.change.kind.replace('_', ' ')} edit of ${d(e.at)} reverted ${d(e.revertedAt)}${e.revertReason ? ` (${e.revertReason})` : ''}`).join('; ')}.`] : []),
  ].join('\n'))
}

/**
 * The deterministic, evidence sections an AI-written report must still carry (appended to it):
 * provenance, and per type the windows / trend (variance), driving branches (critical path) and the
 * reviewer's dispositions (QA/QC).
 */
export function reportSupplement(type: string, r: ReportInput): string {
  const out: string[] = [`**${mdText(baselineLine(r)).replace(/\.?$/, '.')}** Variance, milestone and activity tables, BEI and missed tasks all measure against this baseline.`, '']
  if (type === 'variance' && r.windows?.windows.length) out.push('## Windows analysis (RunF9 calculation)', ...windowsMarkdown(r.windows, d), '', '## Driving-path float and execution trend', ...trendMarkdown(r.windows.trend, d), '')
  if (type === 'variance' || type === 'executive_summary') { const e = evmMarkdown(r.evm, type === 'variance' ? r.evmTrend : null); if (e.length) out.push(...e, '') }
  if (type === 'qa_qc') out.push('## Reviewer disposition', ...reviewMarkdown(r.review, { dcma: r.dcma.checks.map(c => ({ id: c.id, name: c.name, result: c.result })), questions: (r.dataQuestions ?? []).filter(q => q.id).map(q => ({ id: q.id!, question: q.question })) }), '')
  if (r.provenance) out.push(...provenanceMarkdown(r.provenance))
  return fmtDates(out.join('\n'))
}

export function buildReport(type: string, r: ReportInput): string {
  const t = (type in REPORT_TITLES ? type : 'executive_summary') as ReportType
  const body = t === 'critical_path' ? criticalPath(r) : t === 'variance' ? variance(r) : t === 'qa_qc' ? qaqc(r) : executiveSummary(r)
  // Analysis reasons, variance basis, comparisons and findings carry ISO dates; people read MM/DD/YYYY.
  return fmtDates([
    `# ${REPORT_TITLES[t]} — ${mdText(`${r.schedule.name} (${r.schedule.version})`)}`, '',
    `_Prepared by RunF9 from the schedule data (no AI model). Data date ${d(r.schedule.dataDate)}. Dates MM/DD/YYYY; variances in calendar days (cd); float and durations in work days (wd)._`, '',
    `**${mdText(baselineLine(r)).replace(/\.?$/, '.')}** Every variance, milestone and activity table, BEI and missed tasks in this report measure against this baseline.`, '',
    ...(r.provenance ? provenanceMarkdown(r.provenance) : []),
    ...body,
  ].join('\n'))
}
