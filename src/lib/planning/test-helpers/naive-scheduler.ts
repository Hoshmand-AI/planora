// An independent, deliberately naive scheduler used only by tests to check the CPM engine.
//
// It shares no code with cpm.ts or the calendars. Time is a timeline of single minutes: every calendar is
// painted on it minute by minute, durations and lags are counted by walking it, and a date is found by
// trying instants against the rules below. It is slow and has no notion of a backward pass: a late date is
// "the latest start at which every rule downstream still holds", asked directly.
//
// Rules
//   - work starts on a working minute and is done after `duration` working minutes;
//   - a relationship holds the successor's start or finish no earlier than the predecessor's date plus the
//     lag, walked on the lag calendar. A finish held by a lead or an SF relationship is the end of the work
//     before that instant;
//   - work finished on time but held into the night or weekend after it finishes when the next work starts;
//   - nothing finishes after the project finish (or the required finish), or after its own late limits.

import type { CpmInput, WorkCalendar, WorkPeriod } from '../types'

const DAY = 1440
const epoch = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 60000
const clock = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5))

/** One byte per minute from `from` for `days` days: 1 = working. */
function paint(cal: WorkCalendar, from: number, days: number): Uint8Array {
  const line = new Uint8Array(days * DAY)
  for (let d = 0; d < days; d++) {
    const date = new Date((from + d * DAY) * 60000)
    const iso = date.toISOString().slice(0, 10), wd = date.getUTCDay()
    const regular = (cal.dayTimes?.[wd]?.length ? cal.dayTimes[wd] : cal.workTimes) as WorkPeriod[]
    let times: WorkPeriod[] = cal.workDays.includes(wd as 0) ? regular : []
    if (cal.holidays.includes(iso)) times = []
    if (cal.extraWorkDays?.includes(iso)) times = regular
    const own = cal.exceptions?.find(e => e.date === iso)
    if (own) times = own.times
    for (const t of times) for (let m = clock(t.from); m < clock(t.to); m++) line[d * DAY + m] = 1
  }
  return line
}

export interface NaiveTimes { es: number; ef: number; ls: number; lf: number; tf: number }
export interface NaiveResult { times: Map<string, NaiveTimes>; finish: number; text(t: number): string }

