// RunF9's reading of an uploaded schedule: the numbers a dashboard, portfolio and report show
// first. Everything comes from the recalculated network, never from header dates in the file:
//   - forecast finish = the latest finish logic produces (a mandatory constraint can't hide a slip)
//   - variance = forecast vs baseline of the finish milestone (calendar days), with the basis stated;
//     in an update series, against the forecast in the upload marked Baseline
//   - status = from negative float, overruled constraints, variance, the required finish and
//     execution against the baseline (BEI / missed tasks); a file without logic needs attention, and
//     a clean network with neither a baseline nor a required finish is 'no_baseline', never 'on_track'
// Dates in text are MM/DD/YYYY. Pure, so it is unit tested.

import type { Activity } from '@/lib/db'
import type { FileValues } from '@/lib/planning/complete-schedule'
import type { CpmResult, ProgressMode, WorkCalendar } from '@/lib/planning/types'
import { defaultCalendar } from '@/lib/planning/calendar'
import { compileMinuteCalendar, timedInstant } from '@/lib/planning/minute-calendar'
import { finishLimitOf } from '@/lib/planning/contract-target'
import { fmtDate } from '@/lib/format'
import { pickFinishCandidate, type FinishLink } from '@/lib/analysis/finish-milestone'
import { baselineExecution, DEFAULT_DCMA_RULES, fmtIndex, roundIndex } from '@/lib/analysis/dcma'
import { applyBaseline, summarizeBaseline, type BaselineSummary, type ResolvedBaseline } from '@/lib/analysis/baseline'

/**
 * 'no_baseline': nothing is wrong with the network, but there is no baseline and no required finish
 * to be on track against, so RunF9 does not claim "on track".
 */
export type ScheduleStatus = 'on_track' | 'attention' | 'at_risk' | 'complete' | 'no_baseline'

export interface FinishMilestone {
  id: string
  code: string
  name: string
  /** The date variance is measured against (see baselineSource) */
  baselineFinish: string | null
  /** Where baselineFinish comes from: the series' Baseline upload, the P6 baseline embedded in the XER, or the file's own (P6 target) dates */
  baselineSource?: 'baseline_upload' | 'p6_embedded' | 'file' | null
  forecastFinish: string | null
  constraint: { type: string; date: string } | null
  /** Calendar days forecast minus baseline (positive = late); null without a baseline */
  varianceDays: number | null
  /** True when the scheduler designated this milestone (PATCH /api/schedules finishMilestoneId) */
  designated?: boolean
  /** It has an actual finish */
  finished?: boolean
  /** Forecast as scheduled (constraints honoured): the date shown on the activity */
  scheduledFinish?: string | null
  /** Logic-driven forecast (mandatory constraints relaxed) */
  logicFinish?: string | null
  /**
   * What forecastFinish (and so variance, the required-finish check and CPLI) is measured on:
   * 'logic' when a mandatory constraint on or upstream of this milestone overrules logic.
   */
  basis?: 'scheduled' | 'logic'
  /** The overruled mandatory constraint on (or upstream of) this milestone, when basis is 'logic' */
  heldBy?: { code: string; name: string; type: 'MSO' | 'MFO'; constraintDate: string; logicDate: string; days: number } | null
}

/** A constraint the driving path is traced through (it, not logic, sets that activity's date) */
export interface DrivingConstraint { id: string; code: string; type: string; date: string; effect: 'later' | 'earlier' | 'start' }

export const FINISH_LABELS = {
  scheduled: 'Forecast (as scheduled, constraints honoured)',
  logic: 'Logic-driven (mandatory constraints relaxed)',
} as const

/**
 * One open activity whose file dates/float differ from RunF9's recalculation. The early start and
 * late dates were added later: differences stored before then carry only finish and float. A comparison to
 * the minute gives the dates with their times and names what differs (`differs`).
 */
export type RecalcField = 'start' | 'finish' | 'lateStart' | 'lateFinish' | 'float'
export interface RecalcDifference {
  code: string; name: string
  fileStart?: string | null; runf9Start?: string | null
  fileFinish: string | null; runf9Finish: string | null
  fileLateStart?: string | null; runf9LateStart?: string | null
  fileLateFinish?: string | null; runf9LateFinish?: string | null
  fileFloat: number | null; runf9Float: number | null
  differs?: RecalcField[]
}

/**
 * The contractor file's own forecast for an open activity that sits before the data date (DCMA #9
 * Invalid Dates is judged on the file's dates, which RunF9's recalculation replaces).
 */
export interface FileForecastBeforeDataDate { id: string; code: string; earlyStart: string | null; earlyFinish: string | null; notStarted: boolean }

/** The update series' upload marked "Baseline": its forecast finish per activity code */
export interface SeriesBaseline {
  scheduleId: string
  label: string
  dataDate: string | null
  /** activity code -> forecast (or actual) finish in that upload */
  finishes: Record<string, string>
  /** activity code -> forecast (or actual) start in that upload */
  starts?: Record<string, string>
}

