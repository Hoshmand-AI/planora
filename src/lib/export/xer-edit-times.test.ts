// Dates typed in RunF9 have no time of day. The calculation takes them for the start or the end of that day's
// work, so the XER must say the same time: edit, export, import again and recalculate gives the same dates.
import { describe, expect, it } from 'vitest'
import { ALWAYS, clndr, FIVE, NIGHT, NINES, TEN, xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { parseXER, readXerTables } from '@/lib/parsers/xer-parser'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { runCpm } from '@/lib/planning/cpm'
import { network, rng } from '@/lib/planning/test-helpers/random-networks'
import { CONSTRAINT_TYPES, type CpmInput, type GeneratedSchedule, type LinkType } from '@/lib/planning/types'
import { applyScheduleEdits, type ScheduleEditChange } from '@/lib/planning/uploaded-edits'
import { exportXer, exportXerFromOriginal, xerEditsFrom, xerUpdatesFrom } from './xer'

type Row = Record<string, string | number>
type Change = (id: (code: string) => string) => ScheduleEditChange
const file = (calendar: Row, a: Row = {}, start = '2026-01-12 00:00') => xerOf({
  CALENDAR: [{ ...calendar, default_flag: 'Y' }],
  PROJECT: [{ proj_id: 1, proj_short_name: 'P1', clndr_id: calendar.clndr_id, plan_start_date: start, last_recalc_date: start }],
  TASK: ['A', 'B'].map((c, i) => ({ task_id: 10 + i, proj_id: 1, clndr_id: calendar.clndr_id, task_code: c, task_name: c, task_type: 'TT_Task', status_code: 'TK_NotStart', target_drtn_hr_cnt: 20, remain_drtn_hr_cnt: 20, act_start_date: '', act_end_date: '', cstr_type: '', cstr_date: '', ...(c === 'A' ? a : {}) })),
  TASKPRED: [{ task_pred_id: 1, task_id: 11, pred_task_id: 10, proj_id: 1, pred_proj_id: 1, pred_type: 'PR_FS', lag_hr_cnt: 0 }],
})
function roundTrip(text: string, changes: Change[]) {
  const p = parseXER(text, 's'), id = (c: string) => p.activities.find(a => a.activityId === c)!.id
  const mode = p.progressMode ?? 'retained'
  const e = applyScheduleEdits(p.activities, p.relationships, changes.map((c, i) => ({ id: `e${i}`, change: c(id), reason: 'Test', by: 'u', at: '' })))
  const done = completeSchedule({ ...p, activities: e.activities, relationships: e.relationships, progressMode: mode })
  const out = exportXerFromOriginal(text, xerUpdatesFrom(done.activities, done.cpm!), { edits: xerEditsFrom(done.activities, e.applied), forecastFinish: done.projectFinish, lagCalendar: p.options?.lagCalendar ?? null })
  const q = parseXER(out, 's2'), again = completeSchedule({ ...q, progressMode: mode })
  const times = (r: typeof done) => Object.fromEntries(r.activities.map(a => { const t = r.cpm!.times[a.id]; return [a.activityId, [t.earlyStartAt, t.earlyFinishAt, t.lateStartAt, t.lateFinishAt, t.totalFloatMinutes, t.freeFloatMinutes]] }))
  return { edited: times(done), imported: times(again), preds: readXerTables(out)['TASKPRED'].map(l => `${l['task_pred_id']} ${l['pred_type']} ${l['lag_hr_cnt']}`), task: readXerTables(out)['TASK'].find(t => t['task_code'] === 'A')! }
}
const constraint = (type: (typeof CONSTRAINT_TYPES)[number], date: string): Change => id => ({ kind: 'constraint', activityId: id('A'), constraint: { type, date } })
const progress = (actualStart: string, actualFinish: string | null): Change => id => ({ kind: 'progress', activityId: id('A'), actualStart, actualFinish })

describe('an edited date in the original XER', () => {
  it.each([
    ['a Friday that ends at 11:00', NINES, 'FNET', '2026-01-16', '2026-01-16 11:00'],
    ['a night shift that works from midnight', NIGHT, 'SO', '2026-01-14', '2026-01-14 00:00'],
    ['a night shift that works until midnight', NIGHT, 'FNLT', '2026-01-14', '2026-01-15 00:00'],
    ['a day worked around the clock', ALWAYS, 'FNET', '2026-01-17', '2026-01-18 00:00'],
    ['a day off', TEN, 'SNET', '2026-01-17', '2026-01-17 00:00'],
    ['a changed day', { ...FIVE, clndr_data: clndr(['', ...Array(5).fill('08:00-12:00 13:00-17:00'), ''], { 46037: '10:00-14:00' }) }, 'FNET', '2026-01-15', '2026-01-15 14:00'],
  ] as const)('%s', (_, calendar, type, date, written) => {
    const r = roundTrip(file(calendar), [constraint(type, date)])
    expect(r.task['cstr_date']).toBe(written)
    expect(r.imported).toEqual(r.edited)
  })
  it('the dates the two reported cases move to', () => {
    expect(roundTrip(file(NINES), [constraint('FNET', '2026-01-16')]).imported.A[1]).toBe('2026-01-16T11:00')
    expect(roundTrip(file(NIGHT), [constraint('SO', '2026-01-14')]).imported.A[0]).toBe('2026-01-14T00:00')
  })
  it('a milestone is one moment: a finish date on a start milestone is the start of the day', () => {
    const start = { task_type: 'TT_Mile', target_drtn_hr_cnt: 0, remain_drtn_hr_cnt: 0 }
    for (const [type, at] of [['TT_Mile', '07:00'], ['TT_FinMile', '11:00']]) for (const k of ['FNET', 'SNET'] as const) {
      const r = roundTrip(file(NINES, { ...start, task_type: type }), [constraint(k, '2026-01-16')])
      expect(r.task['cstr_date']).toBe(`2026-01-16 ${at}`)
      expect(r.imported).toEqual(r.edited)
    }
  })
  it('reported actual dates', () => {
    const r = roundTrip(file(NINES), [progress('2026-01-14', '2026-01-16')])
    expect([r.task['act_start_date'], r.task['act_end_date']]).toEqual(['2026-01-14 07:00', '2026-01-16 11:00'])
    expect(r.imported).toEqual(r.edited)
    const begun = roundTrip(file(NINES, { status_code: 'TK_Active', act_start_date: '2026-01-13 09:15' }), [progress('2026-01-13', '2026-01-16')])
    expect(begun.task['act_start_date']).toBe('2026-01-13 09:15')
    expect(begun.imported).toEqual(begun.edited)
  })
})

describe('a link edit in a pair tied SS + FF', () => {
  const pair = (ssHours: number, ffHours: number) => {
    const base = file(FIVE, { target_drtn_hr_cnt: 80, remain_drtn_hr_cnt: 80 }).replace('\t11\t10\t1\t1\tPR_FS\t0', `\t11\t10\t1\t1\tPR_SS\t${ssHours}`)
    return base.replace('%E', `%R\t2\t11\t10\t1\t1\tPR_FF\t${ffHours}\r\n%E`)
  }
  const set = (type: LinkType, lag: number, fromType?: LinkType): Change => id => ({ kind: 'link_set', predecessorId: id('A'), successorId: id('B'), type, lag, ...(fromType ? { fromType } : {}) })
  const remove = (type?: LinkType): Change => id => ({ kind: 'link_remove', predecessorId: id('A'), successorId: id('B'), ...(type ? { type } : {}) })
  it.each<[string, Change[], string[]]>([
    ['the FF named as the one to change', [set('FF', 0, 'FF')], ['1 PR_SS 40', '2 PR_FF 0']],
    ['the FF found by its type', [set('FF', 1)], ['1 PR_SS 40', '2 PR_FF 8']],
    ['the FF turned into an FS, its lag kept', [set('FS', 2, 'FF')], ['1 PR_SS 40', '2 PR_FS 16']],
    ['no type matches: the first', [set('SF', 0)], ['1 PR_SF 0', '2 PR_FF 16']],
    ['the FF removed', [remove('FF')], ['1 PR_SS 40']],
    ['no type named: the first removed', [remove()], ['2 PR_FF 16']],
    ['a later edit goes by the type the row has by then', [set('FS', 0, 'SS'), set('FS', 1), remove('FF')], ['1 PR_FS 8']],
    ['both removed, then a new one', [remove('FF'), remove('SS'), set('FS', 1)], ['3 PR_FS 8']],
  ])('%s', (_, changes, rows) => {
    const t = roundTrip(pair(40, 16), changes)
    expect(t.preds).toEqual(rows)
    expect(t.imported).toEqual(t.edited)
  })
  it('a lag that was not edited keeps its hours, although RunF9 shows it in rounded days', () => {
    // 1 h 40 min is shown as 0.21 days, which would be 1 h 41 min.
    const t = roundTrip(pair(40, 1.6667), [set('FS', 0.21, 'FF')])
    expect(t.preds).toEqual(['1 PR_SS 40', '2 PR_FS 1.6667'])
    expect(t.imported).toEqual(t.edited)
  })
})

const why = { summary: '', sources: [], confidence: 'low' as const }
const planOf = (input: CpmInput): GeneratedSchedule => ({
  generatedAt: '2026-03-02', projectStart: input.projectStart.slice(0, 10), dataDate: input.dataDate!.slice(0, 10), mustFinishBy: input.mustFinishBy?.slice(0, 10), progressMode: input.progressMode,
  calendars: input.calendars, defaultCalendarId: input.defaultCalendarId!, assumptions: [],
  options: { timeUnit: 'minute', lagCalendar: input.lagCalendar, projectStartAt: input.projectStart, dataDateAt: input.dataDate, mustFinishByAt: input.mustFinishBy },
  activities: input.activities.map(a => ({ ...a, category: 'other', phase: 'sitework', rationale: why, baselineStart: null })), links: input.links.map((l, i) => ({ ...l, id: `l${i}`, rationale: why })),
})

const LINKS: readonly LinkType[] = ['FS', 'SS', 'FF', 'SF']

it('random networks with random edits come back with the same dates and float', () => {
  for (let seed = 1; seed <= Number(process.env.CPM_SEEDS ?? 150); seed++) {
    const r = rng(seed * 7919), input = network(seed * 104_729, { constraints: r.chance(0.5), progress: r.chance(0.5) })
    if (!input.links.length) continue
    // P6 lets two activities be tied more than once: SS + FF is common.
    for (const l of [...input.links]) if (r.chance(0.3)) input.links.push({ ...l, type: r.pick(LINKS.filter(t => t !== l.type)), lagMinutes: r.pick([0, 100, 480]) })
    const g = planOf(input)
    const text = exportXer(g, 'P', { progressMode: input.progressMode })
    const day = (lo: number, hi: number) => `2026-03-${String(r.int(lo, hi)).padStart(2, '0')}`
    const changes = input.activities.filter(() => r.chance(0.6)).map((a): Change => {
      if (r.chance(0.25) && !a.actualStart) { const s = day(2, 4); return id => ({ kind: 'progress', activityId: id(a.code), actualStart: s, actualFinish: day(4, 6) }) }
      const k = r.chance(0.15) ? null : { type: r.pick(CONSTRAINT_TYPES), date: day(5, 27) }
      return id => ({ kind: 'constraint', activityId: id(a.code), constraint: k })
    })
    // Links changed, removed or added, always from an earlier activity to a later one so no loop is made.
    const linkEdits = Array.from({ length: r.int(0, 4) }, (): Change => {
      const to = r.int(1, input.activities.length - 1), from = r.int(0, to - 1), tied = r.chance(0.8) ? r.pick(input.links) : { from: `a${from}`, to: `a${to}`, type: 'FS' as const }
      const code = (x: string) => input.activities.find(a => a.id === x)!.code, type = r.pick([tied.type, r.pick(LINKS)]), named = r.chance(0.5)
      // The first pair stays tied: a schedule without any relationship is not calculated or exported.
      const lag = r.pick([0, 0.21, 0.5, 1, -1.25]), removes = r.chance(0.4) && !(tied.from === input.links[0].from && tied.to === input.links[0].to)
      return id => {
        const ends = { predecessorId: id(code(tied.from)), successorId: id(code(tied.to)) }
        return removes ? { kind: 'link_remove', ...ends, ...(named ? { type } : {}) } : { kind: 'link_set', ...ends, type, lag, ...(named ? { fromType: tied.type } : {}) }
      }
    })
    const t = roundTrip(text, [...changes, ...linkEdits])
    expect(t.imported, `seed ${seed}`).toEqual(t.edited)
  }
}, 60_000)

it('the rebuilt XER writes constraint dates without a time at the same moment too', () => {
  for (let seed = 1; seed <= Number(process.env.CPM_SEEDS ?? 100); seed++) {
    const net = network(seed * 15_485_863, { constraints: true })
    if (!net.links.length) continue
    const bare = (k: (typeof net.activities)[number]['constraint']) => (k ? { type: k.type, date: k.date } : undefined)
    const input = { ...net, activities: net.activities.map(a => ({ ...a, constraint: bare(a.constraint), constraint2: bare(a.constraint2) })) }
    const cpm = runCpm(input), g = planOf(input)
    const p = parseXER(exportXer({ ...g, cpm }, 'P', { progressMode: input.progressMode }), 's')
    const again = completeSchedule({ ...p, progressMode: input.progressMode }).cpm!
    const pick = (t: (typeof cpm.times)[string]) => [t.earlyStartAt, t.earlyFinishAt, t.lateStartAt, t.lateFinishAt]
    expect(Object.fromEntries(p.activities.filter(a => a.activityType !== 'summary').map(a => [a.activityId, pick(again.times[a.id])])), `seed ${seed}`)
      .toEqual(Object.fromEntries(input.activities.map(a => [a.code, pick(cpm.times[a.id])])))
  }
}, 60_000)
