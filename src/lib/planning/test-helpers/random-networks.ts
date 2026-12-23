// Random calendars and networks for the CPM property tests (seeded, so a failure can be replayed).
import type { ConstraintType, CpmActivity, CpmInput, CpmLink, LagCalendar, WorkCalendar } from '../types'

export function rng(seed: number) {
  let a = seed >>> 0
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)], chance: (p: number) => next() < p }
}

const P = (from: string, to: string) => ({ from, to })
export const CALENDARS: WorkCalendar[] = [
  { id: '5x8', name: '5x8', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: ['2026-03-17'], workTimes: [P('08:00', '12:00'), P('13:00', '17:00')] },
  { id: '4x10', name: '4x10 shown as 8', workDays: [1, 2, 3, 4], hoursPerDay: 8, holidays: [], workTimes: [P('06:00', '16:30')] },
  { id: '24x7', name: '24x7 shown as 8', workDays: [0, 1, 2, 3, 4, 5, 6], hoursPerDay: 8, holidays: [], workTimes: [P('00:00', '24:00')] },
  {
    id: 'short', name: 'Short Friday', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [], workTimes: [P('07:00', '16:00')],
    dayTimes: [[], [P('07:00', '16:00')], [P('07:00', '16:00')], [P('07:00', '16:00')], [P('07:00', '16:00')], [P('07:00', '11:00')], []],
    extraWorkDays: ['2026-03-14'], exceptions: [{ date: '2026-03-14', times: [P('09:00', '12:15')] }, { date: '2026-03-18', times: [P('07:00', '09:30')] }],
  },
]
const TYPES = ['FS', 'FS', 'FS', 'SS', 'FF', 'SF'] as const
const LAG_CALENDARS: LagCalendar[] = ['predecessor', 'successor', 'project', '24h']
const stamp = (r: ReturnType<typeof rng>, lo = 2, hi = 24) => `2026-03-${String(r.int(lo, hi)).padStart(2, '0')}T${r.pick(['00:00', '07:00', '08:00', '10:17', '12:30', '16:00', '17:00', '21:45'])}`

export function network(seed: number, o: { constraints?: boolean; progress?: boolean; leads?: boolean; oneCalendar?: boolean } = {}): CpmInput {
  const r = rng(seed)
  const n = r.int(3, 8)
  const activities: CpmActivity[] = []
  for (let i = 0; i < n; i++) {
    const milestone = r.chance(0.18)
    const minutes = r.pick([60, 180, 240, 480, 600, 960, 1200, 37, 1]) * r.pick([1, 1, 2])
    const a: CpmActivity = {
      id: `a${i}`, code: `A${i}`, name: `A${i}`, type: milestone ? 'milestone' : 'task', duration: milestone ? 0 : 1, durationMinutes: milestone ? 0 : minutes,
      calendarId: o.oneCalendar ? '5x8' : r.pick(CALENDARS).id, ...(milestone ? { milestoneKind: r.pick(['start', 'finish'] as const) } : {}),
    }
    if (o.progress && !milestone && i < 3 && r.chance(0.6)) {
      const at = `2026-03-0${r.int(2, 5)}T${r.pick(['08:00', '09:30', '13:00'])}`
      Object.assign(a, { actualStart: at.slice(0, 10), actualStartAt: at, remainingMinutes: Math.max(1, Math.floor(minutes / 2)), ...(r.chance(0.25) ? { resumeDate: stamp(r, 9, 13) } : {}) })
    }
    if (o.constraints && r.chance(0.35)) {
      const k = (types: ConstraintType[]) => { const at = stamp(r); return { type: r.pick(types), date: at.slice(0, 10), at } }
      if (r.chance(0.4)) { a.constraint = k(['SNET', 'FNET']); a.constraint2 = k(['FNLT', 'SNLT']) } else a.constraint = k(['SNET', 'SNLT', 'FNET', 'FNLT', 'SO', 'FO'])
      if (r.chance(0.2)) a.externalEarlyStart = stamp(r)
      if (r.chance(0.2)) a.externalLateFinish = stamp(r, 12, 28)
    }
    activities.push(a)
  }
  const links: CpmLink[] = []
  for (let i = 1; i < n; i++) for (let j = 0; j < i; j++) if (r.chance(j === i - 1 ? 0.6 : 0.2)) {
    const m = r.chance(0.45) ? 0 : r.pick([30, 240, 480, 960, 77]) * (o.leads !== false && r.chance(0.4) ? -1 : 1)
    links.push({ from: `a${j}`, to: `a${i}`, type: r.pick(TYPES), lag: 0, lagMinutes: m })
  }
  return {
    timeUnit: 'minute', projectStart: '2026-03-02T08:00', dataDate: o.progress ? `2026-03-06T${r.pick(['08:00', '17:00', '00:00'])}` : '2026-03-02T08:00',
    activities, links, calendars: CALENDARS, defaultCalendarId: '5x8', lagCalendar: r.pick(LAG_CALENDARS), progressMode: r.chance(0.5) ? 'retained' : 'override',
    ...(o.constraints && r.chance(0.3) ? { mustFinishBy: stamp(r, 10, 28) } : {}),
  }
}
