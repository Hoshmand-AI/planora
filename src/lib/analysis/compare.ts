// Update-to-update comparison of two uploads of the same project (e.g. Update 5 vs Update 6, or the
// baseline vs the current update). Activities are matched by activity ID (P6 task code / MSP ID),
// relationships by predecessor code + successor code + type, calendars by name. Pure, so it is unit tested.
//
// This is the evidence a monthly update review and a windows / time-impact analysis start from:
// what moved, what was added or deleted, which logic, durations, constraints and calendars changed,
// which actual dates were rewritten after the fact, and where float eroded.
//
// Finish causes: given the windows attribution of the same pair (analyzeWindow), the causes are its
// activity-level drivers on the logic-driven path to the finish, in calendar days that add up to the
// windows movement, so compare and windows agree. Without it, a heuristic lists changes on the
// driving path to the finish milestone (never work behind an overruled mandatory constraint).
// Dates in rows are calendar days (unit 'cd'), durations and float work days ('wd'), with each
// row's calendar by name; the latest-finishing activity is read from the same activity dates.

import type { FinishDate, FinishPosition } from './finish-position'
import type { Activity, Relationship, Schedule } from '@/lib/db'
import type { CpmResult, ScheduleOptions, WorkCalendar } from '@/lib/planning/types'
import { lagIsElapsed, num2 } from '@/lib/figures'
import { fmtDate } from '@/lib/format'
import { comparableDays, dayDelta } from '@/lib/planning/cpm-input'
import { constraintText, sameConstraints } from '@/lib/planning/uploaded-edits'
import type { DriverChange, WindowRow } from '@/lib/analysis/windows'
import { absorbedText } from '@/lib/analysis/windows'

const finishesOf = (s: CompareSide): FinishDate[] => [s.finish?.lead, s.finish?.beside].filter((f): f is FinishDate => !!f).sort((x, y) => Number(x.last) - Number(y.last))

export interface CompareSide {
  schedule: Pick<Schedule, 'id' | 'name' | 'version' | 'dataDate'> & { forecastFinish: string | null; projectKey?: string | null }
  activities: Activity[]
  relationships: Relationship[]
  /** Activity ids on the longest path: every driving branch (longestPathSet) where there are several */
  longestPath?: string[]
  finishMilestone?: { code: string; forecastFinish: string | null } | null
  /** The update's finishes, each with its activity (finish-position.ts) */
  finish?: Pick<FinishPosition, 'lead' | 'beside' | 'lastActivity'> | null
  /** The schedule's calendars; activity calendars are compared by calendar name, not by internal id */
  calendars?: WorkCalendar[]
  defaultCalendarId?: string | null
  /** Mandatory constraints that overrule logic (ScheduleAnalysis.violations) */
  violations?: CpmResult['violations']
  /** The path logic alone would drive (through mandatory constraints), activity ids */
  logicLongestPath?: string[]
  /** The finish logic alone produces (CpmResult.logicFinish) */
  logicFinish?: string | null
  /** The calendar the schedule counts lags on */
  options?: ScheduleOptions | null
  /**
   * A P6 file: its activities' target finish is P6's planned date, which moves with every reschedule and is no baseline, so
   * baseline changes are read from the project baseline the file carries (finish by activity code), when it carries one.
   */
  p6?: { baselineFinishes: Record<string, string> | null } | null
}

/** A change that can explain finish movement (attribution by cause, not a recalculation). */
export interface FinishCause {
  kind: 'mandatory_constraint' | 'driving_duration' | 'driving_logic' | 'driving_constraint' | 'driving_calendar' | 'progress' | 'added_activity' | 'driving_other' | 'unattributed'
  code: string
  detail: string
  /** Work days, for duration changes */
  delta?: number | null
  /**
   * Calendar days of the finish movement this cause accounts for, from the windows attribution of
   * the same pair (present only when compare was given it). The causes with days add up to
   * windowAttribution.movement.
   */
  days?: number | null
  /** The same in work days on the activity's calendar */
  workDays?: number | null
  /** Overruled mandatory constraint downstream on the driving path that hides this slip as scheduled */
  hiddenBy?: string | null
}

/** Where a mandatory constraint holds the finish milestone: the constrained date next to logic's. */
export interface FinishBasis { code: string; type: 'MSO' | 'MFO'; constrainedFinish: string; logicFinish: string; days: number }

export interface ActivityChange {
  code: string
  name: string
  field: 'duration' | 'remaining' | 'start' | 'finish' | 'float' | 'constraint' | 'calendar' | 'actual_start' | 'actual_finish' | 'name' | 'baseline_finish'
  before: string | number | null
  after: string | number | null
  /** For dates: calendar days after - before; for numbers: after - before */
  delta: number | null
  /** Unit of before/after/delta: work days (durations, float) or calendar days (dates); null for text */
  unit: 'wd' | 'cd' | null
  /** The activity's calendar (by name) in the later update */
  calendar: string | null
}

