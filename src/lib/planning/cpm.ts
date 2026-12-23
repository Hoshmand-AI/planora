// Critical Path Method engine (multi-calendar, FS/SS/FF/SF with lags, progress, constraints).
//
// Time model
// ----------
// Internally every schedule event is an *instant* on a day boundary, as a UTC day number t:
// instant t = the start of day t = the end of day t-1. A task starting on day s and finishing on
// day f (inclusive, see calendar.ts) occupies the half-open interval [s, f+1). A milestone is a
// single instant. This makes every relationship a simple chronological comparison:
//   FS: succ.start >= shift(pred.finish, lag)     SS: succ.start  >= shift(pred.start, lag)
//   FF: succ.finish >= shift(pred.finish, lag)    SF: succ.finish >= shift(pred.start, lag)
// where shift() moves the instant by `lag` work days on the PREDECESSOR's calendar (P6's default
// scheduling option "Calendar for scheduling relationship lag = Predecessor activity calendar").
// With lag 0 an FS successor starts on the next work day after the predecessor's finish day.
//
// Milestones (P6 TT_Mile / TT_FinMile): activity.milestoneKind says which one it is. A start
// milestone occurs at the START of its day (the start of the next work day after its drivers), so
// an FS successor starts the same day. A finish milestone occurs at the END of its day (a finish
// milestone after a task finishing Friday shows Friday, and an FS successor of it starts Monday).
// Without milestoneKind, a milestone with no (valid) predecessors is a start milestone and any
// other milestone a finish milestone.
//
// Minute mode (input.timeUnit 'minute')
// -------------------------------------
// The same algorithm with a finer unit: one instant is one minute, and each calendar works its own
// periods (minute-calendar.ts). Durations, remaining and lags are working minutes; actual dates,
// constraints and the data date may carry a time (a date alone = start of the day for starts and the data
// date, end of the day's work for finishes). A finish that something else holds past the last working
// minute (an FF predecessor on a 7-day calendar finishing on Sunday) sits at the start of the next working
// time with no work done in it, as in P6. Results keep ISO days for display and add the exact times.
// Dates shown: a start is the day of its instant, a finish the day its last working minute ended.
//
// Lag calendar: `bound` moves a predecessor's date by the lag on the calendar input.lagCalendar chooses
// (predecessor by default, successor, project default or 24-hour); `latest` is its exact inverse. Every
// pass, free float, relationship float and driving test uses those two, so they cannot disagree.
//
// Float convention
// ----------------
// totalFloat = min(start float, finish float), each measured in work days on the activity's own
// calendar (P6 "most critical"). In-progress activities use finish float only (their start is
// fixed). Completed activities get float 0 and are never critical. freeFloat = the minimum, over
// relationships to incomplete successors, of the work days (on the predecessor's calendar) the
// predecessor can slip before delaying the successor's early date; for activities without such
// successors it is measured to the project finish. Free float is clamped at >= 0.
//
// Backward pass anchor: mustFinishBy (if given; float may then be negative) else the project
// finish (latest early finish). It caps EVERY open activity's late finish, not only those without open
// successors: an activity with just an SS or SF successor has a dangling finish that still has to meet the
// project finish. (So when a required finish is earlier than a later mandatory date, the predecessors of
// the pinned activity are measured to the required finish.) SS and SF relationships out of an in-progress
// predecessor are ignored: its start has already happened and nothing it does now can move it.
// Relationships from a completed successor are ignored in the backward pass, as are FS/SS
// relationships into an in-progress successor (its start has already happened).
//
// Progress: actualFinish => complete (times = actuals). actualStart without actualFinish => in
// progress: ES = actualStart. Out-of-sequence work follows input.progressMode:
//   'retained' (default, as P6): the remaining work cannot resume until its FS/SS predecessors
//     allow it, so remaining = scheduled from max(dataDate, actualStart, logic).
//   'override': the remaining work continues from max(dataDate, actualStart), ignoring FS/SS logic.
// FF/SF predecessors can push the finish in both modes. A milestone with only actualStart is
// treated as complete on that date.
//
// Constraints: start constraints (SNET/SNLT/SO/MSO) are ignored once an activity has an actual start
// (as P6). SNET/FNET push early dates; SNLT/FNLT cap late dates; SO/FO (P6 Start On / Finish On)
// do both, so logic still drives the early date and a late predecessor shows negative float.
// MSO/MFO are mandatory (as P6): they fix the early dates (never earlier than the data date) and the
// late dates (on the constraint date, even one before the data date) against logic. The
// constrained activity's float comes from its own pinned dates (0 unless the date is in the past);
// the overrun shows as negative float on its predecessors, and each overruled constraint is
// reported in `violations`.
//
// Longest path: from the activity with the latest early finish, walk back through driving
// relationships regardless of float (P6 "longest path"). The walk stops at an activity whose date
// is set by a mandatory constraint rather than by logic (reported as longestPathConstraint);
// logicLongestPath / logicFinish give the path and finish logic alone would produce. longestPath is one
// chain, for the narrative; longestPathSet is every activity on any driving chain (tied branches), which is
// what P6 flags. The critical path is the TF <= 0 chain (or what input.criticalRule says) and can be empty
// when a required finish leaves positive float everywhere.
//
// Also applied: a secondary constraint (constraint2, never mandatory), a resume date on in-progress work,
// and dates driven by other projects (externalEarlyStart like a predecessor, externalLateFinish like a successor).

import type { ConstraintType, CpmActivity, CpmConstraint, CpmInput, CpmLink, CpmLinkFloat, CpmResult, CpmTimes, WorkCalendar } from '@/lib/planning/types'
import { compileCalendar, defaultCalendar, fromDayNumber, toDayNumber, type CompiledCalendar } from '@/lib/planning/calendar'
import { CALENDAR_24H, compileMinuteCalendar, dayEdge, instantText, MINUTES_PER_DAY, timedInstant, type MinuteCalendar } from '@/lib/planning/minute-calendar'

/** A constraint with a usable date: the instants it means for a start and for a finish. */
interface Held { type: ConstraintType; s: number; e: number; k: CpmConstraint }

