// DCMA 14-Point Schedule Assessment.
//
// Population (unless a check says otherwise): incomplete, non-summary, non-LOE activities.
// "Incomplete" = no actualFinish, status !== 'complete' and percentComplete < 100.
// Total float: the stored totalFloat values are used; when NO activity carries a totalFloat and a
// projectStart (or dataDate) is available, float is computed with runCpm instead.
// Checks that cannot be evaluated (missing baselines, data date, etc.) are 'n/a' and are excluded
// from `applicable`; score = round(100 * passed / applicable), 0 when nothing is applicable.

import { CONSTRAINT_TYPES } from '@/lib/planning/types'
import type {
  AnalyzableActivity,
  AnalyzableSchedule,
  ConstraintType,
  CpmActivity,
  CpmInput,
  CpmResult,
  DcmaCheck,
  DcmaReport,
  WorkCalendar,
} from '@/lib/planning/types'
import { runCpm } from '@/lib/planning/cpm'
import { defaultCalendar, isValidDate, toDayNumber, workDaysBetween } from '@/lib/planning/calendar'
import { pickFinishCandidate } from '@/lib/analysis/finish-milestone'
import { fmtDate } from '@/lib/format'

export const HIGH_FLOAT_DAYS = 44
export const HIGH_DURATION_DAYS = 44
export const CP_TEST_DAYS = 600

/**
 * Thresholds an organization may tune to its own standard (Organization → Policies). Defaults are
 * the published DCMA 14-point values; every report states the threshold it was judged against.
 */
export interface DcmaRules {
  /** Checks 1, 3, 5, 6, 8, 11: maximum share of offending activities (%) */
  maxPct: number
  /** Check 4: minimum share of finish-to-start relationships (%) */
  minFsPct: number
  /** Check 6: total float above this many work days counts as high */
  highFloatDays: number
  /** Check 8: remaining duration above this many work days counts as high */
  highDurationDays: number
  /** Checks 13 and 14: minimum CPLI and BEI */
  indexTarget: number
}

export const DEFAULT_DCMA_RULES: DcmaRules = { maxPct: 5, minFsPct: 90, highFloatDays: HIGH_FLOAT_DAYS, highDurationDays: HIGH_DURATION_DAYS, indexTarget: 0.95 }

export function normalizeDcmaRules(raw: unknown): DcmaRules {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = (k: keyof DcmaRules, lo: number, hi: number, step = 1) => {
    // An emptied field arrives as '', null or 0 (Number('') in the form); no range admits 0, so all
    // of them, like any non-numeric value, mean "not set" and fall back to the default.
    const x = r[k]
    const v = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN
    return Number.isFinite(v) && v !== 0 ? Math.min(hi, Math.max(lo, Math.round(v / step) / Math.round(1 / step))) : DEFAULT_DCMA_RULES[k]
  }
  return { maxPct: n('maxPct', 1, 25), minFsPct: n('minFsPct', 50, 100), highFloatDays: n('highFloatDays', 10, 260), highDurationDays: n('highDurationDays', 5, 260), indexTarget: n('indexTarget', 0.8, 1, 0.01) }
}
const HARD_CONSTRAINTS = new Set(['MSO', 'MFO', 'SO', 'FO', 'SNLT', 'FNLT'])
const CONSTRAINT_LABEL: Record<string, string> = {
  SNET: 'Start On or After', SNLT: 'Start On or Before', FNET: 'Finish On or After', FNLT: 'Finish On or Before',
  SO: 'Start On', FO: 'Finish On', MSO: 'Mandatory Start', MFO: 'Mandatory Finish',
}

/**
 * Complete = an actual finish, status complete, or 100% where the file states no status. The status
 * the file gives wins over percent complete: an out-of-range percent clamped to 100 on import must not
 * turn a not-started (or in-progress) activity into a completed one.
 */
export function isCompleteActivity(a: AnalyzableActivity): boolean {
  if (a.actualFinish || a.status === 'complete') return true
  if (a.status === 'not_started' || a.status === 'in_progress') return false
  return (a.percentComplete ?? 0) >= 100
}

/**
 * The one rounding of an index (BEI) used everywhere — status text, the DCMA table, reports and the
 * trend: 2 decimals, half up (0.945 -> 0.95, 0.9449 -> 0.94). Pass/fail is judged on the rounded value,
 * so the number shown and the result always agree.
 */
export function roundIndex(v: number): number {
  return Math.floor(v * 100 + 0.5 + 1e-9) / 100
}
export function fmtIndex(v: number): string {
  return roundIndex(v).toFixed(2)
}

/**
 * DCMA #11 / #14 population: tasks only. Milestones (start milestones such as NTP included), level of
 * effort and WBS summaries are excluded from both the numerator and the denominator.
 */
function isExecutionTask(a: AnalyzableActivity): boolean {
  return a.type === 'task'
}

function isScheduled(a: AnalyzableActivity): boolean {
  return a.type !== 'summary' && a.type !== 'loe'
}

/** Normalise constraint strings like "Must Start On" / "CS_MSO" to a ConstraintType. */
export function normalizeConstraintType(t: string | null | undefined): ConstraintType | null {
  if (!t) return null
  const raw = t.toUpperCase().trim()
  // P6 XER codes: CS_MSO / CS_MEO are "Start On" / "Finish On", not the mandatory types.
  if (raw === 'CS_MSO') return 'SO'
  if (raw === 'CS_MEO') return 'FO'
  const u = raw.replace(/^CS_/, '')
  if ((CONSTRAINT_TYPES as readonly string[]).includes(u)) return u as ConstraintType
  const words: Record<string, ConstraintType> = {
    // Primavera P6 XER codes (CS_ prefix stripped)
    MANDSTART: 'MSO', MANDFIN: 'MFO', MANDFINISH: 'MFO', MEOA: 'FNET', MEOB: 'FNLT', MSOA: 'SNET', MSOB: 'SNLT', MEO: 'FO',
    'START ON': 'SO', 'FINISH ON': 'FO', 'MANDATORY START': 'MSO', 'MANDATORY FINISH': 'MFO',
    'START ON OR AFTER': 'SNET', 'START ON OR BEFORE': 'SNLT', 'FINISH ON OR AFTER': 'FNET', 'FINISH ON OR BEFORE': 'FNLT',
    'MUST START ON': 'MSO', 'MUST FINISH ON': 'MFO', 'START NO EARLIER THAN': 'SNET', 'START NO LATER THAN': 'SNLT',
    'FINISH NO EARLIER THAN': 'FNET', 'FINISH NO LATER THAN': 'FNLT',
  }
  return words[u] ?? null
}