/** A change to a calendar's definition, matched by calendar name across the two updates. */
export interface CalendarChange {
  calendar: string
  field: 'added' | 'removed' | 'work_week' | 'hours_per_day' | 'holidays_added' | 'holidays_removed' | 'work_days_added' | 'work_days_removed'
  before: string | null
  after: string | null
}

export interface ScheduleComparison {
  /** `finishes`: the contract milestone's forecast, then the last activity's when it finishes on another day, each named */
  before: { id: string; name: string; version: string; dataDate: string | null; forecastFinish: string | null; finishes?: FinishDate[] }
  after: { id: string; name: string; version: string; dataDate: string | null; forecastFinish: string | null; finishes?: FinishDate[] }
  /**
   * Calendar days the forecast finish moved (+ = later), measured on the same finish activity in both
   * updates when there is one (finishActivity); otherwise on the project forecast finish.
   */
  finishMovement: number | null
  /**
   * Calendar days the latest-finishing activity moved, whichever activity finishes last, on the same
   * basis as the activity dates (RunF9's recalculated dates; latestFinish names the activities)
   */
  projectFinishMovement: number | null
  /** The latest-finishing activity in each update, from the activity dates */
  latestFinish: { before: { code: string; date: string } | null; after: { code: string; date: string } | null }
  /**
   * The windows attribution of this pair, when compare was given it: finishCauses then come from it
   * (activity-level drivers on the logic-driven driving path) and their days add up to movement.
   */
  windowAttribution: { finishCode: string | null; movement: number | null; asScheduledMovement: number | null; unattributed: number; hidden: string[] } | null
  /** Activity whose finish finishMovement measures (null: project forecast finish) */
  finishActivity: string | null
  milestoneMovement: { code: string; before: string | null; after: string | null; delta: number | null } | null
  /** Mandatory finish constraint that holds the finish while logic would push it later */
  finishHeldBy: { code: string; constraintDate: string; logicDate: string; days: number } | null
  /** Changes that explain the finish movement: mandatory constraints, durations and logic on the driving path */
  finishCauses: FinishCause[]
  /** Constrained vs logic-driven finish of the finish milestone in each update (null: not held by a constraint) */
  finishBasis: { before: FinishBasis | null; after: FinishBasis | null }
  matched: number
  added: { code: string; name: string }[]
  deleted: { code: string; name: string }[]
  /** `elapsed`: the lag runs on a 24-hour calendar, so it is elapsed days, not work days */
  logicAdded: { pred: string; succ: string; type: string; lag: number; elapsed?: boolean }[]
  logicDeleted: { pred: string; succ: string; type: string; lag: number; elapsed?: boolean }[]
  lagChanged: { pred: string; succ: string; type: string; before: number; after: number; beforeElapsed?: boolean; elapsed?: boolean }[]
  changes: ActivityChange[]
  calendarChanges: CalendarChange[]
  /** Actual dates that changed after they were first reported (should not happen) */
  actualsRewritten: ActivityChange[]
  /** Open activities whose total float dropped, largest drop first */
  floatErosion: { code: string; name: string; before: number; after: number; delta: number }[]
  /** left includes driving-path activities deleted in the later update (also listed in leftDeleted) */
  criticalPath: { entered: string[]; left: string[]; leftDeleted: string[] }
  progress: { started: string[]; finished: string[] }
  /** Problems with the pairing itself: different projects, reversed order, same data date */
  warnings: string[]
  summary: string[]
}

const DAY = 86_400_000
const calDays = (a: string | null | undefined, b: string | null | undefined) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / DAY) : null)
const work = (a: Activity) => a.activityType !== 'summary'
const relKey = (p: string, s: string, t: string) => `${p}→${s}|${t}`
const calKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ')
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const weekLabel = (c: WorkCalendar) => [...c.workDays].sort((x, y) => x - y).map(d => WD[d]).join(', ') || 'none'
const dateList = (ds: string[]) => (ds.length > 6 ? `${ds.slice(0, 6).map(d => fmtDate(d)).join(', ')} and ${ds.length - 6} more` : ds.map(d => fmtDate(d)).join(', '))

/** Compare the calendars of two updates by name (ids are renumbered by P6 exports and round trips). */
export function compareCalendars(before: WorkCalendar[], after: WorkCalendar[]): CalendarChange[] {
  const out: CalendarChange[] = []
  const bBy = new Map(before.map(c => [calKey(c.name), c]))
  const aBy = new Map(after.map(c => [calKey(c.name), c]))
  for (const [k, b] of bBy) {
    const a = aBy.get(k)
    if (!a) { out.push({ calendar: b.name, field: 'removed', before: `${weekLabel(b)} × ${b.hoursPerDay}h`, after: null }); continue }
    if (weekLabel(a) !== weekLabel(b)) out.push({ calendar: a.name, field: 'work_week', before: weekLabel(b), after: weekLabel(a) })
    if (Math.abs(a.hoursPerDay - b.hoursPerDay) > 0.01) out.push({ calendar: a.name, field: 'hours_per_day', before: String(b.hoursPerDay), after: String(a.hoursPerDay) })
    const diff = (x: string[] = [], y: string[] = []) => { const ys = new Set(y); return x.filter(d => !ys.has(d)).sort() }
    const hAdded = diff(a.holidays, b.holidays), hRemoved = diff(b.holidays, a.holidays)
    const wAdded = diff(a.extraWorkDays, b.extraWorkDays), wRemoved = diff(b.extraWorkDays, a.extraWorkDays)
    if (hAdded.length) out.push({ calendar: a.name, field: 'holidays_added', before: null, after: dateList(hAdded) })
    if (hRemoved.length) out.push({ calendar: a.name, field: 'holidays_removed', before: dateList(hRemoved), after: null })
    if (wAdded.length) out.push({ calendar: a.name, field: 'work_days_added', before: null, after: dateList(wAdded) })
    if (wRemoved.length) out.push({ calendar: a.name, field: 'work_days_removed', before: dateList(wRemoved), after: null })
  }
  for (const [k, a] of aBy) if (!bBy.has(k)) out.push({ calendar: a.name, field: 'added', before: null, after: `${weekLabel(a)} × ${a.hoursPerDay}h` })
  return out
}