/** Every date in `input` must carry a time; mandatory constraints and completed work are not covered. */
export function naiveSchedule(input: CpmInput, opts: { days?: number; before?: number } = {}): NaiveResult {
  const origin = epoch(input.projectStart) - (opts.before ?? 30) * DAY
  const days = opts.days ?? 150
  const end = days * DAY
  const at = (iso: string) => epoch(iso) + clock(iso.slice(11, 16)) - origin
  const lines = new Map(input.calendars.map(c => [c.id, paint(c, origin, days)]))
  const allDay = new Uint8Array(end).fill(1)
  const acts = new Map(input.activities.map(a => [a.id, a]))
  const line = (id: string) => lines.get(acts.get(id)!.calendarId ?? input.defaultCalendarId!)!
  const retained = input.progressMode !== 'override'
  const status = Math.max(at(input.projectStart), at(input.dataDate ?? input.projectStart))
  const started = (id: string) => !!acts.get(id)!.actualStart
  const length = (id: string) => (acts.get(id)!.type === 'milestone' ? 0 : started(id) ? acts.get(id)!.remainingMinutes! : acts.get(id)!.durationMinutes!)
  const point = (id: string) => acts.get(id)!.type === 'milestone'
  const startPoint = (id: string) => acts.get(id)!.milestoneKind === 'start'

  const nextWork = (w: Uint8Array, t: number) => { while (!w[t]) { if (++t >= end) throw new Error('off the timeline') } return t }
  const workEnd = (w: Uint8Array, t: number) => { while (!w[t - 1]) t--; return t }
  const walk = (w: Uint8Array, t: number, lag: number) => {
    for (; lag > 0; t++) if (w[t]) lag--
    while (lag < 0) if (w[--t]) lag++
    return t
  }
  const count = (w: Uint8Array, a: number, b: number) => { let n = 0; for (let t = Math.min(a, b); t < Math.max(a, b); t++) n += w[t]; return a <= b ? n : 0 - n }

  /** The instant link l holds its successor to, for a predecessor starting at s and finishing at f; `on` = start or finish. */
  const hold = (l: CpmInput['links'][number], s: number, f: number) => {
    const w = input.lagCalendar === 'successor' ? line(l.to) : input.lagCalendar === '24h' ? allDay : input.lagCalendar === 'project' ? lines.get(input.defaultCalendarId!)! : line(l.from)
    let t = walk(w, l.type === 'FS' || l.type === 'FF' ? f : s, l.lagMinutes!)
    if (l.type === 'FF' && l.lagMinutes! < 0) t = workEnd(w, t)
    if (l.type === 'SF') t = workEnd(line(l.to), t)
    return { on: l.type === 'FS' || l.type === 'SS' ? 'start' as const : 'finish' as const, t }
  }
  /** Where work of `id` begun at s finishes when its finish is held to `held` (-1 = too early a start for that). */
  const finish = (id: string, s: number, held: number) => {
    const w = line(id)
    if (point(id)) return s >= held ? s : -1
    const f = walk(w, s, length(id))
    if (f >= held) return f
    for (let t = f; t < held; t++) if (w[t]) return -1
    return nextWork(w, held)
  }
  /** An instant an activity may start at. */
  const allowed = (id: string, t: number) => {
    const w = line(id)
    return point(id) && !startPoint(id) ? !!(w[t] || w[t - 1]) : length(id) === 0 && !point(id) ? true : !!w[t]
  }
  const constraints = (id: string) => [acts.get(id)!.constraint, acts.get(id)!.constraint2].filter(x => !!x).map(k => ({ type: k!.type, t: at(k!.at!) }))
    .filter(k => !started(id) || !/^S/.test(k.type))

  /* early dates: predecessors first, then the first start that works */
  const early = new Map<string, { es: number; ef: number }>()
  const place = (id: string): { es: number; ef: number } => {
    const seen = early.get(id)
    if (seen) return seen
    const a = acts.get(id)!
    let from = status, held = -1
    const logic = !started(id) || retained
    for (const l of input.links) if (l.to === id) {
      const p = place(l.from)
      const h = hold(l, started(l.from) ? at(acts.get(l.from)!.actualStartAt!) : p.es, p.ef)
      if (h.on === 'finish') held = Math.max(held, h.t); else if (logic) from = Math.max(from, h.t)
    }
    if (a.externalEarlyStart && logic) from = Math.max(from, at(a.externalEarlyStart))
    if (a.resumeDate && started(id)) from = Math.max(from, at(a.resumeDate))
    for (const k of constraints(id)) {
      if (point(id)) { if (/^(SNET|SO|FNET|FO)$/.test(k.type)) from = Math.max(from, k.t) }
      else if (k.type === 'SNET' || k.type === 'SO') from = Math.max(from, k.t)
      else if (k.type === 'FNET' || k.type === 'FO') held = Math.max(held, k.t)
    }
    if (point(id)) from = Math.max(from, held)
    let s = from
    while (!allowed(id, s)) s++
    // Try starts in turn; whole hours first, then minutes back, because a start that is too early stays too early.
    if (finish(id, s, held) < 0) {
      while (finish(id, nextWork(line(id), s), held) < 0) s += 60
      s -= 60
      while (!allowed(id, s) || finish(id, s, held) < 0) s++
    }
    const got = { es: s, ef: finish(id, s, held) }
    early.set(id, got)
    return got
  }
  for (const id of acts.keys()) place(id)
  const last = Math.max(...[...early.values()].map(x => x.ef))
  const deadline = input.mustFinishBy ? at(input.mustFinishBy) : last

  /* late dates: the latest start at which everything after still holds */
  const late = new Map<string, number>()
  /** Does everything hold when `id` starts at s with its finish held to `held`? */
  const works = (id: string, s: number, held: number): boolean => {
    const f = finish(id, s, held)
    if (f < 0 || f > deadline) return false
    const a = acts.get(id)!
    if (a.externalLateFinish && f > at(a.externalLateFinish)) return false
    for (const k of constraints(id)) {
      if (/^(FNLT|FO)$/.test(k.type) && f > k.t) return false
      // A start limit in a night or weekend means the start of the next work.
      if (/^(SNLT|SO)$/.test(k.type) && s > (point(id) ? k.t : nextWork(line(id), k.t))) return false
    }
    for (const l of input.links) if (l.from === id) {
      const q = l.to, h = hold(l, s, f)
      if (started(id) && (l.type === 'SS' || l.type === 'SF')) continue
      if (h.on === 'start') { if ((!started(q) || retained) && h.t > lateStart(q)) return false }
      else if (point(q) ? h.t > lateStart(q) : !works(q, lateStart(q), h.t)) return false
    }
    return true
  }
  const lateStart = (id: string): number => {
    const seen = late.get(id)
    if (seen !== undefined) return seen
    let s = Math.min(end - 40 * DAY, last + 20 * DAY)
    const ok = (t: number) => works(id, t, -1)
    while (!ok(s)) s -= 720
    // The limit is in this half day: a start that is too late stays too late, so halve the step down to a minute.
    for (let step = 512; step >= 1; step /= 2) while (ok(s + step)) s += step
    // A start milestone already past its limit is measured in working time (Friday evening = Monday morning).
    if (startPoint(id) && point(id) && s < early.get(id)!.es) while (!line(id)[s]) s++
    else while (!allowed(id, s)) s--
    late.set(id, s)
    return s
  }
  const times = new Map<string, NaiveTimes>()
  for (const id of acts.keys()) {
    const e = early.get(id)!, ls = lateStart(id)
    times.set(id, { ...e, ls, lf: finish(id, ls, -1), tf: count(line(id), e.es, ls) })
  }
  return { times, finish: last, text: t => new Date((t + origin) * 60000).toISOString().slice(0, 16) }
}