/** Build a CPM input from an analyzable schedule (summary and LOE activities are dropped). */
export function scheduleToCpmInput(s: AnalyzableSchedule): CpmInput | null {
  const projectStart = s.projectStart || s.dataDate
  if (!isValidDate(projectStart)) return null
  const activities: CpmActivity[] = []
  const ids = new Set<string>()
  for (const a of s.activities) {
    if (!isScheduled(a)) continue
    ids.add(a.id)
    const ct = normalizeConstraintType(a.constraint?.type)
    activities.push({
      id: a.id,
      code: a.code,
      name: a.name,
      duration: a.duration,
      remaining: a.remaining,
      calendarId: a.calendarId ?? undefined,
      type: a.type === 'milestone' ? 'milestone' : 'task',
      constraint: ct && isValidDate(a.constraint?.date) ? { type: ct, date: a.constraint!.date! } : undefined,
      actualStart: a.actualStart ?? null,
      actualFinish: a.actualFinish ?? null,
    })
  }
  return {
    projectStart,
    dataDate: isValidDate(s.dataDate) ? s.dataDate : undefined,
    activities,
    links: s.links.filter((l) => ids.has(l.from) && ids.has(l.to)),
    calendars: s.calendars,
    defaultCalendarId: s.defaultCalendarId ?? undefined,
  }
}

function pct(n: number, d: number): string {
  return `${d === 0 ? '0.0' : ((100 * n) / d).toFixed(1)}%`
}

/** Every offender, de-duplicated (screens truncate with an accurate "and N more"). */
function cap(codes: string[]): string[] {
  return Array.from(new Set(codes))
}

/** Index shown to 2 decimals without rounding a failing value up to the threshold (0.9496 -> 0.94). */
function indexText(v: number, ok: boolean, target: number): string {
  const t = v.toFixed(2)
  return !ok && Number(t) >= target ? (Math.floor(v * 100) / 100).toFixed(2) : t
}

/**
 * Execution against the baseline as of the data date (DCMA #11 Missed Tasks and #14 BEI): tasks
 * baselined to finish strictly BEFORE the data date vs baselined tasks actually finished (DCMA convention:
 * milestones, LOE and summaries are excluded from numerator and denominator alike). Both sides count
 * the same population, tasks with a baseline finish: a completed task with no baseline (added after
 * the baseline) is reported as `unbaselinedCompleted`, not counted, or it would mask missed work. The data date is the
 * first day of the remaining work, so work baselined to finish on it is not yet due (DCMA guidance). Null when it cannot be measured
 * (no data date, no baselines, a fresh baseline, or nothing due yet).
 */
export function baselineExecution(activities: AnalyzableActivity[], dataDate: string | null | undefined): { due: number; missed: number; completed: number; unbaselinedCompleted: number; bei: number; dueCodes: string[]; missedCodes: string[]; openDueCodes: string[] } | null {
  if (!isValidDate(dataDate)) return null
  const all = activities.filter(isExecutionTask)
  const withBaseline = all.filter((a) => isValidDate(a.baselineFinish))
  const firstBaseline = withBaseline.map((a) => (isValidDate(a.baselineStart) ? a.baselineStart! : a.baselineFinish!)).sort()[0]
  if (!firstBaseline || toDayNumber(dataDate) <= toDayNumber(firstBaseline)) return null
  const due = withBaseline.filter((a) => toDayNumber(a.baselineFinish!) < toDayNumber(dataDate))
  if (!due.length) return null
  const missed = due.filter((a) => !isValidDate(a.actualFinish) || toDayNumber(a.actualFinish) > toDayNumber(a.baselineFinish!))
  const completed = withBaseline.filter(isCompleteActivity).length
  const unbaselinedCompleted = all.filter((a) => !isValidDate(a.baselineFinish) && isCompleteActivity(a)).length
  return {
    due: due.length, missed: missed.length, completed, unbaselinedCompleted, bei: completed / due.length,
    dueCodes: due.map((a) => a.code), missedCodes: missed.map((a) => a.code), openDueCodes: due.filter((a) => !isCompleteActivity(a)).map((a) => a.code),
  }
}

function plural(n: number, one: string, many = one + 's'): string {
  return `${n} ${n === 1 ? one : many}`
}

