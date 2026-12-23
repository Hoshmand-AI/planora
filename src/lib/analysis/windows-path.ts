// Activity-level attribution of a window's finish movement along the later driving path (see the header
// of windows.ts). Each path activity is re-placed with its EARLIER duration, calendar and constraint at
// the date its path predecessor now gives it. That splits its slip into
//   passed on   what the predecessor's slip alone moves it, beyond the float the link had. The slip is read
//               at the point that drives the next activity: the start for SS/SF links, the finish for FS/FF,
//               so a longer duration is not charged where only the start drives.
//   recovered   the merge reached earlier because the activity that used to drive it finishes earlier,
//               credited to the activities whose own work got shorter (or were deleted).
//   its own     everything else: its duration, a changed or new link or lag into it, its constraint, its
//               calendar, or not starting when it could. A longer lag uses the link's float before a slip does.
// The parts add up to the slip of the last path activity. Pure: tested through analyzeWindow.

import type { Activity, Relationship } from '@/lib/db'
import type { LagCalendar, WorkCalendar } from '@/lib/planning/types'
import { compileCalendar, fromDayNumber, toDayNumber, workDaysBetween, type CompiledCalendar } from '@/lib/planning/calendar'
import { scheduledRemaining } from '@/lib/planning/complete-schedule'

type LinkType = Relationship['type']
export interface PathLink { p: string; s: string; type: LinkType; lag: number; /** The calendar the lag counts on; the predecessor's when not given */ on?: LagCalendar | null }
/** One update's recalculated network, by activity code. */
export interface PathNet {
  get: (code: string) => Activity | undefined
  /** Relationships into an activity */
  into: (code: string) => PathLink[]
  calendar: (a: Activity) => WorkCalendar
  /** The project's default calendar */
  projectCalendar: WorkCalendar
  /** Nothing not started can start before this (data date or project start) */
  floor: string | null
  /** Progress override: started work ignores its FS/SS predecessors */
  override: boolean
}
export interface PathShare {
  code: string
  /** Calendar days of finish movement (+ = later) */
  days: number
  /** The same in work days on the activity's calendar, never more than the calendar days */
  workDays: number
  absorbed: { days: number; to: string } | null
  /** Path activity at which the share arises (where a former driver used to join) */
  at: string
}

type Exit = 'start' | 'finish'
interface Share extends PathShare { end: number; cal: WorkCalendar }

const NONE = Number.NEGATIVE_INFINITY
const exitOf = (t: LinkType): Exit => (t === 'SS' || t === 'SF' ? 'start' : 'finish')
const isMs = (a: Activity) => a.activityType === 'milestone'
const startLink = (t: LinkType) => t === 'FS' || t === 'SS'

/** Day an activity starts or finishes. */
function dayOf(a: Activity | undefined, at: Exit): number | null {
  const d = !a ? null : at === 'start' ? a.actualStart || a.earlyStart : a.actualFinish || a.earlyFinish
  return d ? toDayNumber(d) : null
}

/** Move an instant (start of a day) by work days, as the CPM does for lags. */
function shift(t: number, lag: number, c: CompiledCalendar): number {
  if (!lag) return t
  return lag > 0 ? c.add(c.next(t), lag - 1) + 1 : c.add(c.prev(t - 1), lag + 1)
}

