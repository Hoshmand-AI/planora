// What total and free float promise, tested directly on random networks in both time units:
//   - with no constraint and no required finish, nothing has negative float;
//   - delaying an activity by its total float does not move the project finish; one unit more does;
//   - delaying it by its free float moves no other activity; one unit more moves a successor or the finish.
// The delay is applied as an outside date the start must wait for. Fixed seed.
import { describe, expect, it } from 'vitest'
import { runCpm } from './cpm'
import { addWorkDays } from './calendar'
import { compileMinuteCalendar, instantText, timedInstant } from './minute-calendar'
import { CALENDARS, rng } from './test-helpers/random-networks'
import type { CpmActivity, CpmInput, CpmLink, CpmResult } from './types'

const START = '2026-03-02'
function tasks(seed: number, minute: boolean): CpmInput {
  const r = rng(seed), n = r.int(4, 14), one = seed % 3 === 0
  const activities: CpmActivity[] = [], links: CpmLink[] = []
  for (let i = 0; i < n; i++) {
    activities.push({ id: `a${i}`, code: `A${i}`, name: `A${i}`, type: 'task', duration: r.int(1, 9), calendarId: one ? '5x8' : r.pick(CALENDARS).id, ...(minute ? { durationMinutes: r.int(1, 1500) } : {}) })
    for (let j = 0; j < i; j++) if (r.chance(j === i - 1 ? 0.6 : 0.15)) {
      const lag = r.chance(0.4) ? 0 : r.int(-4, 6)
      links.push({ from: `a${j}`, to: `a${i}`, type: r.pick(['FS', 'FS', 'SS', 'FF', 'SF'] as const), lag, ...(minute ? { lagMinutes: lag * r.pick([60, 97, 480]) } : {}) })
    }
  }
  return { projectStart: START, activities, links, calendars: CALENDARS, defaultCalendarId: '5x8', timeUnit: minute ? 'minute' : 'day', lagCalendar: one ? 'predecessor' : r.pick(['predecessor', 'successor', 'project', '24h'] as const) }
}

const finishOf = (r: CpmResult, minute: boolean) => Object.values(r.times).map(t => (minute ? t.earlyFinishAt! : t.earlyFinish)).sort().pop()!
const datesOf = (r: CpmResult, minute: boolean, except: string) => Object.entries(r.times).filter(([id]) => id !== except).map(([id, t]) => `${id} ${minute ? `${t.earlyStartAt} ${t.earlyFinishAt}` : `${t.earlyStart} ${t.earlyFinish}`}`)

describe.each([['whole days', false], ['minutes', true]] as const)('float in %s', (_, minute) => {
  it('is exactly the delay an activity can take', () => {
    for (let seed = 1; seed <= Number(process.env.CPM_SEEDS ?? 150); seed++) {
      const input = tasks(seed * 104729, minute)
      const base = runCpm(input), finish = finishOf(base, minute)
      const delayed = (id: string, by: number) => {
        const t = base.times[id], cal = CALENDARS.find(c => c.id === input.activities.find(a => a.id === id)!.calendarId)!
        const externalEarlyStart = minute ? instantText(compileMinuteCalendar(cal).add(timedInstant(t.earlyStartAt)!, by)) : addWorkDays(t.earlyStart, by, cal)
        return runCpm({ ...input, activities: input.activities.map(a => (a.id === id ? { ...a, externalEarlyStart } : a)) })
      }
      for (const a of input.activities) {
        const t = base.times[a.id], say = `seed ${seed}, ${a.id}`
        const tf = minute ? t.totalFloatMinutes! : t.totalFloat, ff = minute ? t.freeFloatMinutes! : t.freeFloat
        expect(tf, say).toBeGreaterThanOrEqual(0)
        expect(ff, say).toBeLessThanOrEqual(tf)
        expect(finishOf(delayed(a.id, tf), minute), `${say} delayed by its total float ${tf}`).toBe(finish)
        expect(finishOf(delayed(a.id, tf + 1), minute) > finish, `${say} delayed by ${tf} + 1`).toBe(true)
        expect(datesOf(delayed(a.id, ff), minute, a.id), `${say} delayed by its free float ${ff}`).toEqual(datesOf(base, minute, a.id))
        const more = delayed(a.id, ff + 1)
        expect(finishOf(more, minute) > finish || datesOf(more, minute, a.id).join() !== datesOf(base, minute, a.id).join(), `${say} delayed by ${ff} + 1`).toBe(true)
      }
      // Something always drives the finish. On one calendar everything on a driving path has no float (calendars that
      // work at different times can leave some on it, in P6 too).
      const set = base.longestPathSet ?? base.longestPath
      expect(input.activities.some(a => base.times[a.id].critical), `seed ${seed}`).toBe(true)
      expect(set.length, `seed ${seed}`).toBeGreaterThan(0)
      if (seed * 104729 % 3 === 0) for (const id of set) expect(base.times[id].critical, `seed ${seed}: ${id} is on a driving path`).toBe(true)
    }
  }, 60_000)
})