export function runDcma(s: AnalyzableSchedule, rules: Partial<DcmaRules> = {}): DcmaReport {
  const R = normalizeDcmaRules(rules)
  const all = s.activities.filter(isScheduled)
  const byId = new Map(all.map((a) => [a.id, a]))
  const pop = all.filter((a) => !isCompleteActivity(a))
  const popIds = new Set(pop.map((a) => a.id))
  const dataDate = isValidDate(s.dataDate) ? s.dataDate : null
  const calById = new Map<string, WorkCalendar>(s.calendars.map((c) => [c.id, c]))
  const defaultCal = (s.defaultCalendarId && calById.get(s.defaultCalendarId)) || s.calendars[0] || defaultCalendar()

  // Links between real (non-summary, non-LOE) activities
  const links = s.links.filter((l) => byId.has(l.from) && byId.has(l.to))
  const hasPred = new Set(links.map((l) => l.to))
  const hasSucc = new Set(links.map((l) => l.from))

  // CPM (lazy)
  let cpmCache: CpmResult | null | undefined
  const cpm = (): CpmResult | null => {
    if (cpmCache !== undefined) return cpmCache
    const inp = scheduleToCpmInput(s)
    try {
      cpmCache = inp && inp.activities.length ? runCpm(inp) : null
    } catch {
      cpmCache = null
    }
    return cpmCache
  }
  const storedTf = all.some((a) => a.totalFloat !== null && a.totalFloat !== undefined)
  const tfOf = (a: AnalyzableActivity): number | null => {
    if (storedTf) return a.totalFloat ?? null
    return cpm()?.times[a.id]?.totalFloat ?? null
  }
  const efOf = (a: AnalyzableActivity): string | null =>
    (isValidDate(a.earlyFinish) ? a.earlyFinish : null) ?? cpm()?.times[a.id]?.earlyFinish ?? null

  const checks: DcmaCheck[] = []
  const add = (c: DcmaCheck) => checks.push(c)
  function na(id: number, name: string, threshold: string, why: string): DcmaCheck {
    return { id, name, metric: 'n/a', threshold, result: 'n/a', offenders: [], explanation: why }
  }

  /* 1. Logic */
  {
    const esOf = (a: AnalyzableActivity) => (isValidDate(a.earlyStart) ? a.earlyStart : null) ?? cpm()?.times[a.id]?.earlyStart ?? null
    const byStart = (a: AnalyzableActivity) => { const d = esOf(a); return d ? toDayNumber(d) : 0 }
    const byFinish = (a: AnalyzableActivity) => { const d = efOf(a); return d ? toDayNumber(d) : 0 }
    // Exempt the project's single start and single finish. They are chosen among ALL activities, so
    // once the start milestone (e.g. NTP) is complete no open dangling activity inherits its
    // exemption; the finish prefers a milestone, so a dangling last task is still reported.
    const allNoPred = all.filter((a) => !hasPred.has(a.id))
    const allNoSucc = all.filter((a) => !hasSucc.has(a.id))
    const exemptStart = allNoPred.length ? allNoPred.reduce((m, a) => (byStart(a) < byStart(m) ? a : m)) : null
    const finishPool = allNoSucc.some((a) => a.type === 'milestone') ? allNoSucc.filter((a) => a.type === 'milestone') : allNoSucc
    const exemptFinish = finishPool.length ? finishPool.reduce((m, a) => (byFinish(a) >= byFinish(m) ? a : m)) : null
    const offenders = pop.filter((a) => (!hasPred.has(a.id) && a !== exemptStart) || (!hasSucc.has(a.id) && a !== exemptFinish))
    if (!pop.length) add(na(1, 'Logic', `≤ ${R.maxPct}%`, 'There are no open activities to test for missing logic.'))
    else {
      const ok = offenders.length / pop.length <= R.maxPct / 100
      add({
        id: 1, name: 'Logic', metric: pct(offenders.length, pop.length), basis: `${offenders.length} of ${pop.length} open activities`, threshold: `≤ ${R.maxPct}%`, result: ok ? 'pass' : 'fail',
        offenders: cap(offenders.map((a) => a.code)),
        explanation: offenders.length === 0
          ? 'Every open activity has both a predecessor and a successor, so delays will flow through the network.'
          : `${plural(offenders.length, 'open activity', 'open activities')} ${offenders.length === 1 ? 'is' : 'are'} missing a predecessor or successor, so a slip there will not move the dates that depend on it.`,
      })
    }
  }

  /* 2-4: relationship checks on links into open activities */
  const openLinks = links.filter((l) => popIds.has(l.to))
  const codeOf = (id: string) => byId.get(id)?.code ?? id
  {
    const leads = openLinks.filter((l) => l.lag < 0)
    if (!openLinks.length) add(na(2, 'Leads', '0', 'There are no relationships into open activities to test for leads.'))
    else add({
      id: 2, name: 'Leads', metric: String(leads.length), threshold: '0', result: leads.length === 0 ? 'pass' : 'fail',
      offenders: cap(leads.map((l) => codeOf(l.to))),
      explanation: leads.length === 0
        ? 'No relationships use negative lag, so successors never start before their predecessors logically allow.'
        : `${plural(leads.length, 'relationship')} ${leads.length === 1 ? 'uses' : 'use'} a negative lag (lead), which hides overlap assumptions and distorts the critical path; model the overlap with SS/FF logic instead.`,
    })
    const lags = openLinks.filter((l) => l.lag > 0)
    if (!openLinks.length) add(na(3, 'Lags', `≤ ${R.maxPct}%`, 'There are no relationships into open activities to test for lags.'))
    else add({
      id: 3, name: 'Lags', metric: pct(lags.length, openLinks.length), threshold: `≤ ${R.maxPct}%`,
      result: lags.length / openLinks.length <= R.maxPct / 100 ? 'pass' : 'fail',
      offenders: cap(lags.map((l) => codeOf(l.to))),
      explanation: lags.length / openLinks.length <= R.maxPct / 100
        ? 'Lags are used sparingly, so waiting time is mostly shown as real activities.'
        : `${pct(lags.length, openLinks.length)} of relationships carry a positive lag; replace lags like cure time or review periods with explicit activities so they can be statused.`,
    })
    const fsCount = openLinks.filter((l) => l.type === 'FS').length
    if (!openLinks.length) add(na(4, 'Relationship types', `≥ ${R.minFsPct}% FS`, 'There are no relationships into open activities to test.'))
    else {
      const ok = fsCount / openLinks.length >= R.minFsPct / 100
      add({
        id: 4, name: 'Relationship types', metric: `${pct(fsCount, openLinks.length)} FS`, threshold: `≥ ${R.minFsPct}% FS`, result: ok ? 'pass' : 'fail',
        offenders: cap(openLinks.filter((l) => l.type !== 'FS').map((l) => codeOf(l.to))),
        explanation: ok
          ? 'Most logic is finish-to-start, which keeps the sequence easy to read and the critical path reliable.'
          : `Only ${pct(fsCount, openLinks.length)} of relationships are finish-to-start; heavy use of SS/FF/SF makes the critical path harder to trace and can hide gaps.`,
      })
    }
  }

  /* 5. Hard constraints */
  {
    const hard = pop.filter((a) => {
      const t = normalizeConstraintType(a.constraint?.type)
      return !!t && HARD_CONSTRAINTS.has(t)
    })
    if (!pop.length) add(na(5, 'Hard constraints', `≤ ${R.maxPct}%`, 'There are no open activities to test for constraints.'))
    else {
      const ok = hard.length / pop.length <= R.maxPct / 100
      add({
        id: 5, name: 'Hard constraints', metric: pct(hard.length, pop.length), basis: `${hard.length} of ${pop.length} open activities`, threshold: `≤ ${R.maxPct}%`, result: ok ? 'pass' : 'fail',
        offenders: cap(hard.map((a) => a.code)),
        explanation: ok
          ? 'Few activities are pinned by hard constraints, so dates are driven by logic rather than typed in.'
          : `${plural(hard.length, 'activity', 'activities')} ${hard.length === 1 ? 'uses' : 'use'} a hard constraint (MSO/MFO/SNLT/FNLT) that overrides logic and can mask real float.`,
      })
    }
  }

  /* 6/7. Float */
  {
    const withTf = pop.map((a) => ({ a, tf: tfOf(a) })).filter((x): x is { a: AnalyzableActivity; tf: number } => x.tf !== null)
    if (!withTf.length) {
      add(na(6, 'High float', `≤ ${R.maxPct}% with TF > ${R.highFloatDays}d`, 'Total float is not available (no stored float and no project start to compute it).'))
      add(na(7, 'Negative float', '0', 'Total float is not available (no stored float and no project start to compute it).'))
    } else {
      const high = withTf.filter((x) => x.tf > R.highFloatDays)
      const okH = high.length / withTf.length <= R.maxPct / 100
      add({
        id: 6, name: 'High float', metric: pct(high.length, withTf.length), basis: `${high.length} of ${withTf.length} open activities`, threshold: `≤ ${R.maxPct}% with TF > ${R.highFloatDays}d`, result: okH ? 'pass' : 'fail',
        offenders: cap(high.map((x) => x.a.code)),
        explanation: okH
          ? `Few activities have more than ${R.highFloatDays} days of float, which suggests the logic is reasonably complete.`
          : `${plural(high.length, 'activity', 'activities')} ${high.length === 1 ? 'has' : 'have'} more than ${R.highFloatDays} work days of float, usually a sign of missing successors or unrealistic logic.`,
      })
      const neg = withTf.filter((x) => x.tf < 0)
      add({
        id: 7, name: 'Negative float', metric: String(neg.length), threshold: '0', result: neg.length === 0 ? 'pass' : 'fail',
        offenders: cap(neg.map((x) => x.a.code)),
        explanation: neg.length === 0
          ? 'No activity has negative float, so the schedule currently supports its imposed dates.'
          : `${plural(neg.length, 'activity', 'activities')} ${neg.length === 1 ? 'has' : 'have'} negative float, meaning the current plan cannot meet a constraint or deadline without recovery.`,
      })
    }
  }

  /* 8. High duration */
  {
    const tasks = pop.filter((a) => a.type === 'task')
    const long = tasks.filter((a) => (a.remaining ?? a.duration) > R.highDurationDays)
    if (!tasks.length) add(na(8, 'High duration', `≤ ${R.maxPct}% with remaining > ${R.highDurationDays}d`, 'There are no open tasks to test for duration.'))
    else {
      const ok = long.length / tasks.length <= R.maxPct / 100
      add({
        id: 8, name: 'High duration', metric: pct(long.length, tasks.length), threshold: `≤ ${R.maxPct}% with remaining > ${R.highDurationDays}d`,
        result: ok ? 'pass' : 'fail', offenders: cap(long.map((a) => a.code)),
        explanation: ok
          ? `Open tasks are broken down finely enough (few exceed ${R.highDurationDays} work days) to status and manage.`
          : `${plural(long.length, 'task')} ${long.length === 1 ? 'runs' : 'run'} longer than ${R.highDurationDays} work days; break them into smaller pieces so progress and slips are visible.`,
      })
    }
  }

  /* 9. Invalid dates */
  if (!dataDate) add(na(9, 'Invalid dates', '0', 'No data date is set, so forecast and actual dates cannot be checked against it.'))
  else {
    const dd = toDayNumber(dataDate)
    const before = (d: string | null | undefined) => isValidDate(d) && toDayNumber(d) < dd
    const after = (d: string | null | undefined) => isValidDate(d) && toDayNumber(d) > dd
    // Forecasts are judged on the contractor file's own early dates when they were captured before
    // RunF9's recalculation (which always schedules open work from the data date); actuals are never
    // recalculated, so the stored ones are the file's.
    const fileDates = s.fileDates ?? null
    const es = (a: AnalyzableActivity) => (fileDates?.[a.id] ? fileDates[a.id].earlyStart ?? a.earlyStart : a.earlyStart)
    const ef = (a: AnalyzableActivity) => (fileDates?.[a.id] ? fileDates[a.id].earlyFinish ?? a.earlyFinish : a.earlyFinish)
    const actualsAfter = all.filter((a) => after(a.actualStart) || after(a.actualFinish))
    const lateActual = new Set(actualsAfter.map((a) => a.id))
    const forecastsBefore = all.filter((a) => !lateActual.has(a.id) && !isCompleteActivity(a) && ((!a.actualStart && before(es(a))) || before(ef(a))))
    // Unstarted work forecast to start before the data date: the file was not scheduled (P6 F9 /
    // MS Project "update project") to its own data date after it was statused.
    const unscheduled = forecastsBefore.filter((a) => !a.actualStart && before(es(a)))
    const badIds = new Set([...actualsAfter, ...forecastsBefore].map((a) => a.id))
    const bad = all.filter((a) => badIds.has(a.id))
    const parts: string[] = []
    if (actualsAfter.length) parts.push(`${plural(actualsAfter.length, 'activity', 'activities')} ${actualsAfter.length === 1 ? 'has an actual date' : 'have actual dates'} after the ${fmtDate(dataDate)} data date`)
    if (forecastsBefore.length) parts.push(`${plural(forecastsBefore.length, 'incomplete activity', 'incomplete activities')} ${forecastsBefore.length === 1 ? 'has a forecast (early) date' : 'have forecast (early) dates'} before it${fileDates ? ' in the contractor\'s file' : ''}`)
    const notScheduledNote = unscheduled.length
      ? ` Not scheduled to the data date: ${plural(unscheduled.length, 'unstarted activity', 'unstarted activities')} (${unscheduled.slice(0, 5).map((a) => a.code).join(', ')}${unscheduled.length > 5 ? ', …' : ''}) ${unscheduled.length === 1 ? 'has its' : 'have their'} early start before the data date, so the file's dates were not recalculated to its ${fmtDate(dataDate)} data date after statusing (schedule it, F9 in P6, before submitting)${fileDates ? '; RunF9\'s recalculation moves this work to the data date' : ''}.`
      : ''
    add({
      id: 9, name: 'Invalid dates', metric: String(bad.length), threshold: '0', result: bad.length === 0 ? 'pass' : 'fail',
      offenders: cap(bad.map((a) => a.code)),
      explanation: bad.length === 0
        ? `All actual dates are on or before the data date and all forecasts${fileDates ? ' in the contractor\'s file' : ''} are on or after it.`
        : `${parts.join('; ')}, so the update was not statused correctly.${notScheduledNote}`,
    })
  }

  /* 10. Resources */
  {
    const loaded = all.some((a) => a.resourceCount !== undefined)
    const tasks = pop.filter((a) => a.type === 'task' && a.duration > 0)
    if (!loaded || !tasks.length) add(na(10, 'Resources', '0 without resources', 'The schedule carries no resource data, so resource loading cannot be assessed.'))
    else {
      const none = tasks.filter((a) => a.resourceCount === 0)
      add({
        id: 10, name: 'Resources', metric: `${none.length} (${pct(none.length, tasks.length)})`, threshold: '0 without resources',
        result: none.length === 0 ? 'pass' : 'fail', offenders: cap(none.map((a) => a.code)),
        explanation: none.length === 0
          ? 'Every open task with duration has resources or cost assigned.'
          : `${plural(none.length, 'task')} with duration ${none.length === 1 ? 'has' : 'have'} no resources assigned, so labor and cost cannot be tied to the schedule for them.`,
      })
    }
  }

  /* 11. Missed tasks & 14. BEI (tasks only, as in baselineExecution) */
  const withBaseline = all.filter(isExecutionTask).filter((a) => isValidDate(a.baselineFinish))
  // A fresh baseline (data date on or before the first baselined start) has nothing due yet; a
  // start milestone baselined on the data date is not "missed".
  const firstBaseline = withBaseline.map((a) => (isValidDate(a.baselineStart) ? a.baselineStart! : a.baselineFinish!)).sort()[0]
  const freshBaseline = !!dataDate && !!firstBaseline && toDayNumber(dataDate) <= toDayNumber(firstBaseline)
  // Due = baselined to finish strictly before the data date (the data date itself is remaining time).
  const due = dataDate && !freshBaseline ? withBaseline.filter((a) => toDayNumber(a.baselineFinish!) < toDayNumber(dataDate)) : []
  if (!dataDate || !withBaseline.length || !due.length) {
    const why = !dataDate ? 'No data date is set.' : !withBaseline.length ? 'The schedule has no baseline dates.' : freshBaseline ? 'This is a fresh baseline: the data date is on or before the first baselined start, so nothing is due yet.' : 'No baselined work was due before the data date.'
    add(na(11, 'Missed tasks', `≤ ${R.maxPct}%`, `${why} Missed tasks cannot be measured.`))
  } else {
    const ex = baselineExecution(s.activities, dataDate)!
    const ok = ex.missed / due.length <= R.maxPct / 100
    add({
      id: 11, name: 'Missed tasks', metric: pct(ex.missed, due.length), threshold: `≤ ${R.maxPct}%`, result: ok ? 'pass' : 'fail',
      offenders: cap(ex.missedCodes),
      explanation: ok
        ? 'Work baselined to finish before the data date has essentially all finished on time.'
        : `${ex.missed} of ${due.length} tasks baselined to finish before ${fmtDate(dataDate)} finished late or not at all, which shows the plan is not being met.`,
    })
  }

  /* 12. Critical path test */
  {
    // Seasonal nonwork moves dates by calendar, not by logic, and a 600-day shift lands work in a
    // different season, moving the finish by more or less than 600 days with the logic intact. The test
    // is about logic, so when the tested path (the target through the finish) runs on a calendar with
    // seasonal nonwork, it runs with that nonwork lifted: seasonal-window calendars (seasonalBaseId,
    // e.g. a northern winter window) fall back to their base calendar, and long shutdown runs (holiday
    // runs of two weeks or more, e.g. no paving December-March) are taken out. A calendar with no such
    // runs never earns that allowance (or the explanation that goes with it).
    const raw = scheduleToCpmInput(s)
    const rawBase = cpm()
    const thr = `finish moves ${CP_TEST_DAYS}d`
    const tol = Math.max(2, Math.round(CP_TEST_DAYS * 0.02))
    const withSucc = new Set((raw?.links ?? []).map((l) => l.from))
    const openIds = new Set((raw?.activities ?? []).filter((a) => !a.actualFinish && a.type === 'task' && withSucc.has(a.id)).map((a) => a.id))
    // The longest path stops at a mandatory constraint; test the path logic alone would drive.
    const pathOf = (b: CpmResult | null) => (b?.logicLongestPath?.length ? b.logicLongestPath : (b?.longestPath ?? []))
    const rawPath = pathOf(rawBase)
    const rawTarget = rawPath.find((id) => openIds.has(id))
    // Looked up once: the driving path of a large schedule can hold thousands of activities.
    const rawById = new Map((raw?.activities ?? []).map((a) => [a.id, a]))
    const calIdOf = (id: string) => rawById.get(id)?.calendarId || s.defaultCalendarId || raw?.calendars[0]?.id
    const pathCals = new Set((rawTarget ? rawPath.slice(rawPath.indexOf(rawTarget)) : rawPath).map(calIdOf).filter((x): x is string => !!x))
    const seasonalBase = new Map((raw?.calendars ?? []).filter((c) => c.seasonalBaseId && pathCals.has(c.id)).map((c) => [c.id, c.seasonalBaseId!]))
    const shutdownCals = new Set((raw?.calendars ?? []).filter((c) => pathCals.has(c.id) && shutdownDays(c).size > 0).map((c) => c.id))
    const seasonal = seasonalBase.size > 0 || shutdownCals.size > 0
    // A path that mixes calendars (e.g. 5-day field work and 7-day reviews) counts a shifted span
    // differently depending on the holidays it crosses; continuity is then judged by what drives.
    const mixedCalendars = pathCals.size > 1
    const inp = raw && seasonal
      ? {
          ...raw,
          calendars: shutdownCals.size ? raw.calendars.map((c) => (shutdownCals.has(c.id) ? withoutShutdowns(c) : c)) : raw.calendars,
          activities: seasonalBase.size
            ? raw.activities.map((a) => (a.calendarId && seasonalBase.has(a.calendarId) ? { ...a, calendarId: seasonalBase.get(a.calendarId) } : a))
            : raw.activities,
        }
      : raw
    let base: CpmResult | null
    try { base = seasonal && inp ? runCpm(inp) : rawBase } catch { base = null }
    // Mandatory constraints (MSO/MFO) on the driving path hold dates by typing them in, not by logic.
    const inpById = new Map((inp?.activities ?? []).map((x) => [x.id, x]))
    const mandatory = (id: string) => {
      const a = inpById.get(id)
      return a && !a.actualFinish && (a.constraint?.type === 'MSO' || a.constraint?.type === 'MFO') ? a : null
    }
    const path = pathOf(base)
    const pinnedOnPath = [...new Set([...(base?.longestPathConstraint ? [base.longestPathConstraint.id] : []), ...path])].map(mandatory).filter((a): a is CpmActivity => !!a)
    const pinnedAny = pinnedOnPath.length ? pinnedOnPath : (base?.violations ?? []).map((v) => mandatory(v.id)).filter((a): a is CpmActivity => !!a)
    const pinText = (list: CpmActivity[]) => list.slice(0, 3).map((a) => `${a.code} (${a.constraint!.type === 'MSO' ? 'Mandatory Start' : 'Mandatory Finish'} ${fmtDate(a.constraint!.date)})`).join(', ')
    // The scheduled longest path starts at an activity a mandatory constraint sets (P6 stops there):
    // the finish is driven by a typed date, so the test fails whatever a delay upstream does.
    const pathStartPin = base?.longestPathConstraint ? inp?.activities.find((a) => a.id === base!.longestPathConstraint!.id) ?? null : null
    // Other constraints the driving path runs through or starts at (a note, not a failure).
    const traceNotes = (() => {
      const acts = new Map((inp?.activities ?? []).map((a) => [a.id, a]))
      const held = (base?.drivingTrace?.constraints ?? []).filter((c) => c.id !== pathStartPin?.id).map((c) => `${acts.get(c.id)?.code ?? c.id} (${CONSTRAINT_LABEL[c.type] ?? c.type} ${fmtDate(c.date)}, holding it ${c.effect} than logic)`)
      const first = (base?.longestPath ?? []).map((id) => acts.get(id)).find((a) => a && !a.actualFinish)
      const startK = first && first.constraint && first.id !== pathStartPin?.id && !(first.actualStart && ['SNET', 'SNLT', 'SO', 'MSO'].includes(first.constraint.type))
        ? `The longest path starts at ${first.code}, which carries a ${CONSTRAINT_LABEL[first.constraint.type] ?? first.constraint.type} constraint ${fmtDate(first.constraint.date)}, so a typed date may be driving it.` : ''
      return [startK, held.length ? `The driving path runs through ${held.slice(0, 3).join(', ')}.` : ''].filter(Boolean).join(' ')
    })()
    let result: DcmaCheck | null = null
    if (inp && base && path.length) {
      // Test the longest path from its first open task that has a successor (adding time to a dangling
      // end activity would move the finish trivially and prove nothing).
      const targetId = path.find((id) => openIds.has(id))
      if (targetId) {
        const target = inp.activities.find((a) => a.id === targetId)!
        const bumped: CpmInput = {
          ...inp,
          activities: inp.activities.map((a) =>
            a.id === targetId
              ? { ...a, duration: a.duration + CP_TEST_DAYS, remaining: a.remaining === undefined ? undefined : a.remaining + CP_TEST_DAYS }
              : a,
          ),
        }
        try {
          const after = runCpm(bumped)
          // Counted on the calendars the test ran with (seasonal nonwork lifted).
          const testCals = new Map(inp.calendars.map((c) => [c.id, c]))
          const testDefault = (s.defaultCalendarId && testCals.get(s.defaultCalendarId)) || inp.calendars[0] || defaultCal
          const calOf = (id: string | undefined) => {
            const a = id ? inp.activities.find((x) => x.id === id) : undefined
            return (a?.calendarId && testCals.get(a.calendarId)) || testDefault
          }
          const cal = calOf(targetId)
          const endId = base.longestPath[base.longestPath.length - 1] ?? path[path.length - 1]
          // Counted in the target's work days, and in the finish activity's: nonwork periods that only
          // one of the calendars has make the two counts differ.
          const delta = workDaysBetween(base.projectFinish, after.projectFinish, cal)
          const deltaAtFinish = workDaysBetween(base.projectFinish, after.projectFinish, calOf(endId))
          const within = (d: number) => Math.abs(d - CP_TEST_DAYS) <= tol
          // Continuity itself: after the delay the target still drives the same finish activity through
          // the longest path and the finish moved. Accepted only where the path's calendars carry
          // seasonal nonwork that explains a count outside the allowance.
          const afterEnd = after.longestPath[after.longestPath.length - 1]
          const drives = (seasonal || mixedCalendars) && after.longestPath.includes(targetId) && afterEnd === endId && toDayNumber(after.projectFinish) > toDayNumber(base.projectFinish)
          const ok = !pathStartPin && (within(delta) || within(deltaAtFinish) || drives)
          const seasonalNames = [...new Set([...seasonalBase.keys(), ...shutdownCals])].map((id) => raw!.calendars.find((c) => c.id === id)?.name || id)
          const calNote = !within(delta) && ok
            ? ` (${delta} work days on ${target.code}'s calendar${deltaAtFinish !== delta ? `, ${deltaAtFinish} on the finish activity's` : ''}: ${drives && !within(deltaAtFinish) ? (seasonal ? `the seasonal nonwork on ${seasonalNames.join(', ')} accounts for the difference` : `the path mixes ${pathCals.size} calendars, whose holidays the shifted span crosses differently`) : 'the finish activity\'s calendar accounts for the difference'}, and ${target.code} still drives the finish)`
            : ''
          const moved = delta === CP_TEST_DAYS
            ? 'pushed the project finish by the same amount'
            : `pushed the project finish by ${delta} work days${calNote || ` (within the ${tol}-day allowance for holidays and calendar changes over that span)`}`
          // Where the delay stopped: the first activity after the target on the path whose finish moved
          // less than half as far (calendar days) as the target's, and the constraint on it, if any.
          const calShift = (id: string) => {
            const b = base.times[id], x = after.times[id]
            return b && x ? toDayNumber(x.earlyFinish) - toDayNumber(b.earlyFinish) : 0
          }
          const targetShift = calShift(targetId)
          const stopId = ok ? undefined : path.slice(path.indexOf(targetId) + 1).find((id) => calShift(id) < targetShift / 2)
          const stopAct = stopId ? inp.activities.find((x) => x.id === stopId) : undefined
          const stopText = stopAct
            ? stopAct.constraint
              ? `the delay stops at ${stopAct.code}, held by its ${CONSTRAINT_LABEL[stopAct.constraint.type] ?? stopAct.constraint.type} constraint ${fmtDate(stopAct.constraint.date)}`
              : `the delay stops at ${stopAct.code}, so the path is broken there by missing logic, a lag or a relationship type`
            : null
          const why = pinnedAny.length
            ? `the finish is held by a mandatory constraint on ${pinText(pinnedAny)}, so logic does not drive it`
            : stopText ?? 'the path is broken by a constraint, missing logic or a lag'
          const pinWhy = pathStartPin
            ? `The longest path to the finish starts at ${pathStartPin.code}, held by a mandatory constraint on ${pinText([pathStartPin])} rather than by logic, so the finish is driven by a typed date and the critical path test fails (adding ${CP_TEST_DAYS} days to ${target.code} moved the finish by ${delta} work days). Replace the mandatory constraint with a Start/Finish On or After (or a deadline) so logic drives the path.`
            : ''
          result = {
            id: 12, name: 'Critical path test', metric: `Finish moves ${delta}d when ${target.code} slips ${CP_TEST_DAYS}d`,
            threshold: thr, result: ok ? 'pass' : 'fail',
            offenders: ok ? [] : cap([target.code, ...(pathStartPin ? [pathStartPin.code] : []), ...pinnedAny.map((a) => a.code), ...(stopAct && !pinnedAny.length && !pathStartPin ? [stopAct.code] : [])]),
            explanation: (pinWhy || (ok
              ? `Adding ${CP_TEST_DAYS} days to ${target.code}, the first open task on the longest path, ${moved}, so the driving path is continuous.`
              : `Adding ${CP_TEST_DAYS} days to ${target.code}, the first open task on the longest path, moved the finish by only ${delta} work days, so ${why}.`)) + (traceNotes ? ` ${traceNotes}` : ''),
          }
        } catch {
          result = null
        }
      } else if (pinnedAny.length || pathStartPin) {
        // Nothing upstream to lengthen: the driving path is only constraint-pinned activities.
        const list = pinnedAny.length ? pinnedAny : [pathStartPin!]
        result = {
          id: 12, name: 'Critical path test', metric: 'path pinned by mandatory constraint', threshold: thr, result: 'fail',
          offenders: cap(list.map((a) => a.code)),
          explanation: `The longest path is held by a mandatory constraint on ${pinText(list)} rather than by logic, so no delay upstream can move the finish and the critical path cannot be tested. Replace the mandatory constraint with Finish On or Before (or a deadline) so the path is driven by logic.`,
        }
      }
    }
    add(result ?? na(12, 'Critical path test', thr, 'The longest path has no open task with a successor (or the schedule has no project start), so the test was not run.'))
  }

  /* 13. CPLI */
  {
    // CPLI = (critical path length remaining + finish milestone total float) / critical path length
    // remaining, measured at the contract (finish) milestone. The float is the milestone's OWN total
    // float, the value shown on the activity, in work days of its own calendar (its finish
    // constraint and the required finish reach it through the backward pass, together with anything
    // tighter downstream); the remaining length is counted on the same calendar. When a mandatory
    // constraint on or upstream of the milestone overrules logic, both are measured on the
    // logic-driven date: the float shrinks by the work days the constraint hides. Negative float on
    // the milestone fails the check whatever the ratio. With no target (finish constraint, required
    // finish or baseline) the float would be a meaningless 0 (index 1.00), so the check is n/a.
    const thr = `≥ ${R.indexTarget.toFixed(2)}`
    const res = cpm()
    const picked = pickFinishCandidate(
      all.map((a) => ({
        id: a.id, code: a.code, name: a.name, isMilestone: a.type === 'milestone', milestoneKind: a.milestoneKind ?? null,
        constraintType: normalizeConstraintType(a.constraint?.type) ?? null, hasSuccessor: hasSucc.has(a.id), finish: a.actualFinish ?? efOf(a), a,
      })),
      s.finishMilestoneId,
    )
    const fm = picked?.pick.a ?? null
    const scheduled = fm ? efOf(fm) : null
    const logicLater = fm ? res?.logicTimes?.[fm.id]?.earlyFinish ?? res?.violations.find((v) => v.id === fm.id)?.logicFinish ?? null : null
    const forecast = logicLater && (!scheduled || logicLater > scheduled) ? logicLater : scheduled
    const fmCal = (fm?.calendarId && calById.get(fm.calendarId)) || defaultCal
    const ct = normalizeConstraintType(fm?.constraint?.type)
    const contract = !!fm && !!ct && (ct === 'MFO' || ct === 'FO' || ct === 'FNLT') && isValidDate(fm.constraint?.date)
    const entered = !!fm && isValidDate(s.enteredRequired)
    const target = entered
      ? { date: s.enteredRequired!, basis: `the required finish ${fmtDate(s.enteredRequired)} entered in RunF9` }
      : contract
      ? { date: fm!.constraint!.date!, basis: `its ${ct} constraint date ${fmtDate(fm!.constraint!.date)}` }
      : isValidDate(s.mustFinishBy)
        ? { date: s.mustFinishBy, basis: `the required finish ${fmtDate(s.mustFinishBy)}` }
        : fm && isValidDate(fm.baselineFinish)
          ? { date: fm.baselineFinish, basis: `its baseline finish ${fmtDate(fm.baselineFinish)}` }
          : null
    // The milestone's own total float: as stored (the value shown), else recalculated with the
    // required finish as the backward-pass anchor.
    const ownTf = (() => {
      if (!fm) return null
      if (storedTf && fm.totalFloat !== null && fm.totalFloat !== undefined) return fm.totalFloat
      if (!isValidDate(s.mustFinishBy)) return res?.times[fm.id]?.totalFloat ?? null
      const inp = scheduleToCpmInput(s)
      try { return inp ? runCpm({ ...inp, mustFinishBy: s.mustFinishBy! }).times[fm.id]?.totalFloat ?? null : null } catch { return null }
    })()
    const label = fm ? `${fm.code} ${fm.name}` : ''
    const cpl = dataDate && forecast && isValidDate(forecast) ? workDaysBetween(dataDate, forecast, fmCal) : 0
    if (!fm) add(na(13, 'CPLI', thr, 'No finish milestone could be identified, so the critical path length index cannot be computed.'))
    else if (isCompleteActivity(fm)) add(na(13, 'CPLI', thr, `${label}, the finish milestone, is already complete, so there is no remaining critical path to measure.`))
    else if (!target) add(na(13, 'CPLI', thr, `${label}, the finish milestone, has no finish constraint, required finish or baseline date, so there is no target to measure its float against (CPLI would read a meaningless 1.00).`))
    else if (!dataDate || cpl <= 0) add(na(13, 'CPLI', thr, 'The data date or the finish milestone forecast is missing (or the forecast is not after the data date), so the critical path length index cannot be computed.'))
    else {
      // A baseline is not a float anchor: with only a baseline target the gap to it stands in, unless
      // the milestone's own float is already negative.
      // A date entered in RunF9 is not in the network either, so it is always measured by the gap.
      const byGap = entered || (target.basis.startsWith('its baseline') && (ownTf == null || ownTf >= 0))
      const baseTf = byGap ? workDaysBetween(scheduled ?? forecast!, target.date, fmCal) : ownTf ?? workDaysBetween(scheduled ?? forecast!, target.date, fmCal)
      const hidden = forecast && scheduled && forecast > scheduled ? workDaysBetween(scheduled, forecast, fmCal) : 0
      const tf = baseTf - hidden
      const cpli = (cpl + tf) / cpl
      const ok = cpli >= R.indexTarget && tf >= 0
      const shown = indexText(cpli, cpli >= R.indexTarget, R.indexTarget)
      const units = `work days on the ${fmCal.name} calendar`
      const floatText = byGap
        ? `${tf} ${units} of float to ${target.basis}`
        : `total float of ${tf} ${units} (${hidden ? `its own float ${baseTf} less the ${hidden} work days a mandatory constraint hides` : 'its own float, as shown on the activity'}; target ${target.basis})`
      const held = hidden ? ` by logic (${fmtDate(scheduled)} as scheduled, held by a mandatory constraint)` : ''
      add({
        // A ratio at or above the target that still fails says why, so it does not read as a contradiction.
        id: 13, name: 'CPLI', metric: tf < 0 && cpli >= R.indexTarget ? `${shown} (negative float)` : shown, threshold: thr, result: ok ? 'pass' : 'fail',
        offenders: ok ? [] : [fm.code],
        explanation: !ok
          ? tf < 0 && cpli >= R.indexTarget
            ? `${label} is forecast ${fmtDate(forecast)}${held} with ${floatText}, against ${cpl} remaining ${units} on the critical path (CPLI ${shown}): the completion milestone has negative float, so it fails whatever the ratio and needs that much recovery.`
            : `${label} is forecast ${fmtDate(forecast)}${held} with ${floatText}, against ${cpl} remaining ${units} on the critical path (CPLI ${shown}), so the completion date is unlikely without recovery.`
          : `${label} is forecast ${fmtDate(forecast)}${held} with ${floatText}, against ${cpl} remaining ${units} on the critical path, so the completion date is realistically achievable.`,
      })
    }
  }

  /* 14. BEI */
  if (!dataDate || !withBaseline.length || !due.length) {
    add(na(14, 'BEI', `≥ ${R.indexTarget.toFixed(2)}`, freshBaseline ? 'This is a fresh baseline, so nothing is due yet and the baseline execution index does not apply.' : 'Without baselines due before the data date, the baseline execution index cannot be computed.'))
  } else {
    const ex = baselineExecution(s.activities, dataDate)!
    const { completed, bei } = ex
    const notCounted = ex.unbaselinedCompleted ? ` ${plural(ex.unbaselinedCompleted, 'completed task')} with no baseline ${ex.unbaselinedCompleted === 1 ? 'is' : 'are'} not counted.` : ''
    const ok = roundIndex(bei) >= R.indexTarget
    const shown = fmtIndex(bei)
    add({
      id: 14, name: 'BEI', metric: shown, threshold: `≥ ${R.indexTarget.toFixed(2)}`, result: ok ? 'pass' : 'fail',
      offenders: ok ? [] : cap(ex.openDueCodes),
      explanation: ok
        ? `${completed} baselined tasks are complete against ${due.length} baselined to finish before the data date (BEI ${shown}), so the team is keeping pace with the plan.${notCounted}`
        : `Only ${completed} baselined tasks are complete against ${due.length} baselined to finish before the data date (BEI ${shown}), so work is falling behind the baseline.${notCounted}`,
    })
  }

  checks.sort((a, b) => a.id - b.id)
  const applicable = checks.filter((c) => c.result !== 'n/a').length
  const passed = checks.filter((c) => c.result === 'pass').length
  return { checks, passed, applicable, score: applicable ? Math.round((100 * passed) / applicable) : 0 }
}

/** Holidays that form a run of at least two weeks of consecutive days: a seasonal shutdown, not a holiday. */
const SHUTDOWN_RUN_DAYS = 14
function shutdownDays(cal: WorkCalendar): Set<string> {
  const days = [...new Set((cal.holidays ?? []).map((h) => h.slice(0, 10)))].map((h) => ({ h, n: toDayNumber(h) })).filter((x) => !Number.isNaN(x.n)).sort((a, b) => a.n - b.n)
  const out = new Set<string>()
  let run: string[] = []
  const flush = () => { if (run.length >= SHUTDOWN_RUN_DAYS) run.forEach((h) => out.add(h)); run = [] }
  days.forEach((x, i) => {
    if (i > 0 && x.n !== days[i - 1].n + 1) flush()
    run.push(x.h)
  })
  flush()
  return out
}
function withoutShutdowns(cal: WorkCalendar): WorkCalendar {
  const off = shutdownDays(cal)
  return off.size ? { ...cal, holidays: (cal.holidays ?? []).filter((h) => !off.has(h.slice(0, 10))) } : cal
}