/** Where activities of the earlier update would sit when held by given predecessor dates. */
function placement(E: PathNet) {
  const cal = (net: PathNet, a: Activity) => compileCalendar(net.calendar(a))
  const floorOf = (net: PathNet) => (net.floor ? toDayNumber(net.floor) : NONE)

  /** The instant a predecessor's dates (and calendar, for the lag) in one update hold its successor to through a link. */
  const gate = (l: PathLink, dates: PathNet): { start: number; finish: number } | null => {
    const a = dates.get(l.p), day = dayOf(a, exitOf(l.type))
    if (!a || day == null) return null
    // A start milestone (or a milestone held at the data date) sits at the start of its day, other finishes at the end.
    const atStart = exitOf(l.type) === 'start' ? !isMs(a) || a.milestoneKind === 'start' : isMs(a) && a.milestoneKind === 'start'
    const held = isMs(a) && day === floorOf(dates)
    const from = atStart || held ? day : day + 1, lag = Math.round(l.lag), succ = dates.get(l.s) ?? E.get(l.s)
    let t = l.on === '24h' ? from + lag : shift(from, lag, l.on === 'successor' && succ ? cal(dates, succ) : l.on === 'project' ? compileCalendar(dates.projectCalendar) : cal(dates, a))
    // Start to finish: the successor finishes by the end of the last work day before that (as the CPM).
    const s = E.get(l.s)
    if (l.type === 'SF' && s && !cal(E, s).isWork(t - 1)) t = cal(E, s).prev(t - 1) + 1
    return startLink(l.type) ? { start: t, finish: NONE } : { start: NONE, finish: t }
  }

  /** Where activity n of the earlier update would start or finish, held by these gates and `floor` (and its constraint, unless `free`). */
  const placeRaw = (n: string, at: Exit, gates: ({ start: number; finish: number } | null)[], floor: number, free: boolean): number => {
    const a = E.get(n)!, c = cal(E, a)
    if (a.actualFinish || a.status === 'complete') return dayOf(a, at)!
    let s = floor, f = NONE
    for (const g of gates) if (g) { if (!(E.override && a.actualStart)) s = Math.max(s, g.start); f = Math.max(f, g.finish) }
    const k = free || !a.constraintDate ? null : a.constraintType, kd = k && a.constraintDate ? toDayNumber(a.constraintDate) : NONE
    if (isMs(a)) {
      const late = a.milestoneKind === 'start' ? 0 : 1
      if (k === 'SNET' || k === 'FNET' || k === 'SO' || k === 'FO') s = Math.max(s, kd + late)
      const t = Math.max(s, f)
      if (!late) return c.next(t)
      const m = c.isWork(t) || c.isWork(t - 1) ? t : c.next(t)
      return m <= floor || !c.isWork(m - 1) ? m : m - 1
    }
    const dur = Math.max(1, scheduledRemaining(a) ?? Math.round(a.duration))
    if ((k === 'SNET' || k === 'SO') && !a.actualStart) s = Math.max(s, kd)
    if (k === 'FNET' || k === 'FO') f = Math.max(f, kd + 1)
    let from = s === NONE ? NONE : c.next(s)
    if (f > NONE) from = Math.max(from, c.add(c.next(f - 1), -(dur - 1)))
    if (from === NONE) return NONE
    return at === 'finish' ? c.add(from, dur - 1) : a.actualStart ? toDayNumber(a.actualStart) : from
  }
  /** The same, corrected by whatever the re-placement misses of the engine's own earlier date. */
  const placer = (n: string, at: Exit) => {
    const own = dayOf(E.get(n), at)!
    const off = own - placeRaw(n, at, E.into(n).map(l => gate(l, E)), floorOf(E), false)
    return (gates: ({ start: number; finish: number } | null)[], floor = NONE, free = true) => placeRaw(n, at, gates, floor, free) + (Number.isFinite(off) ? off : 0)
  }
  return { floorOf, gate, placer }
}

/**
 * The relationships that hold `code` in the later update: no other predecessor's later date puts it later, and that
 * date is past where the earlier update forecast it. Empty when it could still have run as forecast.
 */
export function holdingLinks(code: string, E: PathNet, L: PathNet): PathLink[] {
  const was = dayOf(E.get(code), 'finish')
  if (was == null || dayOf(E.get(code), 'start') == null) return []
  const { gate, placer } = placement(E), place = placer(code, 'finish')
  const held = L.into(code).map(l => ({ l, at: place([gate(l, L)]) }))
  const latest = Math.max(...held.map(x => x.at))
  return latest > was ? held.filter(x => x.at === latest).map(x => x.l) : []
}