/**
 * The reading and calculation a stored upload was made with. Raise it when a file is read differently or the same rows
 * calculate to other dates: every upload stored with an older one is read again from its original file, once
 * (src/lib/server/reread.ts). Analyses without a number are from before it was kept. 2 = working minutes, holidays and
 * second constraints from the file.
 */
export const ANALYSIS_ENGINE = 2

/** Why an upload could not be read again from its original file (its stored rows were recalculated instead) */
export type KeptReason = 'no_original' | 'unreachable' | 'unreadable' | 'fewer' | 'other_schedule' | 'in_use' | 'incomplete' | 'built'

export interface ScheduleAnalysis {
  version: 1
  /** See ANALYSIS_ENGINE; 0 = its data date or progress mode was changed and it is being calculated again */
  engine?: number
  /** Set when RunF9 went back to an upload stored earlier: from its original file, or only from the rows it had kept */
  reread?: { at: string; from: 'file' } | { at: string; from: 'stored'; reason: KeptReason; /** Activities the file gives now, when fewer than were stored */ found?: number; /** Built in RunF9: whether the forecast finish changed with it */ finishMoved?: boolean }
  progressMode: ProgressMode
  /** The file's own out-of-sequence progress option (P6 SCHEDOPTIONS), when it states one */
  fileProgressMode?: ProgressMode | null
  /**
   * Headline forecast finish: the later of the scheduled and the logic-driven finish (a mandatory
   * constraint can't hide a slip); forecastBasis says which one it is.
   */
  forecastFinish: string | null
  forecastBasis?: 'scheduled' | 'logic'
  /** FINISH_LABELS.scheduled: latest finish with every constraint honoured (the dates shown on activities) */
  scheduledFinish?: string | null
  /** FINISH_LABELS.logic: latest finish logic produces with mandatory constraints relaxed */
  logicFinish?: string | null
  /**
   * Logic-driven dates of open activities where they are later than the scheduled ones (an
   * overruled mandatory constraint on or upstream of them): milestone tables, next milestones and
   * driving tasks show these.
   */
  logicDates?: Record<string, { start: string; finish: string }>
  /**
   * The driving path to present: the logic path when a mandatory constraint hides a later finish,
   * else the scheduled longest path, traced back through constraints that hold activities
   * (flagged in `constraints`; effect 'start' = the path starts at a constrained activity).
   */
  drivingPath?: { basis: 'scheduled' | 'logic'; ids: string[]; constraints: DrivingConstraint[]; openEnd?: { id: string; code: string } | null }
  /** Finish date written in the file header (P6 scheduled finish / MSP finish), for comparison only */
  reportedFinish: string | null
  /** Required finish the file imposes (P6 "Must Finish By"), used as the float anchor */
  mustFinishBy: string | null
  /**
   * The plan's answer for the required finish when this schedule was published from it (null: it had none). Absent on an
   * uploaded file, and on a plan published before RunF9 kept it: unknown, not "no date" (planning/published.ts).
   */
  planRequired?: string | null
  /** Required date for the contract milestone entered in RunF9; it wins over the file's own (contract-target.ts) */
  enteredRequired?: string | null
  finishMilestone: FinishMilestone | null
  /** The activity that finishes last (forecastFinish is its date) */
  lastActivity?: { id: string; code: string; name: string } | null
  /** Calendar days the forecast is late (+) or early (-) against the baseline; null when unknown */
  varianceDays: number | null
  /** Plain-language statement of what the variance was measured against */
  varianceBasis: string
  /** The baseline every surface measures against (src/lib/analysis/baseline.ts); header goes on every report */
  baseline?: BaselineSummary | null
  /**
   * Lowest total float among open activities, in work days of THAT activity's own calendar (float is
   * never converted between calendars); minFloatAt names the activity and calendar.
   */
  minFloat: number | null
  minFloatAt?: { code: string; calendar: string } | null
  negativeFloatCount: number
  violations: CpmResult['violations']
  /** Activity ids of the longest (driving) path, start to finish */
  longestPath: string[]
  /** Every activity on a driving path, when tied branches make it more than longestPath */
  longestPathSet?: string[]
  status: ScheduleStatus
  statusReasons: string[]
  /**
   * How the file's own dates/float compare with RunF9's recalculation (null when the file had none).
   * `samples` lists EVERY differing activity (the name is kept for stored analyses, which were capped
   * at 10); a difference is more than 1 day, or with `precision` 'minute' any real difference in working
   * time. `fileForecastsBeforeDataDate`: open activities whose file early dates fall before the data date.
   */
  recalc: { compared: number; differing: number; samples: RecalcDifference[]; fileForecastsBeforeDataDate?: FileForecastBeforeDataDate[]; precision?: 'minute' } | null
}

const DAY = 86_400_000
/** Working minutes two calculated times may be apart and still be the same (the file rounds hours). */
const SAME_MINUTES = 6
const day = (d: string) => d.slice(0, 10)
const calDays = (from: string, to: string) => Math.round((Date.parse(day(to)) - Date.parse(day(from))) / DAY)
const isOpen = (a: Activity) => a.status !== 'complete' && !a.actualFinish
const isWork = (a: Activity) => a.activityType !== 'summary' && a.activityType !== 'loe'