interface Node {
  a: CpmActivity
  c: CompiledCalendar
  isMs: boolean
  startLike: boolean
  /** Durations are in instants: work days, or working minutes in minute mode */
  dur: number
  rem: number
  /** The primary constraint, then the secondary one (none beside a mandatory primary) */
  ks: Held[]
  state: 'complete' | 'progress' | 'open'
  es: number
  ef: number
  ls: number
  lf: number
  /** The latest instants a relationship may hold this activity's (remaining) start / finish to: what its predecessors must meet */
  lateIn: number
  lateOut: number
  /** display-as-start for finish milestones pinned at the data date */
  pinnedLow: boolean
  /** A finish milestone held at the START of a day by what drives it (a start milestone, or an SS/SF link, with no lag): it shows that day, not the work day before */
  startDriven: boolean
  /** early start/finish instants logic alone would give, mandatory constraints ignored network-wide (differs only under MSO/MFO) */
  logicEs: number
  logicEf: number
  /** in-progress work: the instant the remaining duration resumes (scheduled / logic-only) */
  resume: number
  logicResume: number
  /** mandatory activity: early dates its (scheduled) predecessors would give it without the constraint */
  drvEs: number
  drvEf: number
  /** open activity with a valid MSO/MFO constraint */
  mand: boolean
  /** mandatory constraint: pinned early start/finish instants before data-date clamping (= late dates) */
  pinEs: number
  pinEf: number
  /**
   * mandatory activity: early dates its predecessors alone would give it (no data-date floor, no
   * constraint); NaN when it has no predecessors (nothing but the constraint and the data date drives it)
   */
  predEs: number
  predEf: number
  tf: number
  ff: number
}

interface Edge {
  from: number
  to: number
  type: CpmLink['type']
  /** in instants of the lag calendar */
  lag: number
  /** the lag as given, in days */
  days: number
  /** the calendar the lag is counted on */
  c: CompiledCalendar
}

const INF = Number.POSITIVE_INFINITY
/** Constraints on an activity's start: P6 ignores them once the activity has an actual start. */
const START_CONSTRAINTS = new Set<string>(['SNET', 'SNLT', 'SO', 'MSO'])
/** Constraints that hold an early date (no earlier than), and those that cap a late one. */
const EARLY_CONSTRAINTS = new Set<string>(['SNET', 'SO', 'FNET', 'FO'])
const LATE_CONSTRAINTS = new Set<string>(['SNLT', 'SO', 'FNLT', 'FO'])

/** Move an instant by `lag` work days on calendar c (see header). */
function shift(t: number, lag: number, c: CompiledCalendar): number {
  if (lag === 0) return t
  if (lag > 0) return c.add(c.next(t), lag - 1) + 1
  return c.add(c.prev(t - 1), lag + 1)
}

/** The end of the work before instant t: t itself when work ends there, else the end of the last work before it. */
const endOfWork = (t: number, c: CompiledCalendar) => (c.isWork(t - 1) ? t : c.prev(t - 1) + 1)

/**
 * The instant a relationship holds its successor to: the start for FS / SS, the finish for FF / SF. A
 * lead, and any SF, lands on the start of a work period; for a finish that is the same moment as the end of
 * the work before it (the Friday, not the Monday), or a lead across a weekend would be lost.
 */
function bound(ed: Edge, start: number, finish: number, succ: CompiledCalendar): number {
  const b = shift(ed.type === 'FS' || ed.type === 'FF' ? finish : start, ed.lag, ed.c)
  if (ed.type === 'SF') return endOfWork(b, succ)
  return ed.type === 'FF' && ed.lag < 0 ? endOfWork(b, ed.c) : b
}

/** The exact inverse of `bound`: the latest predecessor date (finish for FS / FF, start for SS / SF) that holds the successor no later than `to`. */
function latest(ed: Edge, to: number, succ: CompiledCalendar): number {
  const t = ed.type === 'SF' ? succ.next(to) : to
  if (ed.lag >= 0) return shift(t, -ed.lag, ed.c)
  return ed.c.next(shift(ed.type === 'FF' ? t : ed.c.prev(t), -ed.lag, ed.c))
}

/** Signed work days between two instants on c: work days in [a, b) (negated if b < a). */
function wdInstants(a: number, b: number, c: CompiledCalendar): number {
  if (b >= a) return c.countInclusive(a, b - 1)
  return 0 - c.countInclusive(b, a - 1)
}

function dateNum(d: string | null | undefined): number {
  if (!d) return NaN
  return toDayNumber(d)
}