export function attributePath(path: string[], E: PathNet, L: PathNet): PathShare[] {
  const steps = path.filter(c => dayOf(L.get(c), 'finish') != null && dayOf(L.get(c), 'start') != null)
  const inE = (c: string) => dayOf(E.get(c), 'finish') != null && dayOf(E.get(c), 'start') != null
  const { floorOf, gate, placer } = placement(E)
  /** Where n would be with its earlier logic (less the `skip` links) and own data, but its predecessors' later dates. */
  const withLaterPredecessors = (n: string, place: ReturnType<typeof placer>, skip: PathLink[] = []) =>
    place(E.into(n).filter(l => !skip.includes(l)).map(l => gate(l, L)), L.get(n)?.actualStart ? floorOf(E) : Math.max(floorOf(E), floorOf(L)), false)

  const shares: Share[] = []
  const total = () => shares.reduce((t, x) => t + x.days, 0)
  const resize = (x: Share, days: number) => {
    const wd = workDaysBetween(fromDayNumber(x.end - days), fromDayNumber(x.end), x.cal)
    // Cut down: the work days left at the end of it. Grown (a weekend more): the work days stay.
    if (Math.sign(days) !== Math.sign(x.days)) x.workDays = wd
    else if (Math.abs(days) < Math.abs(x.days)) x.workDays = Math.sign(days) * Math.min(Math.abs(x.workDays), Math.abs(wd))
    x.days = days
  }
  const prune = () => { for (let i = shares.length - 1; i >= 0; i--) if (!shares[i].days) shares.splice(i, 1) }
  const add = (code: string, days: number, workDays: number, end: number, calendar: WorkCalendar, at: string) => {
    if (!days) return
    const had = shares.find(x => x.code === code)
    if (had) {
      const wd = had.workDays + workDays
      had.days += days
      had.workDays = Math.sign(wd) === Math.sign(had.days) ? Math.sign(wd) * Math.min(Math.abs(wd), Math.abs(had.days)) : 0
      prune()
    } else shares.push({ code, days, workDays, absorbed: null, at, end, cal: calendar })
  }
  /** Bring what is passed on to `target`: float takes the earliest slip first; an offset recovery is cut the same way. */
  const passOn = (target: number, to: string) => {
    const sum = total()
    if (sum === target || !shares.length) return
    if (target < 0 || sum < 0) {
      let run = 0, prev = 0
      for (const x of shares) { run += x.days; const cut = Math.max(run, target); resize(x, cut - prev); prev = cut }
    } else {
      const float = sum - target
      let run = 0, prev = 0
      for (const x of shares) {
        run += x.days
        const cut = run < 0 ? run : Math.max(0, run - float)
        const days = cut - prev
        if (x.days > 0 && days < x.days) x.absorbed = { days: (x.absorbed?.days ?? 0) + x.days - Math.max(0, days), to: x.absorbed?.to ?? to }
        resize(x, days)
        prev = cut
      }
    }
    prune()
  }

  /** The predecessor that held n in the earlier network (through none of the `skip` links), with the end of it that did. */
  const formerDriver = (n: string, at: Exit, skip: PathLink[] = []): { code: string; at: Exit } | null => {
    const place = placer(n, at)
    let best: { code: string; at: Exit } | null = null, when = dayOf(E.get(n), at)! - 1
    for (const l of E.into(n)) {
      if (skip.includes(l) || !inE(l.p)) continue
      const t = place([gate(l, E)])
      if (t > when) { when = t; best = { code: l.p, at: exitOf(l.type) } }
    }
    return best
  }
  /** Credit a recovery of `days` (< 0) at `n` to the work that got shorter behind it; what no one earned stays with n. */
  const recover = (days: number, n: string, at: Exit, skip: PathLink[]) => {
    let left = days, first: Share | null = null
    const seen = new Set<string>()
    for (let d = formerDriver(n, at, skip); d && left < 0 && !seen.has(d.code); d = formerDriver(d.code, d.at)) {
      seen.add(d.code)
      const e = E.get(d.code)!, end = dayOf(L.get(d.code), d.at)
      const gone = end == null
      const own = gone ? left : Math.min(0, end - withLaterPredecessors(d.code, placer(d.code, d.at)))
      const take = Math.max(left, own)
      if (take < 0) {
        const c = gone ? E.calendar(e) : L.calendar(L.get(d.code)!)
        const stop = gone ? dayOf(e, d.at)! + take : end
        add(d.code, take, workDaysBetween(fromDayNumber(stop - take), fromDayNumber(stop), c), stop, c, n)
        first ??= shares.find(x => x.code === d!.code) ?? null
        left -= take
      }
      if (gone) break
    }
    // Days the calendars add or drop on the way (a weekend more or less) go with the recovery that caused them.
    if (left && first) resize(first, first.days + left)
  }

  /** The end of step i that drives step i+1 (the finish at the end of the path), and the link that does it. */
  const drivingLink = (i: number): PathLink | null => {
    const p = steps[i], n = steps[i + 1]
    if (!n) return null
    const links = L.into(n).filter(l => l.p === p)
    if (links.length < 2 || !inE(n)) return links[0] ?? null
    const place = placer(n, 'finish')
    const rank = links.map(l => ({ l, later: place([gate(l, L)]), before: inE(p) ? place([gate(l, E)]) : 0 }))
    return rank.sort((a, b) => b.later - a.later || b.before - a.before)[0].l
  }

  let last: number | null = null // the last path activity that is in both updates
  let added: number[] = []
  steps.forEach((n, i) => {
    if (!inE(n)) { added.push(i); return }
    const out = drivingLink(i), at: Exit = out ? exitOf(out.type) : 'finish'
    const place = placer(n, at)
    const was = dayOf(E.get(n), at)!, now = dayOf(L.get(n), at)!
    const p = last == null ? null : steps[last]
    const intoE = E.into(n)
    let reached = NONE // where the path predecessor alone puts n
    let float = 0
    // The earlier links already accounted for by the path link. Another tie from the same predecessor (the
    // finish tie of an SS + FF pair) can still be the one that used to hold n.
    let counted: PathLink[] = []
    if (p) {
      // Through activities added since, the predecessor is followed on its earlier link (or as if tied finish to start).
      const own = intoE.filter(l => l.p === p)
      const link = added.length ? own[0] ?? { p, s: n, type: 'FS' as const, lag: 0 } : drivingLink(last!)
      if (link) {
        const same = own.filter(l => l.type === link.type)
        const before = place([gate(link, E)]), slip = place([gate(link, L)]) - before
        counted = same.length ? same : own
        const held = Math.max(before, ...counted.map(l => place([gate(l, E)])))
        const diff = slip - total()
        // A new calendar on the predecessor also stretches or shortens its lag.
        if (diff && E.calendar(E.get(p)!).name !== L.calendar(L.get(p)!).name) {
          const end = dayOf(L.get(p), exitOf(link.type))!, c = L.calendar(L.get(p)!)
          add(p, diff, workDaysBetween(fromDayNumber(end - diff), fromDayNumber(end), c), end, c, p)
        } else if (diff) {
          // The same slip can span a weekend more or less at n than at p: it stays with the slip.
          const x = [...shares].reverse().find(y => Math.sign(y.days) === Math.sign(slip) && Math.sign(y.days + diff) === Math.sign(slip))
          if (x) resize(x, x.days + diff)
        }
        float = Math.max(0, was - held)
        reached = held + slip
        passOn(slip > 0 ? Math.max(0, slip - float) : Math.min(0, Math.max(slip, Math.max(reached, withLaterPredecessors(n, place, counted)) - was + float)), n)
      }
    }
    const merge = Math.max(reached, withLaterPredecessors(n, place, counted))
    if (merge < was && merge - was < total()) recover(merge - was - total(), n, at, counted)
    let to = was + total()
    added.forEach((k, j) => {
      const c = steps[k], a = L.get(c)!, link = j === added.length - 1 ? drivingLink(k) : null
      const t = Math.max(to, place([gate(link ?? { p: c, s: n, type: 'FS', lag: 0 }, L)]))
      add(c, t - to, workDaysBetween(fromDayNumber(to), fromDayNumber(t), L.calendar(a)), t, L.calendar(a), c)
      to = t
    })
    added = []
    const c = L.calendar(L.get(n)!)
    add(n, now - to, workDaysBetween(fromDayNumber(to), fromDayNumber(now), c), now, c, n)
    last = i
  })
  // Added activities after the last matched one (no finish milestone in both updates).
  let to: number | null = last == null ? null : dayOf(L.get(steps[last]), 'finish')
  for (const k of added) {
    const a = L.get(steps[k])!, t = dayOf(a, 'finish')!
    if (to != null) add(steps[k], t - to, workDaysBetween(fromDayNumber(to), fromDayNumber(t), L.calendar(a)), t, L.calendar(a), steps[k])
    to = t
  }
  return shares.map(({ code, days, workDays, absorbed, at }) => ({ code, days, workDays, absorbed, at }))
}