/**
 * The contract completion milestone (rules in finish-milestone.ts): the designated one, else a
 * completion-named milestone (Substantial Completion first, even with successors such as a punch
 * list), else an end activity, preferring finish-constrained milestones. Interim milestones (dry-in,
 * topping out, NTP...) never beat a completion milestone.
 */
export function pickFinishMilestone(activities: Activity[], links: FinishLink[], finishOf: (a: Activity) => string | null, designated?: string | null): Activity | null {
  const hasSuccessor = new Set(links.map(l => l.from))
  return pickFinishCandidate(
    activities.filter(isWork).map(a => ({
      id: a.id, code: a.activityId, name: a.name, isMilestone: a.activityType === 'milestone', milestoneKind: a.milestoneKind ?? null,
      constraintType: a.constraintType ?? null, constraint2Type: a.constraint2Type ?? null, hasSuccessor: hasSuccessor.has(a.id), finish: finishOf(a), a,
    })),
    designated, links,
  )?.pick.a ?? null
}

/**
 * How the file's own dates and float of one open activity differ from RunF9's; null when they do not. `t` gives the
 * calculated times when the schedule is calculated to the minute (it is then compared to the minute: two times differ
 * when there is working time between them, so Friday evening and Monday morning are the same moment).
 */
export function fileDifference(a: Activity, f: FileValues, t: CpmResult['times'][string] | undefined, calendars: WorkCalendar[], defaultCalendarId: string | null): RecalcDifference | null {
  const off = (x: string | null | undefined, y: string | null | undefined) => !!x && !!y && Math.abs(calDays(x, y)) > 1
  const apart = (x: string | null | undefined, y: string | null | undefined) => {
    const m = timedInstant(x), n = timedInstant(y)
    if (m === null || n === null) return !!x && !!y && day(x) !== day(y)
    const c = compileMinuteCalendar(calendars.find(c => c.id === (a.calendarId || defaultCalendarId)) ?? calendars[0] ?? defaultCalendar())
    return Math.abs(c.worked(m) - c.worked(n)) > SAME_MINUTES
  }
  const notStarted = !a.actualStart
  const pairs: [RecalcField, string | null, string | null][] = [
    ['start', f.at?.earlyStart ?? f.earlyStart ?? null, t?.earlyStartAt ?? a.earlyStart], ['finish', f.at?.earlyFinish ?? f.earlyFinish, t?.earlyFinishAt ?? a.earlyFinish],
    ['lateStart', f.at?.lateStart ?? f.lateStart ?? null, t?.lateStartAt ?? a.lateStart], ['lateFinish', f.at?.lateFinish ?? f.lateFinish ?? null, t?.lateFinishAt ?? a.lateFinish],
  ]
  // P6's early start of started work is where its remaining work begins; RunF9's is the actual start. They are not compared.
  const differs: RecalcField[] = pairs.filter(([k, x, y]) => (k !== 'start' || notStarted) && (t ? apart(x, y) : off(x, y))).map(([k]) => k)
  if (f.totalFloat != null && Math.abs(f.totalFloat - a.totalFloat) > (t ? 0.02 : 1)) differs.push('float')
  if (!differs.length) return null
  const [st, fi, ls, lf] = pairs.map(([, x, y]) => ({ x, y }))
  return {
    code: a.activityId, name: a.name,
    fileStart: notStarted ? st.x : null, runf9Start: st.y, fileFinish: fi.x, runf9Finish: fi.y,
    fileLateStart: ls.x, runf9LateStart: ls.y, fileLateFinish: lf.x, runf9LateFinish: lf.y,
    fileFloat: f.totalFloat, runf9Float: a.totalFloat, ...(t ? { differs } : {}),
  }
}

/** Whether the network was calculated to the minute. */
const isPrecise = (cpm: CpmResult | null) => Object.values(cpm?.times ?? {}).some(t => t.earlyStartAt)

/**
 * The comparison with the file kept from the import, with RunF9's side as it is now: a data date, a progress mode or a
 * newer calculation moves it. Activities that no longer differ are dropped. (One that differs only now is not in the
 * list; the import comparison is made anew when the file is read again.)
 */
export function currentDifferences(recalc: ScheduleAnalysis['recalc'], activities: Activity[], cpm: CpmResult | null, calendars: WorkCalendar[], defaultCalendarId: string | null): ScheduleAnalysis['recalc'] {
  if (!recalc || !cpm || !recalc.samples.length) return recalc
  const byCode = new Map(activities.map(a => [a.activityId, a])), precise = isPrecise(cpm)
  const samples = recalc.samples.flatMap(s => {
    const a = byCode.get(s.code)
    if (!a) return [s]
    const now = isOpen(a) ? fileDifference(a, { earlyStart: s.fileStart ?? null, earlyFinish: s.fileFinish, lateStart: s.fileLateStart ?? null, lateFinish: s.fileLateFinish ?? null, totalFloat: s.fileFloat }, precise ? cpm.times[a.id] : undefined, calendars, defaultCalendarId) : null
    return now ? [now] : []
  })
  return { ...recalc, samples, differing: Math.max(samples.length, recalc.differing - (recalc.samples.length - samples.length)) }
}