const CAL_CHANGE_TEXT: Record<CalendarChange['field'], (c: CalendarChange) => string> = {
  added: c => `calendar "${c.calendar}" added (${c.after})`,
  removed: c => `calendar "${c.calendar}" removed (${c.before})`,
  work_week: c => `"${c.calendar}" work week ${c.before} → ${c.after}`,
  hours_per_day: c => `"${c.calendar}" hours per day ${c.before} → ${c.after}`,
  holidays_added: c => `"${c.calendar}" non-work days added: ${c.after}`,
  holidays_removed: c => `"${c.calendar}" non-work days removed: ${c.before}`,
  work_days_added: c => `"${c.calendar}" exception work days added: ${c.after}`,
  work_days_removed: c => `"${c.calendar}" exception work days removed: ${c.before}`,
}
export const describeCalendarChange = (c: CalendarChange) => CAL_CHANGE_TEXT[c.field](c)

/**
 * Compare two updates. Pass `window` (analyzeWindow of the same pair, earlier → later) so the finish
 * causes are the windows attribution's activity-level drivers and agree with the windows analysis.
 */
export function compareSchedules(before: CompareSide, after: CompareSide, opts: { window?: WindowRow | null } = {}): ScheduleComparison {
  const bActs = before.activities.filter(work)
  const aActs = after.activities.filter(work)
  const bByCode = new Map(bActs.map(a => [a.activityId, a]))
  const aByCode = new Map(aActs.map(a => [a.activityId, a]))
  const bCodeOf = new Map(before.activities.map(a => [a.id, a.activityId]))
  const aCodeOf = new Map(after.activities.map(a => [a.id, a.activityId]))

  // Calendars are identified by name: P6 renumbers clndr_id on export/import, so ids differ across
  // updates of the same project. Without calendar data, fall back to the id.
  const calName = (side: CompareSide, id: string | null | undefined): string | null => {
    const ref = id || side.defaultCalendarId || null
    if (!side.calendars?.length) return ref
    const c = side.calendars.find(x => x.id === ref)
    return c ? c.name : ref
  }

  const added = aActs.filter(a => !bByCode.has(a.activityId)).map(a => ({ code: a.activityId, name: a.name }))
  const deleted = bActs.filter(a => !aByCode.has(a.activityId)).map(a => ({ code: a.activityId, name: a.name }))

  const changes: ActivityChange[] = []
  const actualsRewritten: ActivityChange[] = []
  const floatErosion: ScheduleComparison['floatErosion'] = []
  const started: string[] = [], finished: string[] = []
  const UNIT: Partial<Record<ActivityChange['field'], 'wd' | 'cd'>> = { duration: 'wd', remaining: 'wd', float: 'wd', start: 'cd', finish: 'cd', actual_start: 'cd', actual_finish: 'cd', baseline_finish: 'cd' }
  const unitOf = (c: Omit<ActivityChange, 'unit'>): ActivityChange => ({ ...c, unit: UNIT[c.field] ?? null })
  const push = (c: Omit<ActivityChange, 'unit'>) => changes.push(unitOf(c))
  const p6 = !!before.p6 || !!after.p6
  const baselineOf = (side: CompareSide, x: Activity) => (p6 ? side.p6?.baselineFinishes?.[x.activityId] : x.baselineFinish)?.slice(0, 10) ?? null
  let matched = 0
  for (const a of aActs) {
    const b = bByCode.get(a.activityId)
    if (!b) continue
    matched++
    const base = { code: a.activityId, name: a.name, calendar: calName(after, a.calendarId) }
    const days = comparableDays(b, a)
    if (days(b.duration) !== days(a.duration)) push({ ...base, field: 'duration', before: b.duration, after: a.duration, delta: dayDelta(b.duration, a.duration) })
    if (a.status !== 'complete' && b.status !== 'complete' && days(b.remainingDuration) !== days(a.remainingDuration) && a.status === 'in_progress' && b.status === 'in_progress') {
      push({ ...base, field: 'remaining', before: b.remainingDuration, after: a.remainingDuration, delta: dayDelta(b.remainingDuration, a.remainingDuration) })
    }
    const bs = b.actualStart || b.earlyStart, as = a.actualStart || a.earlyStart
    const ds = calDays(bs, as)
    if (ds) push({ ...base, field: 'start', before: bs, after: as, delta: ds })
    const bf = b.actualFinish || b.earlyFinish, af = a.actualFinish || a.earlyFinish
    const df = calDays(bf, af)
    if (df) push({ ...base, field: 'finish', before: bf, after: af, delta: df })
    if (b.name !== a.name) push({ ...base, field: 'name', before: b.name, after: a.name, delta: null })
    if (!sameConstraints(b, a)) push({ ...base, field: 'constraint', before: constraintText(b), after: constraintText(a), delta: null })
    const bc = calName(before, b.calendarId), ac = calName(after, a.calendarId)
    if ((bc === null ? null : calKey(bc)) !== (ac === null ? null : calKey(ac))) push({ ...base, field: 'calendar', before: bc, after: ac, delta: null })
    const bb = baselineOf(before, b), ab = baselineOf(after, a)
    if (bb && ab && bb !== ab) push({ ...base, field: 'baseline_finish', before: bb, after: ab, delta: calDays(bb, ab) })
    // Actuals already reported should not change in a later update.
    if (b.actualStart && b.actualStart !== a.actualStart) actualsRewritten.push(unitOf({ ...base, field: 'actual_start', before: b.actualStart, after: a.actualStart, delta: calDays(b.actualStart, a.actualStart) }))
    if (b.actualFinish && b.actualFinish !== a.actualFinish) actualsRewritten.push(unitOf({ ...base, field: 'actual_finish', before: b.actualFinish, after: a.actualFinish, delta: calDays(b.actualFinish, a.actualFinish) }))
    if (!b.actualStart && a.actualStart) started.push(a.activityId)
    if (!b.actualFinish && a.actualFinish) finished.push(a.activityId)
    if (a.status !== 'complete' && b.status !== 'complete' && a.totalFloat < b.totalFloat) {
      floatErosion.push({ ...base, before: b.totalFloat, after: a.totalFloat, delta: dayDelta(b.totalFloat, a.totalFloat) })
    }
  }
  // Most negative resulting float first (the work now driving a slip), then the largest drop.
  floatErosion.sort((x, y) => Math.min(0, x.after) - Math.min(0, y.after) || x.delta - y.delta)
  const calendarChanges = before.calendars && after.calendars ? compareCalendars(before.calendars, after.calendars) : []

  const relMap = (rels: Relationship[], codeOf: Map<string, string>, side: CompareSide) => {
    const m = new Map<string, { pred: string; succ: string; type: string; lag: number; elapsed?: boolean }>()
    for (const r of rels) {
      const p = codeOf.get(r.predecessorId), s = codeOf.get(r.successorId)
      if (p && s) m.set(relKey(p, s, r.type), { pred: p, succ: s, type: r.type, lag: r.lag, ...(r.lag && lagIsElapsed(r, side.options) ? { elapsed: true } : {}) })
    }
    return m
  }
  const bRel = relMap(before.relationships, bCodeOf, before)
  const aRel = relMap(after.relationships, aCodeOf, after)
  const logicAdded = [...aRel].filter(([k]) => !bRel.has(k)).map(([, v]) => v)
  const logicDeleted = [...bRel].filter(([k]) => !aRel.has(k)).map(([, v]) => v)
  const lagChanged = [...aRel].filter(([k, v]) => bRel.has(k) && (bRel.get(k)!.lag !== v.lag || !!bRel.get(k)!.elapsed !== !!v.elapsed)).map(([k, v]) => ({
    pred: v.pred, succ: v.succ, type: v.type, before: bRel.get(k)!.lag, after: v.lag, ...(bRel.get(k)!.elapsed ? { beforeElapsed: true } : {}), ...(v.elapsed ? { elapsed: true } : {}),
  }))

  const pathCodes = (side: CompareSide, codeOf: Map<string, string>) => new Set((side.longestPath?.length ? side.longestPath : side.activities.filter(x => x.isCritical).map(x => x.id)).map(id => codeOf.get(id)).filter((c): c is string => !!c))
  const bPath = pathCodes(before, bCodeOf), aPath = pathCodes(after, aCodeOf)
  const entered = [...aPath].filter(c => !bPath.has(c))
  // A driving-path activity deleted in the later update has left the path too.
  const leftDeleted = [...bPath].filter(c => !aByCode.has(c) && bByCode.has(c))
  const left = [...bPath].filter(c => !aPath.has(c) && (!aByCode.has(c) ? bByCode.has(c) : aByCode.get(c)!.status !== 'complete'))

  // Finish movement is measured on the same finish activity in both updates, so a different activity
  // becoming the last one does not read as a slip or a gain.
  // The latest-finishing activity on the activity dates themselves (the dates every row shows).
  const latestOf = (acts: Activity[], named: string | undefined) => {
    let best: { code: string; date: string } | null = null
    for (const x of acts) {
      if (x.activityType === 'loe') continue
      const d = x.actualFinish || x.earlyFinish
      // On a tie, the activity every other page calls the last one.
      if (d && (!best || d.slice(0, 10) > best.date.slice(0, 10) || (d.slice(0, 10) === best.date.slice(0, 10) && x.activityId === named))) best = { code: x.activityId, date: d }
    }
    return best
  }
  const latestFinish = { before: latestOf(bActs, before.finish?.lastActivity?.code), after: latestOf(aActs, after.finish?.lastActivity?.code) }
  const projectFinishMovement = latestFinish.before && latestFinish.after
    ? calDays(latestFinish.before.date, latestFinish.after.date)
    : calDays(before.schedule.forecastFinish, after.schedule.forecastFinish)
  const finishOn = (side: CompareSide, byCode: Map<string, Activity>, code: string) =>
    side.finishMilestone?.code === code ? side.finishMilestone.forecastFinish : (byCode.get(code)?.actualFinish || byCode.get(code)?.earlyFinish || null)
  const fmCode = after.finishMilestone?.code ?? before.finishMilestone?.code ?? null
  let milestoneMovement: ScheduleComparison['milestoneMovement'] = null
  let finishActivity: string | null = null
  let finishMovement = calDays(before.schedule.forecastFinish, after.schedule.forecastFinish)
  if (fmCode) {
    const bd = finishOn(before, bByCode, fmCode), ad = finishOn(after, aByCode, fmCode)
    milestoneMovement = { code: fmCode, before: bd, after: ad, delta: calDays(bd, ad) }
    if (bd && ad) { finishActivity = fmCode; finishMovement = milestoneMovement.delta }
  }
  const finishChanged = !!(before.finishMilestone?.code && after.finishMilestone?.code && before.finishMilestone.code !== after.finishMilestone.code)

  // Did a mandatory finish hold the date while logic slipped?
  let finishHeldBy: ScheduleComparison['finishHeldBy'] = null
  if (finishMovement != null && finishMovement <= 0) {
    const mfo = (after.violations || []).filter(v => v.type === 'MFO' && v.days > 0)
    const onFinish = mfo.find(v => aCodeOf.get(v.id) === (finishActivity ?? fmCode))
    const v = onFinish ?? mfo.find(x => !after.schedule.forecastFinish || x.logicDate > after.schedule.forecastFinish) ?? null
    if (v) finishHeldBy = { code: aCodeOf.get(v.id) ?? v.id, constraintDate: v.constraintDate, logicDate: v.logicDate, days: v.days }
  }

  // Constrained vs logic-driven finish on each side's finish milestone.
  const basisOf = (side: CompareSide, codeOf: Map<string, string>): FinishBasis | null => {
    const code = side.finishMilestone?.code ?? fmCode
    if (!code) return null
    const v = (side.violations || []).find(x => codeOf.get(x.id) === code && x.days > 0)
    return v ? { code, type: v.type, constrainedFinish: v.constraintDate, logicFinish: v.logicDate, days: v.days } : null
  }
  const finishBasis = { before: basisOf(before, bCodeOf), after: basisOf(after, aCodeOf) }

  const isMand = (k: string | number | null) => typeof k === 'string' && /^(MSO|MFO)\b/.test(k)
  const finishCauses: FinishCause[] = []
  const w = opts.window ?? null
  let windowAttribution: ScheduleComparison['windowAttribution'] = null
  if (w) {
    // The windows attribution of the same pair: activity-level drivers on the logic-driven driving path
    // to the finish (activities off that path, e.g. behind a mandatory constraint that cuts them off,
    // are not listed), in calendar days that add up to the windows movement.
    windowAttribution = { finishCode: w.finishCode, movement: w.movement, asScheduledMovement: w.asScheduled.movement, unattributed: w.unattributed, hidden: w.hidden.map(h => h.text) }
    const KIND: Record<DriverChange['kind'], FinishCause['kind']> = {
      added: 'added_activity', duration: 'driving_duration', remaining: 'driving_duration', logic: 'driving_logic', constraint: 'driving_constraint', calendar: 'driving_calendar', progress: 'progress',
    }
    for (const d of w.drivers) {
      const first = d.changes[0]
      let kind: FinishCause['kind'] = first ? KIND[first.kind] : 'driving_other'
      if (first?.kind === 'constraint' && /\b(MSO|MFO)\b/.test(first.detail)) kind = 'mandatory_constraint'
      const dur = d.changes.find(c => c.kind === 'duration' || c.kind === 'remaining')
      finishCauses.push({
        kind, code: d.code, days: d.days, workDays: d.workDays, hiddenBy: d.hiddenBy, ...(dur ? { delta: dur.delta ?? null } : {}),
        detail: `${d.changes.length ? d.changes.map(c => c.detail).join('; ') : 'driving-path timing (no change recorded on the activity itself)'}${d.absorbed ? `; ${absorbedText(d.absorbed)}` : ''}${d.hiddenBy ? `; hidden as scheduled by the mandatory constraint on ${d.hiddenBy}` : ''}`,
      })
    }
    if (w.unattributed) finishCauses.push({ kind: 'unattributed', code: w.finishCode ?? '', days: w.unattributed, detail: 'not explained along the driving path to the finish' })
    for (const h of w.hidden) finishCauses.push({ kind: 'mandatory_constraint', code: h.code, workDays: h.days, detail: h.text })
  }
  // Without the windows attribution: mandatory constraints added/changed/removed anywhere, and
  // duration and logic changes on the driving path of either update — the scheduled longest path, and
  // the logic-driven path only from the last overruled mandatory constraint on it onward (work behind
  // such a constraint does not drive the finish as scheduled).
  const drivingCodes = new Set<string>([...bPath, ...aPath])
  for (const [side, codeOf] of [[before, bCodeOf], [after, aCodeOf]] as const) {
    const codes = (side.logicLongestPath ?? []).map(id => codeOf.get(id)).filter((c): c is string => !!c)
    const fin = side.finishMilestone?.code ?? fmCode
    const cut = new Set((side.violations || []).filter(v => v.days > 0).map(v => codeOf.get(v.id)).filter(c => c && c !== fin))
    let from = 0
    codes.forEach((c, i) => { if (cut.has(c)) from = i })
    for (const c of codes.slice(from)) drivingCodes.add(c)
  }
  // With a finish milestone, only work that can drive it (its predecessors, transitively) counts, and
  // its predecessors with no more float than it has are its driving path.
  if (fmCode) {
    const feeds = new Set<string>([fmCode])
    for (const [side, codeOf, byCode] of [[before, bCodeOf, bByCode], [after, aCodeOf, aByCode]] as const) {
      const preds = new Map<string, string[]>()
      for (const r of side.relationships) {
        const p = codeOf.get(r.predecessorId), s = codeOf.get(r.successorId)
        if (p && s) { if (!preds.has(s)) preds.set(s, []); preds.get(s)!.push(p) }
      }
      const stack = [fmCode], seen = new Set([fmCode])
      while (stack.length) for (const p of preds.get(stack.pop()!) ?? []) if (!seen.has(p)) { seen.add(p); feeds.add(p); stack.push(p) }
      const fm = byCode.get(fmCode)
      if (fm) for (const c of seen) { const x = byCode.get(c); if (x && x.status !== 'complete' && !x.actualFinish && x.totalFloat <= fm.totalFloat) drivingCodes.add(c) }
    }
    for (const c of [...drivingCodes]) if (!feeds.has(c)) drivingCodes.delete(c)
  }
  for (const c of w ? [] : changes) {
    if (c.field === 'constraint' && (isMand(c.before) || isMand(c.after))) {
      const holds = (after.violations || []).some(v => aCodeOf.get(v.id) === c.code && v.days > 0)
      const what = c.before == null ? 'added' : c.after == null ? 'removed' : 'changed'
      finishCauses.push({ kind: 'mandatory_constraint', code: c.code, detail: `mandatory constraint ${what}: ${c.before ?? 'none'} → ${c.after ?? 'none'}${holds ? ' (overrules logic)' : ''}` })
    }
  }
  for (const c of w ? [] : changes) {
    if ((c.field === 'duration' || c.field === 'remaining') && drivingCodes.has(c.code)) {
      finishCauses.push({ kind: 'driving_duration', code: c.code, delta: c.delta, detail: `${c.field === 'duration' ? 'original' : 'remaining'} duration ${c.before} → ${c.after} work days on the driving path` })
    }
  }
  const touches = (l: { pred: string; succ: string }) => !w && (drivingCodes.has(l.pred) || drivingCodes.has(l.succ))
  for (const l of logicAdded.filter(touches)) finishCauses.push({ kind: 'driving_logic', code: l.succ, detail: `relationship added ${l.pred} → ${l.succ} ${l.type}${l.lag ? ` lag ${num2(l.lag)}${l.elapsed ? 'ed' : ''}` : ''}` })
  for (const l of logicDeleted.filter(touches)) finishCauses.push({ kind: 'driving_logic', code: l.succ, detail: `relationship deleted ${l.pred} → ${l.succ} ${l.type}${l.lag ? ` lag ${num2(l.lag)}${l.elapsed ? 'ed' : ''}` : ''}` })
  for (const l of lagChanged.filter(touches)) finishCauses.push({ kind: 'driving_logic', code: l.succ, detail: `lag ${l.pred} → ${l.succ} ${l.type} ${num2(l.before)}${l.beforeElapsed ? 'ed' : ''} → ${num2(l.after)}${l.elapsed ? 'ed' : ''}` })

  // Is this a sensible pair?
  const warnings: string[] = []
  const bk = before.schedule.projectKey?.trim().toLowerCase(), ak = after.schedule.projectKey?.trim().toLowerCase()
  if (bk && ak && bk !== ak) warnings.push(`These look like different projects ("${before.schedule.projectKey}" and "${after.schedule.projectKey}"); the comparison may not be meaningful.`)
  else if (bActs.length && aActs.length && matched === 0) warnings.push('The two schedules have no activity IDs in common, so they look like different projects; nothing could be matched.')
  if (before.schedule.dataDate && after.schedule.dataDate) {
    if (before.schedule.dataDate > after.schedule.dataDate) warnings.push(`The comparison is reversed: the base ${before.schedule.version} has a later data date (${fmtDate(before.schedule.dataDate)}) than ${after.schedule.version} (${fmtDate(after.schedule.dataDate)}). Swap them to read changes forward in time.`)
    else if (before.schedule.dataDate === after.schedule.dataDate) warnings.push(`Both updates have the same data date (${fmtDate(after.schedule.dataDate)}); this compares two versions of the same update, not two periods.`)
  }

  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`
  const days = (d: number) => `${Math.abs(d)} calendar ${Math.abs(d) === 1 ? 'day' : 'days'} ${d > 0 ? 'later' : 'earlier'}`
  const summary: string[] = [...warnings]
  if (finishChanged) summary.push(`The finish activity changed from ${before.finishMilestone!.code} to ${after.finishMilestone!.code}; finish movement is measured on ${finishActivity ?? 'the project forecast finish'}.`)
  if (finishMovement != null) {
    const what = finishActivity ? `The forecast finish (${finishActivity})` : 'The forecast finish'
    const bd = finishActivity ? milestoneMovement!.before : before.schedule.forecastFinish
    const ad = finishActivity ? milestoneMovement!.after : after.schedule.forecastFinish
    summary.push(finishMovement === 0 ? `${what} did not move.` : `${what} moved ${days(finishMovement)} (${fmtDate(bd)} → ${fmtDate(ad)}).`)
  }
  if (finishActivity && projectFinishMovement != null && latestFinish.before && latestFinish.after
    && (projectFinishMovement !== finishMovement || latestFinish.after.code !== finishActivity)) {
    const who = latestFinish.before.code === latestFinish.after.code ? latestFinish.after.code : `${latestFinish.before.code} → ${latestFinish.after.code}`
    summary.push(`The latest-finishing activity (${who}) moved ${projectFinishMovement === 0 ? '0 days' : days(projectFinishMovement)} (${fmtDate(latestFinish.before.date)} → ${fmtDate(latestFinish.after.date)}, RunF9's recalculated activity dates).`)
  }
  if (finishHeldBy) summary.push(`The finish ${finishMovement === 0 ? 'did not move' : 'moved earlier'} only because a Mandatory Finish constraint on ${finishHeldBy.code} holds it at ${fmtDate(finishHeldBy.constraintDate)}; logic alone would finish it ${fmtDate(finishHeldBy.logicDate)}, ${n(finishHeldBy.days, 'work day')} later.`)
  if (finishBasis.after && !finishHeldBy) summary.push(`${finishBasis.after.code} is held by a ${finishBasis.after.type === 'MFO' ? 'Mandatory Finish' : 'Mandatory Start'} at ${fmtDate(finishBasis.after.constrainedFinish)}; the logic-driven finish is ${fmtDate(finishBasis.after.logicFinish)} (${n(finishBasis.after.days, 'work day')} later).`)
  if (w?.precisionNote) summary.push(`Windows attribution for this pair: ${w.precisionNote}`)
  if (w && w.movement != null) {
    const sgn = (x: number) => (x > 0 ? `+${x}` : String(x))
    const items = finishCauses.filter(c => c.days != null && c.days !== 0)
    const shown = items.slice(0, 6).map(c => (c.kind === 'unattributed' ? `not explained along the driving path ${sgn(c.days!)}` : `${c.code} ${sgn(c.days!)} (${c.detail})`))
    const what = `${w.finishCode ?? 'the project finish'} logic-driven finish`
    if (w.movement === 0 && !items.length) summary.push(`Windows attribution for this pair: the ${what} did not move.`)
    else summary.push(`Windows attribution for this pair (calendar days; they add up to the ${sgn(w.movement)} movement of the ${what}): ${shown.join('; ')}${items.length > 6 ? `; and ${items.length - 6} more` : ''}.`)
    if (w.asScheduled.movement != null && w.asScheduled.movement !== w.movement) summary.push(`As scheduled (mandatory constraints honored) the finish moved ${sgn(w.asScheduled.movement)} calendar days${w.hidden.length ? `; ${w.hidden.map(h => h.text).join('; ')}` : ''}.`)
    else if (w.hidden.length) summary.push(`Delay hidden by mandatory constraints: ${w.hidden.map(h => h.text).join('; ')}.`)
  } else if (finishMovement && finishCauses.length) {
    const k = (kind: FinishCause['kind']) => finishCauses.filter(c => c.kind === kind)
    const list = (xs: FinishCause[]) => `${xs.slice(0, 4).map(x => x.code).join(', ')}${xs.length > 4 ? ` and ${xs.length - 4} more` : ''}`
    const parts: string[] = []
    const m = k('mandatory_constraint'), du = k('driving_duration'), lg = k('driving_logic')
    if (m.length) parts.push(`${n(m.length, 'mandatory constraint change')} (${list(m)})`)
    if (du.length) {
      const sum = du.reduce((t, x) => t + (x.delta ?? 0), 0)
      parts.push(`${n(du.length, 'duration change')} on the driving path (${sum > 0 ? '+' : ''}${sum} work days: ${list(du)})`)
    }
    if (lg.length) parts.push(`${n(lg.length, 'logic change')} touching the driving path (${list(lg)})`)
    summary.push(`Likely causes of the finish movement: ${parts.join('; ')}. See the windows analysis for the effect of each in days.`)
  }
  summary.push(`${n(started.length, 'activity', 'activities')} started and ${finished.length} finished this period.`)
  if (added.length || deleted.length) summary.push(`${n(added.length, 'activity', 'activities')} added, ${deleted.length} deleted.`)
  if (logicAdded.length || logicDeleted.length || lagChanged.length) summary.push(`Logic: ${n(logicAdded.length, 'relationship')} added, ${logicDeleted.length} deleted, ${lagChanged.length} lag ${lagChanged.length === 1 ? 'change' : 'changes'}.`)
  const durCh = changes.filter(c => c.field === 'duration')
  if (durCh.length) summary.push(`${n(durCh.length, 'original duration')} changed.`)
  const startCh = changes.filter(c => c.field === 'start' && c.delta)
  if (startCh.length) {
    const later = startCh.filter(c => c.delta! > 0).length
    const big = [...startCh].sort((x, y) => Math.abs(y.delta!) - Math.abs(x.delta!))[0]
    summary.push(`${n(startCh.length, 'start date')} moved (${later} later, ${startCh.length - later} earlier); the largest is ${big.code}, ${days(big.delta!)}.`)
  }
  const cstrCh = changes.filter(c => c.field === 'constraint')
  if (cstrCh.length) summary.push(`${n(cstrCh.length, 'constraint')} added, removed or changed.`)
  const calCh = changes.filter(c => c.field === 'calendar')
  if (calCh.length) summary.push(`${n(calCh.length, 'activity', 'activities')} moved to a different calendar (e.g. ${calCh[0].code}: "${calCh[0].before}" → "${calCh[0].after}").`)
  if (calendarChanges.length) summary.push(`Calendar changes: ${calendarChanges.slice(0, 5).map(describeCalendarChange).join('; ')}${calendarChanges.length > 5 ? `; and ${calendarChanges.length - 5} more` : ''}.`)
  if (actualsRewritten.length) summary.push(`${n(actualsRewritten.length, 'previously reported actual date')} changed; actuals should not be rewritten in a later update.`)
  if (floatErosion.length) {
    const biggest = floatErosion.reduce((m, f) => (f.delta < m.delta ? f : m))
    summary.push(`Float dropped on ${n(floatErosion.length, 'open activity', 'open activities')}; the largest drop is ${biggest.code} (${biggest.before} → ${biggest.after} work days).`)
  }
  if (entered.length || left.length) summary.push(`Driving path: ${entered.length} joined, ${left.length} left${leftDeleted.length ? ` (${leftDeleted.join(', ')} deleted)` : ''}.`)

  return {
    before: { id: before.schedule.id, name: before.schedule.name, version: before.schedule.version, dataDate: before.schedule.dataDate, forecastFinish: before.schedule.forecastFinish, finishes: finishesOf(before) },
    after: { id: after.schedule.id, name: after.schedule.name, version: after.schedule.version, dataDate: after.schedule.dataDate, forecastFinish: after.schedule.forecastFinish, finishes: finishesOf(after) },
    finishMovement, projectFinishMovement, latestFinish, windowAttribution, finishActivity, milestoneMovement, finishHeldBy, finishCauses, finishBasis, matched, added, deleted, logicAdded, logicDeleted, lagChanged, changes, calendarChanges, actualsRewritten,
    floatErosion, criticalPath: { entered, left, leftDeleted }, progress: { started, finished }, warnings, summary,
  }
}