export function runCpm(input: CpmInput): CpmResult {
  const warnings: string[] = []
  const cycles: string[][] = []

  /* ── time unit ── */
  const minute = input.timeUnit === 'minute'
  const size = minute ? MINUTES_PER_DAY : 1
  const compile = (cal: WorkCalendar): CompiledCalendar => (minute ? compileMinuteCalendar(cal) : compileCalendar(cal))
  const exactOf = (date: string, at?: string | null) => (minute ? timedInstant(at && at.slice(0, 10) === date.slice(0, 10) ? at : date) : null)
  /** A date as the instant something starts (NaN when it cannot be read). */
  const startOf = (date: string, at?: string | null, c?: CompiledCalendar): number => {
    const n = dateNum(date)
    if (!minute || Number.isNaN(n)) return n
    const t = exactOf(date, at)
    if (t !== null) return t
    // No time given: the start of that day's work, or of the day itself when nothing is worked.
    return c ? dayEdge(n, c, 'start') : n * size
  }
  /** A date as the instant something finishes. */
  const endOf = (date: string, at?: string | null, c?: CompiledCalendar): number => {
    const n = dateNum(date)
    if (!minute || Number.isNaN(n)) return n + 1
    const t = exactOf(date, at)
    if (t !== null) return t
    return c ? dayEdge(n, c, 'finish') : (n + 1) * size
  }
  /** The ISO day an instant's unit falls on. */
  const iso = (t: number) => fromDayNumber(Math.floor(t / size))
  const perDay = (c: CompiledCalendar) => (minute ? (c as MinuteCalendar).perShownDay : 1)
  /** Instants as days on a calendar, to 2 decimals; an amount that is not zero never reads as zero. */
  const inDays = (x: number, c: CompiledCalendar) => {
    if (!minute || !x) return x
    const d = Math.round((x / perDay(c)) * 100) / 100
    return d || Math.sign(x) * 0.01
  }

  /* ── calendars ── */
  const calById = new Map<string, WorkCalendar>()
  for (const cal of input.calendars ?? []) if (cal && !calById.has(cal.id)) calById.set(cal.id, cal)
  const fallbackCal: WorkCalendar =
    (input.defaultCalendarId && calById.get(input.defaultCalendarId)) || defaultCalendar()
  if (input.defaultCalendarId && !calById.has(input.defaultCalendarId)) {
    warnings.push(`Default calendar '${input.defaultCalendarId}' not found; using the standard 5-day calendar.`)
  }
  const warnedCal = new Set<string>()
  const calFor = (id: string | undefined): CompiledCalendar => {
    let cal = fallbackCal
    if (id) {
      const found = calById.get(id)
      if (found) cal = found
      else if (!warnedCal.has('missing:' + id)) {
        warnedCal.add('missing:' + id)
        warnings.push(`Calendar '${id}' not found; activities using it fall back to '${fallbackCal.name || fallbackCal.id}'.`)
      }
    }
    const c = compile(cal)
    if (c.warnings.length && !warnedCal.has('w:' + cal.id)) {
      warnedCal.add('w:' + cal.id)
      warnings.push(...c.warnings)
    }
    return c
  }

  /* ── dates ── */
  const projectStartDay = dateNum(input.projectStart)
  if (Number.isNaN(projectStartDay)) throw new Error(`runCpm: invalid projectStart '${input.projectStart}'`)
  const projectStartAt = startOf(input.projectStart)
  let dataDay = input.dataDate ? startOf(input.dataDate) : projectStartAt
  if (Number.isNaN(dataDay)) {
    warnings.push(`Invalid data date '${input.dataDate}'; using project start.`)
    dataDay = projectStartAt
  }
  const lower = Math.max(projectStartAt, dataDay)
  const retained = input.progressMode !== 'override'

  /* ── activities ── */
  const idx = new Map<string, number>()
  const nodes: Node[] = []
  for (const a of input.activities ?? []) {
    if (idx.has(a.id)) {
      warnings.push(`Duplicate activity id '${a.id}' ignored.`)
      continue
    }
    idx.set(a.id, nodes.length)
    const c = calFor(a.calendarId)
    const units = (minutes: number | null | undefined, days: number | undefined) =>
      (minute ? Math.round(minutes ?? (Number(days) || 0) * perDay(c)) : Number(days))
    const given = units(a.durationMinutes, a.duration)
    const rem0 = units(a.remainingMinutes, a.remaining)
    const hasRem = a.remaining != null || (minute && a.remainingMinutes != null)
    // A task with no duration, no remaining and no progress occupies no time, like a milestone (P6 schedules it so):
    // counted as a one-day task it pushed its successors, and the finish, a day late.
    const isMs = a.type === 'milestone' || (!(given > 0) && !(rem0 > 0) && !a.actualStart && !a.actualFinish)
    const af = dateNum(a.actualFinish), as = dateNum(a.actualStart)
    if (a.actualFinish && Number.isNaN(af)) warnings.push(`Activity ${a.code}: invalid actual finish '${a.actualFinish}' ignored.`)
    if (a.actualStart && Number.isNaN(as)) warnings.push(`Activity ${a.code}: invalid actual start '${a.actualStart}' ignored.`)
    const state: Node['state'] = !Number.isNaN(af) || (isMs && !Number.isNaN(as)) ? 'complete' : !Number.isNaN(as) ? 'progress' : 'open'
    // A not-started activity is scheduled on its remaining duration when one is given (P6 schedules
    // remaining, which can differ from the original before work starts); 0 / absent = original.
    const openRem = state === 'open' && hasRem && Number.isFinite(rem0) && rem0 > 0
    const dur = isMs ? 0 : Math.max(0, Math.ceil(openRem ? rem0 : given || 0))
    const rem = hasRem && !Number.isNaN(rem0) ? Math.max(0, Math.ceil(rem0)) : dur
    nodes.push({ a, c, isMs, startLike: true, dur, rem, ks: [], state, es: 0, ef: 0, ls: 0, lf: 0, lateIn: 0, lateOut: 0, pinnedLow: false, startDriven: false, logicEs: 0, logicEf: 0, resume: 0, logicResume: 0, drvEs: 0, drvEf: 0, mand: false, pinEs: 0, pinEf: 0, predEs: NaN, predEf: NaN, tf: 0, ff: 0 })
  }
  const n = nodes.length

  /* ── links (pre-indexed) ── */
  const edges: Edge[] = []
  let unknown = 0
  const unknownSamples: string[] = []
  const lagCalendarOf = (l: CpmLink, f: number, t: number): CompiledCalendar => {
    switch (l.lagCalendar ?? input.lagCalendar) {
      case 'successor': return nodes[t].c
      case 'project': return compile(fallbackCal)
      case '24h': return compile(CALENDAR_24H)
      default: return nodes[f].c
    }
  }
  for (const l of input.links ?? []) {
    const f = idx.get(l.from), t = idx.get(l.to)
    if (f === undefined || t === undefined) {
      unknown++
      if (unknownSamples.length < 5) unknownSamples.push(`${l.from}->${l.to}`)
      continue
    }
    const type = l.type === 'SS' || l.type === 'FF' || l.type === 'SF' ? l.type : 'FS'
    const c = lagCalendarOf(l, f, t)
    const days = Number(l.lag) || 0
    const lag = Math.round(minute ? l.lagMinutes ?? days * perDay(c) : days)
    edges.push({ from: f, to: t, type, lag, days: minute ? days : lag, c })
  }
  if (unknown) warnings.push(`${unknown} link(s) reference unknown activities and were ignored (e.g. ${unknownSamples.join(', ')}).`)

  const outAll: number[][] = Array.from({ length: n }, () => [])
  for (let e = 0; e < edges.length; e++) outAll[edges[e].from].push(e)

  /* ── cycle detection: Tarjan SCC (report) + DFS back-edge removal (break) ── */
  findCycles(n, edges, outAll, (scc) => cycles.push(scc.map((i) => nodes[i].a.id)))
  const removed = new Uint8Array(edges.length)
  if (cycles.length) {
    const broken = breakBackEdges(n, edges, outAll, removed)
    warnings.push(`Found ${cycles.length} logic loop(s); ${broken} link(s) were ignored to compute best-effort dates.`)
  }

  const outs: number[][] = Array.from({ length: n }, () => [])
  const ins: number[][] = Array.from({ length: n }, () => [])
  for (let e = 0; e < edges.length; e++) {
    if (removed[e]) continue
    outs[edges[e].from].push(e)
    ins[edges[e].to].push(e)
  }
  for (let i = 0; i < n; i++) {
    const kind = nodes[i].a.milestoneKind
    nodes[i].startLike = kind === 'start' || kind === 'finish' ? kind === 'start' : ins[i].length === 0
  }

  /* ── topological order (Kahn) ── */
  const indeg = new Int32Array(n)
  for (let i = 0; i < n; i++) indeg[i] = ins[i].length
  const order: number[] = []
  for (let i = 0; i < n; i++) if (indeg[i] === 0) order.push(i)
  for (let h = 0; h < order.length; h++) {
    for (const e of outs[order[h]]) if (--indeg[edges[e].to] === 0) order.push(edges[e].to)
  }
  if (order.length < n) {
    // Should not happen after breaking back edges; keep going defensively.
    const seen = new Uint8Array(n)
    for (const i of order) seen[i] = 1
    for (let i = 0; i < n; i++) if (!seen[i]) order.push(i)
  }

  /* ── helpers ── */
  const msSnapFwd = (t: number, c: CompiledCalendar) => (c.isWork(t) || c.isWork(t - 1) ? t : c.next(t))
  const msSnapBack = (t: number, c: CompiledCalendar) => (c.isWork(t) || c.isWork(t - 1) ? t : c.prev(t - 1) + 1)
  const taskFinish = (s: number, d: number, c: CompiledCalendar) => (d > 0 ? c.add(s, d - 1) : s)
  const taskStart = (f: number, d: number, c: CompiledCalendar) => (d > 0 ? c.add(f, -(d - 1)) : f)
  const msInstant = (node: Node, k: { s: number; e: number }) => (node.startLike ? k.s : k.e)
  /** Finish of a task that starts at s and is held to finish no earlier than fLB. */
  const finishFrom = (node: Node, s: number, fLB: number) => {
    const f = taskFinish(s, node.dur, node.c) + 1
    return minute && fLB > f ? node.c.next(fLB) : f
  }
  /** The last unit of work of a task held to finish at or after fLB. */
  const lastUnit = (fLB: number, c: CompiledCalendar) => (minute ? c.prev(fLB - 1) : c.next(fLB - 1))
  /** The finish a bound gives work whose end it alone holds. */
  const heldFinish = (fLB: number, c: CompiledCalendar) => (minute ? (c.isWork(fLB - 1) ? fLB : c.next(fLB)) : c.next(fLB - 1) + 1)
  // A start milestone sits at the start of a work day; a finish milestone on a work-day boundary.
  const msSnap = (node: Node, t: number) => (node.startLike ? node.c.next(t) : msSnapFwd(t, node.c))
  // A finish milestone's late date sits at the END of its last work day (not the start of the next
  // one across a weekend), so LF - EF shown on screen equals its total float.
  // One that sits at the start of a day (driven there by a start-to-start link or the data date, or by work that finishes on
  // a day this calendar does not work) stays on that side of the night when the end of the day would put it before its early
  // instant. Negative float alone is no reason: its late date is still an end of day.
  const msSnapLate = (node: Node, t: number) => {
    // A start milestone's late date is the last start of a work day that still meets t. Where t is already
    // before its early date, the overrun is counted in work days (a Friday finish and a Monday start are the same moment).
    if (node.startLike) {
      // Whole days: a successor that starts where this calendar's work day ended (on the Friday of a Monday to Thursday week)
      // leaves that whole day as float, as the minute calculation finds; the late date is shown on that day.
      if (!minute && t > node.es && t < anchor && node.c.isWork(t - 1) && !node.c.isWork(t)) return t
      return t >= node.es ? node.c.prev(t) : node.c.next(t)
    }
    const end = node.c.prev(t - 1) + 1
    return end >= node.ef || end >= t || !(node.startDriven || node.pinnedLow || t >= node.ef) ? end : msSnapBack(t, node.c)
  }
  const msDisplay = (node: Node, t: number, early = false): number => {
    // The late date follows the early one when there is no float between them, so the two never show a day apart.
    const preferStart = node.startLike || node.pinnedLow || (node.startDriven && (early || t <= node.es))
    if (preferStart) return node.c.isWork(t) || !node.c.isWork(t - 1) ? t : t - 1
    return node.c.isWork(t - 1) || !node.c.isWork(t) ? t - 1 : t
  }
  const isMandatory = (t: string) => t === 'MSO' || t === 'MFO'
  /** The constraints of an activity as instants: the primary, and the secondary beside a primary that is not mandatory. */
  const constraintsOf = (node: Node): Held[] => {
    const out: Held[] = []
    const add = (k: CpmConstraint | undefined, secondary: boolean) => {
      if (!k || !k.date) return
      if (secondary && (isMandatory(k.type) || (out[0] && isMandatory(out[0].type)))) return
      const s = startOf(k.date, k.at, node.c)
      if (Number.isNaN(s)) { warnings.push(`Activity ${node.a.code}: invalid constraint date '${k.date}' ignored.`); return }
      out.push({ type: k.type, s, e: endOf(k.date, k.at, node.c), k })
    }
    add(node.a.constraint, false)
    add(node.a.constraint2, true)
    return out
  }

  /* ── forward pass ── */
  // Two sets of early dates are carried: the scheduled ones (es/ef, mandatory constraints applied)
  // and the ones logic alone gives (logicEs/logicEf: mandatory constraints ignored all the way
  // down the network), for the logic-driven finish and longest path.
  for (const i of order) {
    const node = nodes[i]
    const c = node.c
    const a = node.a
    if (node.state === 'complete') {
      const done = (a.actualFinish ?? a.actualStart)!, doneAt = a.actualFinish ? a.actualFinishAt : a.actualStartAt
      if (node.isMs) {
        node.es = node.ef = node.startLike ? startOf(done, doneAt, c) : endOf(done, doneAt, c)
      } else {
        node.ef = endOf(done, doneAt, c)
        const as = a.actualStart ? startOf(a.actualStart, a.actualStartAt, c) : NaN
        node.es = Number.isNaN(as) ? taskStart(c.prev(node.ef - 1), node.dur, c) : as
      }
      node.logicEs = node.es
      node.logicEf = node.ef
      node.logicResume = node.resume
      continue
    }
    let startLB = lower, finishLB = -INF
    let startLBL = lower, finishLBL = -INF
    // What the (scheduled) predecessors alone require, without the data-date floor: a mandatory
    // constraint's logic date and overrun are measured from this, never from the data date.
    let startP = -INF, finishP = -INF
    // The latest bound that sits at the start of a day (P6 08:00): a start milestone before it, or an SS/SF link, with no lag.
    let startTyped = -INF
    for (const e of ins[i]) {
      const ed = edges[e]
      const p = nodes[ed.from]
      if (ed.lag === 0 && (p.isMs ? p.startLike || p.pinnedLow || p.startDriven : ed.type === 'SS' || ed.type === 'SF')) startTyped = Math.max(startTyped, ed.type === 'SS' || ed.type === 'SF' ? p.es : p.ef)
      const b = bound(ed, p.es, p.ef, c), bL = bound(ed, p.logicEs, p.logicEf, c)
      if (ed.type === 'FS' || ed.type === 'SS') {
        startP = Math.max(startP, b)
        startLBL = Math.max(startLBL, bL)
      } else {
        finishP = Math.max(finishP, b)
        finishLBL = Math.max(finishLBL, bL)
      }
    }
    // Work in another project that drives this activity counts as one more predecessor.
    const ext = a.externalEarlyStart ? startOf(a.externalEarlyStart, null, c) : NaN
    if (!Number.isNaN(ext)) { startP = Math.max(startP, ext); startLBL = Math.max(startLBL, ext) }
    startLB = Math.max(startLB, startP)
    finishLB = finishP
    const hasPredBound = startP > -INF || finishP > -INF
    const ks = node.ks = constraintsOf(node)
    node.mand = node.state === 'open' && ks.length > 0 && isMandatory(ks[0].type)
    if (node.state === 'progress') for (const k of ks) if (START_CONSTRAINTS.has(k.type)) {
      warnings.push(`Activity ${a.code}: ${k.type} start constraint ignored because the activity has an actual start (as P6).`)
    }

    if (node.state === 'progress') {
      const as = startOf(a.actualStart!, a.actualStartAt, c)
      const rem = node.rem
      // Suspended work: the remaining duration waits for the resume date.
      const resumeOn = a.resumeDate ? startOf(a.resumeDate, null, c) : NaN
      const from = Math.max(dataDay, Number.isNaN(resumeOn) ? -INF : resumeOn)
      const place = (sLB: number, fLB: number) => {
        // Retained logic: the remaining work waits for FS/SS predecessors (sLB already holds them).
        const resume = Math.max(from, as, retained ? sLB : -INF)
        let ef: number
        if (rem > 0) ef = c.add(c.next(resume), rem - 1) + 1
        // No work left: it finishes when its retained-logic predecessors allow, not before them (the backward pass holds it there too).
        else ef = Math.max(minute ? as : as + 1, endOfWork(retained ? Math.max(from, sLB) : from, c))
        for (const k of ks) if (k.type === 'FNET' || k.type === 'FO') fLB = Math.max(fLB, k.e)
        if (fLB > ef) ef = heldFinish(fLB, c)
        // In minute mode the remaining work runs without a gap up to a finish that something else holds (as P6).
        return { ef, resume: rem <= 0 ? as : minute ? c.add(c.prev(ef - 1), 1 - rem) : c.next(resume) }
      }
      const sched = place(startLB, finishLB)
      const logic = place(startLBL, finishLBL)
      node.es = node.logicEs = as
      node.ef = sched.ef
      node.resume = sched.resume
      node.logicEf = logic.ef
      node.logicResume = logic.resume
      continue
    }

    if (node.isMs) {
      // A constraint date on a milestone means "displayed on that date": the instant depends on
      // whether it is a start or finish milestone (see msInstant).
      const place = (sLB: number, fLB: number) => {
        let t = Math.max(sLB, fLB)
        for (const k of ks) if (EARLY_CONSTRAINTS.has(k.type)) t = Math.max(t, msInstant(node, k))
        return msSnap(node, Math.max(t, lower))
      }
      const logicT = place(startLBL, finishLBL)
      node.logicEs = node.logicEf = logicT
      let t: number
      if (node.mand) {
        const ki = msInstant(node, ks[0])
        node.drvEs = node.drvEf = place(startLB, finishLB)
        if (hasPredBound) node.predEs = node.predEf = msSnap(node, Math.max(startP, finishP))
        node.pinEs = node.pinEf = msSnap(node, ki)
        t = ki
        if (t < lower) {
          warnings.push(`Activity ${a.code}: mandatory constraint before the data date was moved to the data date (its late date stays on the constraint date).`)
          t = lower
        }
        t = msSnap(node, t)
      } else {
        t = place(startLB, finishLB)
      }
      node.pinnedLow = !node.startLike && t <= lower
      node.startDriven = !node.startLike && t === startTyped
      node.es = node.ef = t
      continue
    }

    const placeTask = (sLB: number, fLB: number) => {
      for (const k of ks) {
        if (k.type === 'SNET' || k.type === 'SO') sLB = Math.max(sLB, k.s)
        else if (k.type === 'FNET' || k.type === 'FO') fLB = Math.max(fLB, k.e)
      }
      let s = sLB > -INF ? c.next(sLB) : -INF
      if (fLB > -INF) s = Math.max(s, taskStart(lastUnit(fLB, c), node.dur, c))
      return { s, f: finishFrom(node, s, fLB) }
    }
    const logic = placeTask(startLBL, finishLBL)
    node.logicEs = logic.s
    node.logicEf = logic.f
    if (!node.mand) {
      const t = placeTask(startLB, finishLB)
      node.es = t.s
      node.ef = t.f
      continue
    }
    const k = ks[0]
    const drv = placeTask(startLB, finishLB)
    node.drvEs = drv.s
    node.drvEf = drv.f
    if (hasPredBound) {
      const t = placeTask(startP, finishP)
      node.predEs = t.s
      node.predEf = t.f
    }
    let s = k.type === 'MSO' ? c.next(k.s) : taskStart(c.prev(k.e - 1), node.dur, c)
    node.pinEs = s
    node.pinEf = taskFinish(s, node.dur, c) + 1
    if (s < lower) {
      warnings.push(`Activity ${a.code}: mandatory constraint before the data date was moved to the data date (its late dates stay on the constraint date).`)
      s = c.next(lower)
    }
    node.es = s
    node.ef = taskFinish(s, node.dur, c) + 1
  }

  /* ── project finish ── */
  let finishNode = -1
  let maxEf = -INF
  for (const i of order) {
    if (nodes[i].ef >= maxEf) { maxEf = nodes[i].ef; finishNode = i }
  }
  const finishInstant = n ? maxEf : projectStartAt
  let anchor = finishInstant
  if (input.mustFinishBy) {
    const m = endOf(input.mustFinishBy)
    if (Number.isNaN(m)) warnings.push(`Invalid mustFinishBy '${input.mustFinishBy}' ignored.`)
    else anchor = m
  }

  /* ── backward pass ── */
  for (let h = order.length - 1; h >= 0; h--) {
    const i = order[h]
    const node = nodes[i]
    const c = node.c
    if (node.state === 'complete') {
      node.ls = node.es
      node.lf = node.ef
      continue
    }
    let startUB = INF
    let finishUB = anchor
    for (const e of outs[i]) {
      const ed = edges[e]
      const q = nodes[ed.to]
      if (q.state === 'complete') continue
      const intoStart = ed.type === 'FS' || ed.type === 'SS', fromStart = ed.type === 'SS' || ed.type === 'SF'
      if (q.state === 'progress' && !retained && intoStart) continue
      if (node.state === 'progress' && fromStart) continue
      const ub = latest(ed, intoStart ? q.lateIn : q.lateOut, q.c)
      if (fromStart) startUB = Math.min(startUB, ub)
      else finishUB = Math.min(finishUB, ub)
    }
    // Work in another project that waits for this activity counts as one more successor.
    const ext = node.a.externalLateFinish ? endOf(node.a.externalLateFinish, null, c) : NaN
    if (!Number.isNaN(ext)) finishUB = Math.min(finishUB, ext)

    if (node.isMs) {
      let t = Math.min(startUB, finishUB)
      for (const k of node.ks) if (LATE_CONSTRAINTS.has(k.type)) t = Math.min(t, msInstant(node, k))
      if (node.mand) t = node.pinEs
      node.ls = node.lf = msSnapLate(node, t)
      node.lateIn = node.lateOut = !node.startLike ? msSnapBack(t, c) : c.isWork(node.ls) ? node.ls : c.prev(node.ls)
      continue
    }

    const d = node.state === 'progress' ? node.rem : node.dur
    // P6 ignores start constraints (SNET/SNLT/Start On/MSO) once an activity has an actual start.
    for (const k of node.ks) {
      if (node.state === 'progress' && START_CONSTRAINTS.has(k.type)) continue
      // A limit in the middle of a night or weekend is the same moment as the start of the next work.
      if (k.type === 'SNLT' || k.type === 'SO') startUB = Math.min(startUB, minute ? c.next(k.s) : k.s)
      else if (k.type === 'FNLT' || k.type === 'FO') finishUB = Math.min(finishUB, k.e)
    }
    let f: number
    if (node.mand) {
      // P6: the late dates sit on the constraint date (even a past one), whatever the successors need.
      f = node.pinEf - 1
      finishUB = INF
    } else {
      f = c.prev(finishUB - 1)
      if (startUB < INF) f = Math.min(f, taskFinish(c.prev(startUB), d, c))
    }
    node.lf = f + 1
    node.ls = taskStart(f, d, c)
    // What predecessors must meet. With no work left only the finish is still to come. In minute mode a finish
    // held into non-working time sits at the start of the next work, so that is allowed where the limit is not before it.
    const nextWork = c.next(node.lf)
    node.lateIn = node.state === 'progress' && d === 0 ? nextWork : node.ls
    node.lateOut = minute && nextWork <= finishUB ? nextWork : node.lf
  }

  /* ── float ── */
  for (let i = 0; i < n; i++) {
    const node = nodes[i]
    if (node.state === 'complete') { node.tf = 0; continue }
    const c = node.c
    const finishFloat = wdInstants(node.ef, node.lf, c)
    if (node.isMs || node.state === 'progress') node.tf = finishFloat
    else node.tf = Math.min(wdInstants(node.es, node.ls, c), finishFloat)
    // The late finish is shown where the early one is when there is no float between them (Friday evening and Monday morning).
    if (minute && !node.isMs && finishFloat === 0) node.lf = Math.max(node.lf, node.ef)
  }
  /* ── mandatory constraints that overrule logic ── */
  const violations: CpmResult['violations'] = []
  for (let i = 0; i < n; i++) {
    const node = nodes[i]
    const k = node.a.constraint
    if (!node.mand || !k || Number.isNaN(node.predEs)) continue
    // Measured from the date the predecessors drive it to (not from the data date, which only
    // floors the displayed date) back to the constraint date itself (where its late dates sit).
    const past = node.isMs || k.type === 'MSO' ? wdInstants(node.pinEs, node.predEs, node.c) : wdInstants(node.pinEf, node.predEf, node.c)
    if (past <= 0) continue
    const over = inDays(past, node.c)
    // As P6, the constrained activity keeps the float of its pinned dates; the overrun shows as
    // negative float on its predecessors (their late dates follow the pinned dates).
    const logicStart = node.isMs ? msDisplay(node, node.predEs, true) : node.predEs
    const logicFinishDay = node.isMs ? logicStart : node.predEf - 1
    violations.push({
      id: node.a.id, type: k.type as 'MSO' | 'MFO', constraintDate: k.date,
      logicDate: iso(k.type === 'MSO' ? logicStart : logicFinishDay), days: over,
      logicStart: iso(logicStart), logicFinish: iso(logicFinishDay),
    })
    warnings.push(`Activity ${node.a.code}: mandatory ${k.type === 'MSO' ? 'start' : 'finish'} ${k.date} overrules logic by ${over} work day${over === 1 ? '' : 's'}.`)
  }
  /* ── which links drive ── */
  // A mandatory constraint, not the predecessors, sets this activity's scheduled date.
  const isPinned = (q: Node) => q.mand && q.state === 'open' && (q.isMs ? q.es !== q.drvEs : q.ef !== q.drvEf)
  /**
   * How far a relationship is from setting its successor's early date once its bound is snapped to the SUCCESSOR's
   * calendar (0 or less = driving), in instants, and where the successor is (`at`); null when it no longer acts
   * (progress override ignores FS/SS into started work). The one test behind the longest path, the driving flags
   * and the float paths.
   */
  const drive = (e: number, mode: 'scheduled' | 'logic'): { gap: number; at: number } | null => {
    const ed = edges[e]
    const p = nodes[ed.from], q = nodes[ed.to]
    const startLink = ed.type === 'FS' || ed.type === 'SS'
    if (q.state === 'progress' && startLink && !retained) return null
    const logic = mode === 'logic'
    const b = bound(ed, logic ? p.logicEs : p.es, logic ? p.logicEf : p.ef, q.c)
    const from = (at: number, reached: number) => ({ gap: at - reached, at })
    if (q.isMs) return from(logic ? q.logicEs : q.es, msSnap(q, b))
    if (startLink) {
      // No work left: its predecessors hold the finish, not a remaining start.
      if (minute && q.state === 'progress' && q.rem === 0) return from(logic ? q.logicEf : q.ef, endOfWork(b, q.c))
      return from(q.state === 'progress' ? (logic ? q.logicResume : q.resume) : (logic ? q.logicEs : q.es), q.c.next(b))
    }
    return from(logic ? q.logicEf : q.ef, heldFinish(b, q.c))
  }
  const linkFloat: CpmLinkFloat[] | null = input.linkFloat ? [] : null
  for (let i = 0; i < n; i++) {
    const node = nodes[i]
    if (node.state === 'complete') { node.ff = 0; continue }
    let ff = INF
    for (const e of outs[i]) {
      const ed = edges[e]
      const q = nodes[ed.to]
      // the same relationships the backward pass uses
      if (q.state === 'complete') continue
      if (q.state === 'progress' && !retained && (ed.type === 'FS' || ed.type === 'SS')) continue
      const target = ed.type === 'FS' || ed.type === 'SS' ? (q.state === 'progress' ? (q.rem > 0 ? q.resume : q.c.next(q.ef)) : q.es) : q.ef
      const until = latest(ed, target, q.c)
      const fromStart = ed.type === 'SS' || ed.type === 'SF'
      // A start slips to the last work unit that still meets the relationship; a finish (or an instant already set) up to it.
      const rff = fromStart ? wdInstants(node.es, node.state === 'progress' || (node.isMs && !node.startLike) ? until : node.c.prev(until), node.c) : wdInstants(node.ef, until, node.c)
      if (linkFloat) {
        const d = drive(e, 'scheduled')
        const driving = !!d && d.gap <= 0
        const short = !d || driving ? 0 : inDays(wdInstants(d.at - d.gap, d.at, q.c), q.c)
        linkFloat.push({
          from: node.a.id, to: q.a.id, type: ed.type, lag: ed.days, freeFloat: inDays(rff, node.c), ...(minute ? { freeFloatMinutes: rff } : {}),
          driving: driving && !isPinned(q), gap: driving ? 0 : Math.max(minute ? 0.01 : 1, short), order: node.tf * 1e6 - node.ef,
        })
      }
      // The start of work in progress is history: the relationship is still listed, but it limits nothing.
      if (!(node.state === 'progress' && fromStart)) ff = Math.min(ff, rff)
    }
    // No open successors: measured to the project finish, or to the required finish when earlier
    // (the same anchor total float uses).
    if (ff === INF) ff = wdInstants(node.ef, Math.min(finishInstant, anchor), node.c)
    // Free float never exceeds total float. Without the cap it would where a successor carries
    // negative float (a constraint or required finish) or an end activity has a required finish.
    node.ff = Math.max(0, Math.min(ff, node.tf))
  }

  /* ── driving paths: walk driving predecessors back from an end activity ── */
  // A relationship is driving when it alone would put the successor's early date where it is
  // (retained-logic progress is judged on where the remaining work resumes). In 'scheduled' mode an
  // activity whose date a mandatory constraint sets (rather than logic) ends the walk: the
  // constraint, not its predecessors, drives it (P6 longest path). In 'logic' mode mandatory
  // constraints are judged on the logic dates they overrule, so the walk follows the sequence
  // logic alone would produce.
  /** The constraint that can set an early date (P6 ignores start constraints once work has started). */
  const softHold = (q: Node): Held | undefined => q.state === 'complete' ? undefined
    : q.ks.find((k) => EARLY_CONSTRAINTS.has(k.type) && !(q.state === 'progress' && START_CONSTRAINTS.has(k.type)))
  /**
   * through = false: P6 longest path (stops where a constraint, not logic, sets the date).
   * through = true: the logic driving path behind it: where a constraint holds an activity (no
   * predecessor drives it), the walk continues to the predecessor that comes closest to driving it,
   * and records the constraint in `held`.
   */
  const walk = (endIdx: number, eligible: (i: number) => boolean, mode: 'scheduled' | 'logic', through = false): { path: string[]; stop: number; held: number[] } => {
    const path: string[] = []
    const held: number[] = []
    const visited = new Uint8Array(n)
    let cur = endIdx
    let stop = -1
    while (cur >= 0 && !visited[cur]) {
      visited[cur] = 1
      path.push(nodes[cur].a.id)
      const q = nodes[cur]
      const pinned = isPinned(q)
      if (mode === 'scheduled' && pinned && !through) { stop = cur; break }
      // In logic mode the pinned activity sits at its logic dates; flag the constraint it overrules.
      if (mode === 'logic' && pinned) held.push(cur)
      let best = -1
      let bestScore = INF
      // the closest non-driving predecessor (for through = true)
      let near = -1
      let nearGap = INF
      for (const e of ins[cur]) {
        const ed = edges[e]
        const p = nodes[ed.from]
        if (p.state === 'complete' || visited[ed.from] || !eligible(ed.from)) continue
        const link = drive(e, mode)
        if (!link) continue
        const gap = link.gap
        const score = p.tf * 1e6 - p.ef
        if (gap < nearGap || (gap === nearGap && near >= 0 && score < nodes[near].tf * 1e6 - nodes[near].ef)) { nearGap = gap; near = ed.from }
        if (mode === 'scheduled' && pinned) continue
        if (gap > 0) continue
        // prefer the most critical driver; on ties, the one that finishes latest
        if (score < bestScore) { bestScore = score; best = ed.from }
      }
      if (through && best < 0 && near >= 0 && (pinned || softHold(q))) {
        if (mode === 'scheduled' || !pinned) held.push(cur)
        best = near
      }
      cur = best
    }
    return { path: path.reverse(), stop, held: held.reverse() }
  }

  // Longest path: from the open activity with the latest early finish (the scheduled project
  // finish), whatever its float; it stops at a mandatory constraint that sets a date.
  let longEnd = -1
  let longEf = -INF
  let logicEnd = -1
  let logicEf = -INF
  for (const i of order) {
    const node = nodes[i]
    if (node.state === 'complete') continue
    if (node.ef >= longEf) { longEf = node.ef; longEnd = i }
    if (node.logicEf >= logicEf) { logicEf = node.logicEf; logicEnd = i }
  }
  /** Every activity on a driving chain to any of the activities that finish last. */
  const onLongest = new Uint8Array(n)
  {
    const queue: number[] = []
    for (const i of order) if (nodes[i].state !== 'complete' && nodes[i].ef === longEf) { onLongest[i] = 1; queue.push(i) }
    for (let h = 0; h < queue.length; h++) {
      if (isPinned(nodes[queue[h]])) continue
      for (const e of ins[queue[h]]) {
        const from = edges[e].from
        if (onLongest[from] || nodes[from].state === 'complete') continue
        const d = drive(e, 'scheduled')
        if (d && d.gap <= 0) { onLongest[from] = 1; queue.push(from) }
      }
    }
  }
  const rule = input.criticalRule
  const maxFloat = rule?.kind === 'float' && Number.isFinite(Number(rule.maxHours)) ? Math.max(0, Number(rule.maxHours)) * 60 : 0
  /** Total float in minutes on the activity's calendar (whole days count hoursPerDay each) */
  const floatMinutes = (node: Node) => (minute ? node.tf : node.tf * (Number(node.c.cal.hoursPerDay) > 0 ? Number(node.c.cal.hoursPerDay) : 8) * 60)
  const isCritical = (i: number): boolean => {
    if (nodes[i].state === 'complete') return false
    if (rule?.kind === 'longest_path') return onLongest[i] === 1
    return maxFloat > 0 ? floatMinutes(nodes[i]) <= maxFloat : nodes[i].tf <= 0
  }

  /* ── output times ── */
  const times: Record<string, CpmTimes> = {}
  const display = (node: Node) => {
    if (node.state === 'complete') {
      const a = node.a
      const af = a.actualFinish ?? a.actualStart ?? ''
      const as = a.actualStart ?? (node.isMs ? af : iso(node.es))
      return { es: as.slice(0, 10), ef: af.slice(0, 10), ls: as.slice(0, 10), lf: af.slice(0, 10) }
    }
    if (node.isMs) {
      const e = iso(msDisplay(node, node.es, true))
      const l = iso(msDisplay(node, node.ls))
      return { es: e, ef: e, ls: l, lf: l }
    }
    return {
      es: iso(node.es),
      ef: iso(minute ? Math.max(node.ef - 1, node.es) : node.ef - 1),
      ls: iso(node.ls),
      lf: iso(node.lf - 1),
    }
  }
  for (let i = 0; i < n; i++) {
    const node = nodes[i]
    const d = display(node)
    times[node.a.id] = {
      earlyStart: d.es,
      earlyFinish: d.ef,
      lateStart: d.ls,
      lateFinish: d.lf,
      totalFloat: inDays(node.tf, node.c),
      freeFloat: inDays(node.ff, node.c),
      critical: isCritical(i),
      ...(minute ? {
        earlyStartAt: instantText(node.es), earlyFinishAt: instantText(node.ef), lateStartAt: instantText(node.ls), lateFinishAt: instantText(node.lf),
        totalFloatMinutes: node.tf, freeFloatMinutes: node.ff,
        ...(node.state === 'progress' ? { remainingStart: instantText(node.rem > 0 ? node.resume : node.ef) } : {}),
      } : node.state === 'progress' && node.rem > 0 ? { remainingStart: iso(node.resume) } : {}),
    }
  }
  const projectFinish = finishNode >= 0 ? times[nodes[finishNode].a.id].earlyFinish : iso(projectStartAt)

  let critEnd = -1
  let critEf = -INF
  for (const i of order) {
    const node = nodes[i]
    if (isCritical(i) && node.ef >= critEf) { critEf = node.ef; critEnd = i }
  }
  const criticalPath = critEnd >= 0 ? walk(critEnd, isCritical, 'scheduled').path : []
  const long = longEnd >= 0 ? walk(longEnd, () => true, 'scheduled') : { path: [], stop: -1 }
  const longestPath = long.path
  let setSize = 0
  for (let i = 0; i < n; i++) setSize += onLongest[i]
  const longestPathSet = setSize > longestPath.length ? order.filter((i) => onLongest[i]).map((i) => nodes[i].a.id) : null
  let longestPathConstraint: CpmResult['longestPathConstraint']
  if (long.stop >= 0) {
    const s = nodes[long.stop]
    const k = s.a.constraint!
    longestPathConstraint = { id: s.a.id, type: k.type as 'MSO' | 'MFO', date: k.date }
  }
  // What logic alone would give: the finish and the path to it, through mandatory constraints.
  const logicLongestPath = logicEnd >= 0 ? walk(logicEnd, () => true, 'logic').path : []
  const logicFinish = logicEnd >= 0
    ? iso(nodes[logicEnd].isMs ? msDisplay(nodes[logicEnd], nodes[logicEnd].logicEs, true) : nodes[logicEnd].logicEf - 1)
    : projectFinish
  // The driving path to present: when a mandatory constraint hides a later logic-driven finish, the
  // path to that finish; otherwise the scheduled longest path. Either way traced back through any
  // constraint that holds an activity (instead of stopping there), with those constraints flagged.
  const logicBasis = violations.length > 0 && logicEnd >= 0 && nodes[logicEnd].logicEf > longEf
  const trace = logicBasis ? walk(logicEnd, () => true, 'logic', true) : longEnd >= 0 ? walk(longEnd, () => true, 'scheduled', true) : { path: [], stop: -1, held: [] }
  const drivingTrace: NonNullable<CpmResult['drivingTrace']> = {
    basis: logicBasis ? 'logic' : 'scheduled',
    path: trace.path,
    constraints: trace.held.map((i) => {
      const q = nodes[i]
      const k = (q.mand ? q.ks[0] : softHold(q))!.k
      const later = q.mand ? (q.isMs ? q.es > q.drvEs : q.ef > q.drvEf) : true
      return { id: q.a.id, type: k.type, date: k.date, effect: later ? 'later' as const : 'earlier' as const }
    }),
  }
  // Per-activity logic-driven dates (mandatory constraints relaxed network-wide), where they differ
  // from the scheduled ones.
  const logicTimes: NonNullable<CpmResult['logicTimes']> = {}
  for (let i = 0; i < n; i++) {
    const node = nodes[i]
    if (node.state === 'complete') continue
    const es = node.isMs ? msDisplay(node, node.logicEs, true) : node.state === 'progress' ? node.es : node.logicEs
    const ef = node.isMs ? es : node.logicEf - 1
    const t = times[node.a.id]
    const esS = iso(es), efS = iso(ef)
    if (esS !== t.earlyStart || efS !== t.earlyFinish) logicTimes[node.a.id] = { earlyStart: esS, earlyFinish: efS }
  }

  return {
    times, projectFinish, logicFinish, criticalPath, longestPath, logicLongestPath, logicTimes, drivingTrace,
    ...(longestPathSet ? { longestPathSet } : {}),
    ...(longestPathConstraint ? { longestPathConstraint } : {}),
    violations, ...(linkFloat ? { linkFloat } : {}), progressMode: retained ? 'retained' : 'override', cycles, warnings: Array.from(new Set(warnings)),
  }
}