export function analyzeSchedule(input: {
  activities: Activity[]
  /** predecessor -> successor pairs between activities in the list */
  links: { from: string; to: string }[]
  cpm: CpmResult | null
  reportedFinish: string | null
  mustFinishBy: string | null
  /** Snapshot of the file's own dates/float before recalculation, keyed by activity id */
  fileValues?: Map<string, FileValues> | null
  today?: string
  /** Data date (status date); enables the execution-against-baseline check (BEI / missed tasks) */
  dataDate?: string | null
  /** Contract milestone the scheduler designated (activity id or activity code) */
  finishMilestoneId?: string | null
  /** Required date for the contract milestone entered in RunF9 */
  enteredRequired?: string | null
  /** The series' Baseline upload, when this upload is a later update of the same project (legacy; prefer `baseline`) */
  seriesBaseline?: SeriesBaseline | null
  /**
   * The resolved baseline (resolveBaseline in baseline.ts). The activities' baseline dates are
   * replaced with it, so the variance, BEI and missed tasks all use the same baseline.
   */
  baseline?: ResolvedBaseline | null
  /** Used to name the calendar float is counted on */
  calendars?: WorkCalendar[]
  defaultCalendarId?: string | null
  /** The file's own progress option (kept in the analysis so a later change can be compared with it) */
  fileProgressMode?: ProgressMode | null
}): ScheduleAnalysis {
  const { cpm } = input
  const rb: ResolvedBaseline | null = input.baseline ?? (input.seriesBaseline ? {
    source: 'baseline_upload', scheduleId: input.seriesBaseline.scheduleId, label: input.seriesBaseline.label, dataDate: input.seriesBaseline.dataDate, uploadedAt: null,
    seriesIndex: null, designated: false, starts: input.seriesBaseline.starts ?? {}, finishes: input.seriesBaseline.finishes,
    header: `Baseline: '${input.seriesBaseline.label}'`, note: null,
  } : null)
  // A series Baseline given as finishes only (legacy callers) leaves the activities' own dates.
  const activities = rb && (input.baseline || input.seriesBaseline?.starts) ? applyBaseline(input.activities, rb) : input.activities
  const fromBaseline = rb?.source === 'baseline_upload' || rb?.source === 'p6_embedded'
  const work = activities.filter(isWork)
  const open = work.filter(isOpen)
  const violationById = new Map((cpm?.violations ?? []).map(v => [v.id, v]))
  // Forecast per activity: what logic says, even where a mandatory constraint on it or upstream of
  // it pins the displayed date earlier (cpm.logicTimes); a constraint that holds work later stands.
  const logicTimes = cpm?.logicTimes
  const logicDates: Record<string, { start: string; finish: string }> = {}
  for (const a of work) {
    if (!isOpen(a)) continue
    const l = logicTimes?.[a.id]
    const v = violationById.get(a.id)
    const lf = l?.earlyFinish ?? (!logicTimes && v ? (v.logicFinish ?? (v.type === 'MFO' ? v.logicDate : null)) : null)
    if (lf && a.earlyFinish && lf > a.earlyFinish) {
      const ls = l?.earlyStart ?? v?.logicStart ?? a.earlyStart ?? lf
      logicDates[a.id] = { start: a.actualStart || (a.earlyStart && a.earlyStart > ls ? a.earlyStart : ls), finish: lf }
    }
  }
  const forecastOf = (a: Activity): string | null => {
    if (!isOpen(a)) return a.actualFinish || a.earlyFinish
    return logicDates[a.id]?.finish ?? a.earlyFinish
  }
  const finishes = work.map(forecastOf).filter((d): d is string => !!d).sort()
  const forecastFinish = cpm?.logicFinish && finishes.length ? [cpm.logicFinish, finishes[finishes.length - 1]].sort()[1] : (finishes[finishes.length - 1] ?? null)
  const scheduledFinish = cpm?.projectFinish ?? work.map(a => (isOpen(a) ? a.earlyFinish : a.actualFinish || a.earlyFinish)).filter((d): d is string => !!d).sort().pop() ?? null
  const logicFinish = cpm?.logicFinish ?? forecastFinish
  const forecastBasis: 'scheduled' | 'logic' = forecastFinish && scheduledFinish && forecastFinish > scheduledFinish && (cpm?.violations.length ?? 0) > 0 ? 'logic' : 'scheduled'

  const fm = pickFinishMilestone(work, input.links, forecastOf, input.finishMilestoneId)
  // The activity that finishes last. On a tie: the completion milestone, else a milestone, else the end of the network,
  // so the date is named by what it means (Final Completion, not the punch list that ends the same day).
  const lastDay = finishes[finishes.length - 1]?.slice(0, 10), leads = new Set(input.links.map(l => l.from))
  const rank = (a: Activity) => Number(a.id === fm?.id) * 4 + Number(a.activityType === 'milestone') * 2 + Number(!leads.has(a.id))
  const last = lastDay ? work.filter(a => forecastOf(a)?.slice(0, 10) === lastDay).sort((x, y) => rank(y) - rank(x))[0] : undefined
  let finishMilestone: FinishMilestone | null = null
  if (fm) {
    const f = forecastOf(fm)
    const want = input.finishMilestoneId?.trim().toLowerCase()
    finishMilestone = {
      id: fm.id, code: fm.activityId, name: fm.name, baselineFinish: fm.baselineFinish, baselineSource: fm.baselineFinish ? (fromBaseline && input.baseline ? rb!.source as 'baseline_upload' | 'p6_embedded' : 'file') : null, forecastFinish: f,
      constraint: finishLimitOf(fm) ?? (fm.constraintType && fm.constraintDate ? { type: fm.constraintType, date: fm.constraintDate } : null),
      varianceDays: f && fm.baselineFinish ? calDays(fm.baselineFinish, f) : null,
      designated: !!want && (want === fm.id.toLowerCase() || want === fm.activityId.toLowerCase()),
      finished: !isOpen(fm),
      scheduledFinish: isOpen(fm) ? fm.earlyFinish : fm.actualFinish || fm.earlyFinish,
      logicFinish: isOpen(fm) ? (logicTimes?.[fm.id]?.earlyFinish ?? f) : f,
      basis: logicDates[fm.id] ? 'logic' : 'scheduled',
      heldBy: logicDates[fm.id] ? heldByOf(fm.id, input.links, cpm?.violations ?? [], work) : null,
    }
  }

  // Variance. In an update series with an upload marked Baseline, the finish milestone is measured
  // against that upload's forecast for the same activity code (P6 target dates move whenever the
  // project is re-baselined). Otherwise: the finish milestone against its own baseline; else the
  // project forecast against the latest baseline finish, but only when most activities carry a
  // baseline (a few baselined activities do not describe the project's baseline finish).
  let varianceDays: number | null = null
  // An achieved milestone has a date, not a forecast.
  const now = finishMilestone?.finished ? 'finished' : 'forecast'
  let varianceBasis = rb?.source === 'none' && rb.note ? `${rb.note} Variance cannot be measured.` : 'The file has no baseline dates, so variance cannot be measured.'
  const baselined = work.filter(a => a.baselineFinish)
  const sbFinish = fromBaseline && finishMilestone ? rb!.finishes[finishMilestone.code] ?? null : null
  if (finishMilestone?.forecastFinish && fromBaseline && sbFinish) {
    finishMilestone.baselineFinish = sbFinish
    finishMilestone.baselineSource = rb!.source as 'baseline_upload' | 'p6_embedded'
    finishMilestone.varianceDays = calDays(sbFinish, finishMilestone.forecastFinish)
    varianceDays = finishMilestone.varianceDays
    varianceBasis = rb!.source === 'baseline_upload'
      ? `${finishMilestone.code} ${finishMilestone.name}: ${now} ${fmtDate(finishMilestone.forecastFinish)} vs ${fmtDate(sbFinish)} in the Baseline upload "${rb!.label}"${rb!.dataDate ? ` (data date ${fmtDate(rb!.dataDate)})` : ''} (calendar days).`
      : `${finishMilestone.code} ${finishMilestone.name}: ${now} ${fmtDate(finishMilestone.forecastFinish)} vs ${fmtDate(sbFinish)} in the P6 project baseline "${rb!.label}" embedded in the file (calendar days).`
  } else if (finishMilestone?.varianceDays != null) {
    varianceDays = finishMilestone.varianceDays
    varianceBasis = `${finishMilestone.code} ${finishMilestone.name}: ${now} ${fmtDate(finishMilestone.forecastFinish)} vs baseline ${fmtDate(finishMilestone.baselineFinish)} (calendar days).`
  } else if (baselined.length && forecastFinish) {
    if (baselined.length >= work.length * 0.8) {
      const latest = baselined.map(a => a.baselineFinish!).sort().pop()!
      varianceDays = calDays(latest, forecastFinish)
      varianceBasis = `Project forecast finish ${fmtDate(forecastFinish)} vs the latest baseline finish ${fmtDate(latest)} (calendar days); the finish milestone has no baseline.`
    } else {
      varianceBasis = `Only ${baselined.length} of ${work.length} activities carry baseline dates, so a project variance would be misleading.`
    }
  }

  // An unstarted schedule (no actuals, no progress) cannot have slipped: its P6 target dates are
  // just planned dates (often copied from another version), so a difference from the recalculated
  // forecast is a planning difference, not a slip. Report it in the basis, never as variance.
  const started = work.some(a => a.actualStart || a.actualFinish || a.status !== 'not_started' || a.percentComplete > 0)
  if (!started && varianceDays != null && varianceDays !== 0 && !fromBaseline) {
    const diff = varianceDays
    varianceDays = null
    if (finishMilestone) finishMilestone.varianceDays = null
    varianceBasis = `No work has started${input.dataDate ? ` (data date ${fmtDate(input.dataDate)})` : ''}, so the file's baseline (target) dates are planned dates, not a statused baseline, and no slip is reported. ${varianceBasis.replace(/\.$/, '')}: ${Math.abs(diff)} calendar days ${diff > 0 ? 'later' : 'earlier'} by RunF9's recalculation, a difference between the file's dates and its logic. Mark an upload of this project as Baseline to measure variance against it.`
  }

  // State the basis when an overruled mandatory constraint holds the milestone's scheduled date.
  if (finishMilestone?.basis === 'logic' && finishMilestone.heldBy) {
    const h = finishMilestone.heldBy
    varianceBasis = `${varianceBasis} Measured on the logic-driven date ${fmtDate(finishMilestone.forecastFinish)} (${FINISH_LABELS.logic.toLowerCase()}); as scheduled it shows ${fmtDate(finishMilestone.scheduledFinish)} only because the ${h.type === 'MFO' ? 'Mandatory Finish' : 'Mandatory Start'} ${fmtDate(h.constraintDate)} on ${h.code === finishMilestone.code ? 'it' : `${h.code} ${h.name}`} overrules logic by ${h.days} work day${h.days === 1 ? '' : 's'}.`
  }

  // Float stays in work days of each activity's own calendar (P6 does the same): -10 on a 7-day
  // calendar is not -10 on a 5-day one, so the lowest value names its activity and calendar.
  const calName = (a: Activity) => {
    const id = a.calendarId || input.defaultCalendarId
    return (input.calendars ?? []).find(x => x.id === id)?.name ?? null
  }
  const withFloat = open.filter(a => Number.isFinite(a.totalFloat))
  const lowest = withFloat.length ? withFloat.reduce((m, a) => (a.totalFloat < m.totalFloat ? a : m)) : null
  const minFloat = lowest ? lowest.totalFloat : null
  const minFloatAt = lowest ? { code: lowest.activityId, calendar: calName(lowest) ?? 'own' } : null
  const negativeFloatCount = withFloat.filter(a => a.totalFloat < 0).length
  const violations = cpm?.violations ?? []

  // The driving path to present (traced through constraints) and the findings on it.
  const byId = new Map(work.map(a => [a.id, a]))
  const trace = cpm?.drivingTrace ?? { basis: 'scheduled' as const, path: cpm?.longestPath ?? [], constraints: [] }
  const drivingConstraints: DrivingConstraint[] = trace.constraints.map(c => ({ ...c, code: byId.get(c.id)?.activityId ?? c.id }))
  const firstOpen = trace.path.map(id => byId.get(id)).find((a): a is Activity => !!a && isOpen(a))
  const startConstraint = firstOpen && firstOpen.constraintType && firstOpen.constraintDate && !drivingConstraints.some(c => c.id === firstOpen.id)
    && !(firstOpen.actualStart && START_TYPES.has(normType(firstOpen.constraintType)))
    ? { id: firstOpen.id, code: firstOpen.activityId, type: normType(firstOpen.constraintType), date: firstOpen.constraintDate, effect: 'start' as const }
    : null
  if (startConstraint) drivingConstraints.unshift(startConstraint)
  const endAct = trace.path.length ? byId.get(trace.path[trace.path.length - 1]) : undefined
  const openEnd = endAct && isOpen(endAct) && endAct.activityType !== 'milestone' && !leads.has(endAct.id) && endAct.id !== finishMilestone?.id
    ? { id: endAct.id, code: endAct.activityId } : null
  const drivingPath: NonNullable<ScheduleAnalysis['drivingPath']> = { basis: trace.basis, ids: trace.path, constraints: drivingConstraints, openEnd }

  const reasons: string[] = []
  let status: ScheduleStatus = 'on_track'
  const bump = (s: ScheduleStatus, why: string) => {
    reasons.push(why)
    if (s === 'at_risk' || (s === 'attention' && status === 'on_track')) status = s
  }
  if (!work.length) bump('attention', 'This upload has no activities.')
  else if (!open.length) status = 'complete'
  else {
    if (negativeFloatCount > 0 && lowest) {
      const cal = calName(lowest)
      bump('at_risk', `${negativeFloatCount} open ${negativeFloatCount === 1 ? 'activity has' : 'activities have'} negative float (lowest ${minFloat} work days on ${lowest.activityId}, counted on ${cal ? `its "${cal}" calendar` : 'its own calendar'}).`)
    }
    if (violations.length) bump('at_risk', `${violations.length} mandatory constraint${violations.length === 1 ? ' overrules' : 's overrule'} logic (up to ${Math.max(...violations.map(v => v.days))} work days).`)
    if (finishMilestone?.basis === 'logic' && finishMilestone.heldBy) {
      const h = finishMilestone.heldBy
      bump('at_risk', `${finishMilestone.code} ${finishMilestone.name}: ${FINISH_LABELS.logic.toLowerCase()} ${fmtDate(finishMilestone.logicFinish)}; ${FINISH_LABELS.scheduled.toLowerCase()} ${fmtDate(finishMilestone.scheduledFinish)}, held by the ${h.type === 'MFO' ? 'Mandatory Finish' : 'Mandatory Start'} ${fmtDate(h.constraintDate)} on ${h.code === finishMilestone.code ? 'the milestone itself' : h.code}.`)
    }
    for (const c of drivingConstraints.slice(0, 3)) {
      const label = CONSTRAINT_NAMES[c.type] ?? c.type
      bump('attention', c.effect === 'start'
        ? `The driving path starts at ${c.code}, which carries a ${label} constraint ${fmtDate(c.date)}: a typed date, not logic, may be driving the finish.`
        : `The driving path is traced through ${c.code}, whose ${label} constraint ${fmtDate(c.date)} holds it ${c.effect} than logic; the longest path stops there in P6.`)
    }
    if (openEnd) bump('attention', `${openEnd.code} has no successor but drives the project finish (an open end): tie it to the completion milestone.`)
    // When the milestone is not the last activity, the reason names it, so it is not read against the project's finish.
    const measured = finishMilestone?.varianceDays != null && finishMilestone.forecastFinish && forecastFinish && day(finishMilestone.forecastFinish) !== day(forecastFinish) ? `${finishMilestone.code} ${finishMilestone.name}` : 'Forecast finish'
    const moved = finishMilestone?.finished && measured !== 'Forecast finish' ? 'finished' : 'is'
    if (varianceDays != null && varianceDays > 14) bump('at_risk', `${measured} ${moved} ${varianceDays} calendar days behind baseline.`)
    else if (varianceDays != null && varianceDays > 0) bump('attention', `${measured} ${moved} ${varianceDays} calendar day${varianceDays === 1 ? '' : 's'} behind baseline.`)
    // A date entered in RunF9 is the contract milestone's: a punch list and Final Completion may follow it. The file's
    // Must Finish By is the project's, as in P6 (the whole network's late finish): the last activity must meet it.
    const own = !!input.enteredRequired && !!finishMilestone?.forecastFinish
    const completion = own ? finishMilestone!.forecastFinish : forecastFinish
    const required = input.enteredRequired ?? input.mustFinishBy
    if (required && completion && day(completion) > day(required)) {
      const apart = !own && !!last && last.id !== fm?.id
      const ms = own ? `${finishMilestone!.code} ${finishMilestone!.name}` : last ? `${last.activityId} ${last.name}${apart ? ', the last activity,' : ''}` : null
      const by = `the required finish ${fmtDate(required)}${input.enteredRequired ? ' entered in RunF9' : ' (Must Finish By)'}`
      const over = `${calDays(required, completion)} calendar day${calDays(required, completion) === 1 ? '' : 's'} after ${by}.`
      bump('at_risk', !ms ? `Forecast finish ${fmtDate(completion)} is ${over}`
        : !apart && finishMilestone?.finished ? `${ms} finished ${fmtDate(completion)}, ${over}`
          : `${ms} is forecast for ${fmtDate(completion)}, ${own ? `after ${by}.` : over}`)
    }
    // A date typed for the milestone does not replace the project's own: work after the milestone still has to meet it.
    const must = input.mustFinishBy
    if (own && must && forecastFinish && last && day(completion!) !== day(forecastFinish) && day(forecastFinish) > day(must)) {
      const n = calDays(must, forecastFinish)
      bump('at_risk', `${last.activityId} ${last.name}, the last activity, is forecast for ${fmtDate(forecastFinish)}, ${n} calendar day${n === 1 ? '' : 's'} after the required finish ${fmtDate(must)} (Must Finish By).`)
    }
    if (input.today && forecastFinish && day(forecastFinish) < day(input.today)) {
      // Named when it is not the milestone's date, so it is not read as a second forecast for the milestone.
      const apart = finishMilestone?.forecastFinish && day(finishMilestone.forecastFinish) !== day(forecastFinish) && last
      bump('at_risk', apart ? `The forecast for the last activity, ${last.activityId} ${last.name}, ${fmtDate(forecastFinish)}, has already passed.` : `Forecast finish ${fmtDate(forecastFinish)} has already passed.`)
    }
    // Without logic there is no float or critical path to judge: say so instead of looking healthy.
    const workIds = new Set(work.map(a => a.id))
    if (work.length > 1 && !input.links.some(l => workIds.has(l.from) && workIds.has(l.to))) {
      bump('attention', `No logic links: the file has no relationships between its ${work.length} activities, so float and the critical path cannot be calculated. Import the logic (for a P6 Excel file, the TASKPRED sheet) or an XER/XML export.`)
    }
    // Execution against the baseline (DCMA #11 Missed Tasks / #14 BEI at the default thresholds).
    const ex = baselineExecution(
      work.map(a => ({ id: a.id, code: a.activityId, name: a.name, type: a.activityType, duration: a.duration, status: a.status, percentComplete: a.percentComplete, actualFinish: a.actualFinish, baselineStart: a.baselineStart, baselineFinish: a.baselineFinish })),
      input.dataDate ?? null,
    )
    if (ex) {
      const R = DEFAULT_DCMA_RULES
      if (roundIndex(ex.bei) < R.indexTarget) bump('attention', `Baseline execution index is ${fmtIndex(ex.bei)}, below ${R.indexTarget.toFixed(2)}: ${ex.completed} tasks complete against ${ex.due} baselined to finish before ${fmtDate(input.dataDate)}.${ex.unbaselinedCompleted ? ` ${ex.unbaselinedCompleted} completed ${ex.unbaselinedCompleted === 1 ? 'task' : 'tasks'} with no baseline ${ex.unbaselinedCompleted === 1 ? 'is' : 'are'} not counted.` : ''}`)
      if (ex.missed / ex.due > R.maxPct / 100) bump('attention', `${ex.missed} of ${ex.due} tasks baselined to finish before ${fmtDate(input.dataDate)} finished late or not at all.`)
    }
  }

  // Nothing to be on track against: no baseline variance and no required finish.
  if (status === 'on_track' && varianceDays == null && !input.mustFinishBy && !input.enteredRequired) status = 'no_baseline'

  let recalc: ScheduleAnalysis['recalc'] = null
  if (input.fileValues && input.fileValues.size) {
    // Every differing activity is kept (no sample cap): the QA/QC report lists them all.
    const samples: RecalcDifference[] = []
    const fileForecastsBeforeDataDate: FileForecastBeforeDataDate[] = []
    let compared = 0
    const precise = isPrecise(cpm)
    for (const a of open) {
      const f = input.fileValues.get(a.id)
      if (!f) continue
      const dd = input.dataDate
      const notStarted = !a.actualStart
      if (dd && ((notStarted && f.earlyStart && day(f.earlyStart) < dd) || (f.earlyFinish && day(f.earlyFinish) < dd))) {
        fileForecastsBeforeDataDate.push({ id: a.id, code: a.activityId, earlyStart: f.earlyStart ?? null, earlyFinish: f.earlyFinish, notStarted })
      }
      if (!f.earlyFinish && f.totalFloat == null) continue
      compared++
      const d = fileDifference(a, f, precise ? cpm!.times[a.id] : undefined, input.calendars ?? [], input.defaultCalendarId ?? null)
      if (d) samples.push(d)
    }
    recalc = { compared, differing: samples.length, samples, ...(precise ? { precision: 'minute' as const } : {}), ...(input.dataDate ? { fileForecastsBeforeDataDate } : {}) }
  }

  return {
    version: 1, engine: ANALYSIS_ENGINE, progressMode: cpm?.progressMode ?? 'retained', fileProgressMode: input.fileProgressMode ?? null, forecastFinish, reportedFinish: input.reportedFinish, mustFinishBy: input.mustFinishBy,
    forecastBasis, scheduledFinish, logicFinish, logicDates, drivingPath,
    enteredRequired: input.enteredRequired?.slice(0, 10) ?? null, lastActivity: last ? { id: last.id, code: last.activityId, name: last.name } : null,
    finishMilestone, varianceDays, varianceBasis, baseline: rb ? summarizeBaseline(rb) : null, minFloat, minFloatAt, negativeFloatCount, violations, longestPath: cpm?.longestPath ?? [],
    ...(cpm?.longestPathSet ? { longestPathSet: cpm.longestPathSet } : {}),
    status, statusReasons: reasons, recalc,
  }
}