/**
 * The default base for comparing `after`: the latest upload in its series with an EARLIER data date
 * (series ordered by data date, then upload time). A re-upload with the same data date is never the
 * default. Without data dates, the latest earlier upload is used.
 */
export function pickDefaultBase<T extends { id: string; dataDate: string | null; uploadedAt: string }>(series: T[], after: T): T | undefined {
  const others = series.filter(s => s.id !== after.id)
  // uploadedAt may arrive as a Date from the driver; compare as instants.
  const t = (s: T) => new Date(s.uploadedAt).getTime()
  if (after.dataDate) {
    const earlier = orderSeries(others.filter(s => s.dataDate && s.dataDate < after.dataDate!))
    return earlier[earlier.length - 1]
  }
  const earlier = others.filter(s => t(s) < t(after)).sort((x, y) => t(x) - t(y))
  return earlier[earlier.length - 1]
}

/** Order an update series by data date (no data date first), then upload time. */
export function orderSeries<T extends { dataDate: string | null; uploadedAt: string }>(series: T[]): T[] {
  return [...series].sort((x, y) => (x.dataDate === null ? (y.dataDate === null ? 0 : -1) : y.dataDate === null ? 1 : x.dataDate.localeCompare(y.dataDate)) || new Date(x.uploadedAt).getTime() - new Date(y.uploadedAt).getTime())
}