/* ─── graph helpers ───────────────────────────────────── */

/** Iterative Tarjan SCC; calls onCycle for every SCC of size > 1 or with a self-loop. */
function findCycles(n: number, edges: Edge[], out: number[][], onCycle: (scc: number[]) => void): void {
  const index = new Int32Array(n).fill(-1)
  const low = new Int32Array(n)
  const onStack = new Uint8Array(n)
  const stack: number[] = []
  const iter = new Int32Array(n)
  let counter = 0
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue
    const call: number[] = [root]
    index[root] = low[root] = counter++
    stack.push(root)
    onStack[root] = 1
    while (call.length) {
      const v = call[call.length - 1]
      if (iter[v] < out[v].length) {
        const w = edges[out[v][iter[v]++]].to
        if (index[w] === -1) {
          index[w] = low[w] = counter++
          stack.push(w)
          onStack[w] = 1
          call.push(w)
        } else if (onStack[w]) {
          low[v] = Math.min(low[v], index[w])
        }
      } else {
        call.pop()
        if (call.length) {
          const parent = call[call.length - 1]
          low[parent] = Math.min(low[parent], low[v])
        }
        if (low[v] === index[v]) {
          const scc: number[] = []
          let w: number
          do {
            w = stack.pop()!
            onStack[w] = 0
            scc.push(w)
          } while (w !== v)
          if (scc.length > 1 || out[v].some((e) => edges[e].to === v)) onCycle(scc.reverse())
        }
      }
    }
  }
}

/** Marks DFS back edges (and self-loops) as removed so the remaining graph is acyclic. */
function breakBackEdges(n: number, edges: Edge[], out: number[][], removed: Uint8Array): number {
  const color = new Uint8Array(n) // 0 white, 1 gray, 2 black
  const iter = new Int32Array(n)
  let count = 0
  for (let root = 0; root < n; root++) {
    if (color[root]) continue
    const call = [root]
    color[root] = 1
    while (call.length) {
      const v = call[call.length - 1]
      if (iter[v] < out[v].length) {
        const e = out[v][iter[v]++]
        const w = edges[e].to
        if (color[w] === 1) { removed[e] = 1; count++ }
        else if (color[w] === 0) { color[w] = 1; call.push(w) }
      } else {
        color[v] = 2
        call.pop()
      }
    }
  }
  return count
}