const CONSTRAINT_NAMES: Record<string, string> = {
  SNET: 'Start On or After', SNLT: 'Start On or Before', FNET: 'Finish On or After', FNLT: 'Finish On or Before',
  SO: 'Start On', FO: 'Finish On', MSO: 'Mandatory Start', MFO: 'Mandatory Finish',
}
const START_TYPES = new Set(['SNET', 'SNLT', 'SO', 'MSO'])
const normType = (t: string) => {
  const u = t.toUpperCase().replace(/^CS_/, '')
  return ({ MANDSTART: 'MSO', MANDFIN: 'MFO', MANDFINISH: 'MFO', MEOA: 'FNET', MEOB: 'FNLT', MSOA: 'SNET', MSOB: 'SNLT', MEO: 'FO' } as Record<string, string>)[u] ?? u
}

/**
 * The overruled mandatory constraint that holds an activity's scheduled date: on the activity itself,
 * else the upstream one whose logic date is latest.
 */
function heldByOf(id: string, links: { from: string; to: string }[], violations: CpmResult['violations'], work: Activity[]): FinishMilestone['heldBy'] {
  if (!violations.length) return null
  const vById = new Map(violations.map(v => [v.id, v]))
  const own = vById.get(id)
  let v = own
  if (!v) {
    const preds = new Map<string, string[]>()
    for (const l of links) preds.set(l.to, [...(preds.get(l.to) ?? []), l.from])
    const seen = new Set<string>()
    const stack = [...(preds.get(id) ?? [])]
    const found: CpmResult['violations'] = []
    while (stack.length) {
      const cur = stack.pop()!
      if (seen.has(cur)) continue
      seen.add(cur)
      const hit = vById.get(cur)
      if (hit) found.push(hit)
      stack.push(...(preds.get(cur) ?? []))
    }
    v = found.sort((a, b) => (b.logicFinish ?? b.logicDate).localeCompare(a.logicFinish ?? a.logicDate))[0]
  }
  if (!v) return null
  const a = work.find(x => x.id === v!.id)
  return { code: a?.activityId ?? v.id, name: a?.name ?? '', type: v.type, constraintDate: v.constraintDate, logicDate: v.logicFinish ?? v.logicDate, days: v.days }
}
