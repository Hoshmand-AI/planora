import { describe, it, expect } from 'vitest'
import { parseXER } from '@/lib/parsers/xer-parser'
import { completeSchedule } from './complete-schedule'
import { dataCenterSample, dataCenterSeries } from './sample-datacenter'
import { DC_SAMPLE_FILES, DC_SAMPLE_KEY, isSampleKey, uploadsUsed } from './sample-key'
import { analyzableFromDb } from './service'
import type { Schedule } from '@/lib/db'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { applyBaseline, assessFileTargets, baselineFromUpload, resolveBaseline, type ResolvedBaseline } from '@/lib/analysis/baseline'
import { compareSchedules } from '@/lib/analysis/compare'
import { analyzeWindows } from '@/lib/analysis/windows'
import { parseDelayEventFields, validateFragnet } from '@/lib/analysis/tia'
import { runDcma } from '@/lib/analysis/dcma'
import { extractSignals } from '@/lib/analysis/correspondence'
import { missingScope } from '@/lib/analysis/daily-brief'
import { xerCostData } from '@/lib/parsers/costs'
import { readXerTables } from '@/lib/parsers/xer-parser'
import { xerResourceData } from '@/lib/parsers/resources'

describe('data center sample', () => {
  const s = dataCenterSample('2026-11-10')
  const p = parseXER(s.xer, 'dc')

  it('is a valid P6 file updated today, with logic on every activity', () => {
    expect(p.dataDate?.slice(0, 10)).toBe('2026-11-10')
    expect(p.activities.length).toBeGreaterThan(40)
    expect(p.relationships.length).toBeGreaterThan(50)
    expect(p.warnings.filter(w => /unknown|dangling|missing predecessor/i.test(w))).toEqual([])
    const linked = new Set(p.relationships.flatMap(r => [r.predecessorId, r.successorId]))
    expect(p.activities.every(a => linked.has(a.id))).toBe(true)
  })

  it('recalculates to a ready-for-service date later than the contract date, driven by the switchgear', () => {
    const done = completeSchedule({ activities: p.activities, relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, dataDate: p.dataDate, mustFinishBy: p.mustFinishBy ?? null, progressMode: 'retained', projectFinish: null })
    const rfs = done.activities.find(a => a.activityId === 'T8010')!
    expect(rfs.earlyFinish!.slice(0, 10) > s.requiredDate).toBe(true)
    const path = done.cpm!.longestPath.map(id => done.activities.find(a => a.id === id)!.activityId)
    expect(path).toContain('P1030')
    expect(path).toContain('E4020')
  })

  it('its correspondence yields signals tied to activities, and it names the data center systems', () => {
    const acts = p.activities.map(a => ({ id: a.id, code: a.activityId, name: a.name, open: a.status !== 'complete' }))
    const sig = extractSignals(s.documents.map((d, i) => ({ documentId: `d${i}`, title: d.title, docType: d.docType, citation: '', text: d.text })), acts)
    expect(sig.some(x => x.kind === 'delay' && x.days === 15 && /switchgear/i.test(x.activity?.name ?? ''))).toBe(true)
    expect(sig.length).toBeGreaterThanOrEqual(4)
    expect(missingScope(p.activities, 'data_center').length).toBeLessThanOrEqual(2)
  })

  it('is the same for the same day and moves with the day', () => {
    expect(dataCenterSample('2026-11-10').xer).toBe(s.xer)
    expect(dataCenterSample('2026-11-14').dataDate).toBe('2026-11-13') // Saturday → the Friday before
  })

  it('carries crews and costs, so resource loading and earned value have data', () => {
    const costs = xerCostData(s.xer)
    expect(costs).not.toBeNull()
    expect(JSON.stringify(costs)).toMatch(/USD|\$/)
    const res = xerResourceData(readXerTables(s.xer), new Map(p.activities.map(a => [a.sourceId!, a])), p.dataDate)
    expect(res).not.toBeNull()
    expect(JSON.stringify(res)).toContain('Electricians')
  })
})

/** The four uploads as RunF9 reads them: parsed, recalculated and measured against the Baseline upload. */
function loadSeries(day: string) {
  let base: ResolvedBaseline | null = null
  return dataCenterSeries(day).map((f, i) => {
    const p = parseXER(f.xer, `s${i}`)
    const done = completeSchedule({ activities: p.activities, relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, dataDate: p.dataDate, mustFinishBy: p.mustFinishBy ?? null, progressMode: p.progressMode ?? 'retained', projectFinish: p.projectFinish })
    const schedule = { id: `s${i}`, name: p.projectName, version: f.version, dataDate: p.dataDate, projectStart: p.projectStart, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectKey: p.projectKey } as unknown as Schedule
    if (i === 0) base = baselineFromUpload(schedule, done.activities, { seriesIndex: 0, designated: false })
    const baseline = resolveBaseline({ activities: done.activities, seriesBaseline: i ? base : null, meta: { embedded: null, fileTargets: assessFileTargets(p.activities) } })
    const activities = applyBaseline(done.activities, baseline)
    const analysis = analyzeSchedule({ activities, links: p.relationships.map(r => ({ from: r.predecessorId, to: r.successorId })), cpm: done.cpm, reportedFinish: p.projectFinish, mustFinishBy: p.mustFinishBy ?? null, fileValues: done.fileValues, today: f.dataDate, dataDate: p.dataDate, baseline, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId })
    return { file: f, parsed: p, schedule: { ...schedule, projectFinish: analysis.forecastFinish, forecastFinish: analysis.forecastFinish, analysis }, activities, relationships: p.relationships, analysis }
  })
}

describe('data center sample: the baseline and three updates', () => {
  const ups = loadSeries('2026-12-23')
  const code = (u: (typeof ups)[number], c: string) => u.activities.find(a => a.activityId === c)!

  it('is one project: baseline first, then monthly updates, the last one dated today', () => {
    expect(ups.map(u => u.file.version)).toEqual(['Baseline', 'Update 1', 'Update 2', 'Update 3'])
    expect(new Set(ups.map(u => (u.parsed.projectKey || u.parsed.projectName).toLowerCase()))).toEqual(new Set([DC_SAMPLE_KEY]))
    expect(isSampleKey(ups[0].parsed.projectKey || ups[0].parsed.projectName)).toBe(true)
    expect(isSampleKey('dc60')).toBe(false)
    const dates = ups.map(u => u.parsed.dataDate!.slice(0, 10))
    expect([...dates].sort()).toEqual(dates)
    expect(dates[3]).toBe('2026-12-23')
    for (const [a, b] of [[1, 2], [2, 3]]) {
      const gap = (Date.parse(dates[b]) - Date.parse(dates[a])) / 86_400_000
      expect(gap).toBeGreaterThanOrEqual(26); expect(gap).toBeLessThanOrEqual(35)
    }
  })

  it('holds the dates and float P6 would: RunF9 recalculates to the same values on any day of the year', () => {
    for (const day of ['2026-01-02', '2026-03-18', '2026-05-25', '2026-07-04', '2026-09-08', '2026-11-27', '2026-12-23', '2027-02-13']) {
      for (const u of loadSeries(day)) {
        const file = new Map(u.parsed.activities.map(a => [a.activityId, a]))
        expect(u.analysis.forecastFinish, `${day} ${u.file.version}`).toBe(u.parsed.projectFinish)
        for (const a of u.activities.filter(x => x.status !== 'complete')) {
          const f = file.get(a.activityId)!
          expect([a.activityId, a.earlyFinish, a.lateStart, a.lateFinish, a.totalFloat], `${day} ${u.file.version}`).toEqual([a.activityId, f.earlyFinish, f.lateStart, f.lateFinish, f.totalFloat])
        }
      }
    }
  })

  it('never rewrites history: an actual date is the same in every later update, and work follows its logic', () => {
    for (let i = 1; i < ups.length; i++) {
      for (const a of ups[i - 1].activities) {
        const b = code(ups[i], a.activityId)
        if (a.actualStart) expect(b.actualStart, a.activityId).toBe(a.actualStart)
        if (a.actualFinish) expect(b.actualFinish, a.activityId).toBe(a.actualFinish)
      }
      const byId = new Map(ups[i].activities.map(a => [a.id, a]))
      for (const r of ups[i].relationships.filter(x => x.type === 'FS')) {
        const p = byId.get(r.predecessorId)!, s = byId.get(r.successorId)!
        if (s.actualStart) expect(p.actualFinish && p.actualFinish <= s.actualStart, `${p.activityId} before ${s.activityId}`).toBeTruthy()
      }
      for (const a of ups[i].activities) for (const d of [a.actualStart, a.actualFinish]) if (d) expect(d.slice(0, 10) < ups[i].parsed.dataDate!.slice(0, 10)).toBe(true)
    }
  })

  it('compares: the slip has causes a scheduler can follow', () => {
    const cmp = (i: number) => compareSchedules(ups[i - 1], ups[i])
    const one = cmp(1), two = cmp(2), three = cmp(3)
    expect(one.logicAdded.map(l => `${l.pred}>${l.succ}`)).toEqual(['S2040>T8030'])
    expect([one.added.length, two.added.length, two.logicAdded.length]).toEqual([0, 0, 0])
    expect(two.changes.filter(c => c.field === 'duration').map(c => c.code)).toEqual(['E4060'])
    expect(three.added.map(a => a.code).sort()).toEqual(['P1035', 'S2035'])
    for (const c of [one, two, three]) expect(c.finishMovement).toBeGreaterThan(0)
  })

  it('windows: the critical path moves from the transformers to the switchgear, and the parts add up', () => {
    const w = analyzeWindows(ups)
    expect(w.windows.map(x => x.logicPath.after[0])).toEqual(['P1020', 'P1030', 'P1030'])
    for (const x of w.windows) {
      expect(x.movement).toBeGreaterThan(0)
      expect(x.attribution!.progress + x.attribution!.addedDeleted + x.attribution!.revisions.total).toBe(x.movement)
      expect(x.unattributed).toBe(0)
    }
    expect(w.windows[1].attribution!.revisions.durations).toBeLessThan(0) // the second feeder crew
    expect(w.windows[2].attribution!.addedDeleted).toBeGreaterThan(0) // the breaker retest
    expect(w.windows[2].attribution!.revisions.logic).toBeLessThan(0) // overlapped commissioning
    expect(w.trend.map(t => t.finishFloat)).toEqual([...w.trend.map(t => t.finishFloat)].sort((a, b) => b! - a!))
  })

  it('its delay event runs on the last update and moves the contract milestone', () => {
    const u = ups[3], ev = dataCenterSample('2026-12-23').delayEvent
    const parsed = parseDelayEventFields(ev, false)
    if ('error' in parsed) throw new Error(parsed.error)
    const net = { scheduleId: 's3', scheduleName: 'x', version: 'Update 3', activities: u.activities, relationships: u.relationships, calendars: u.parsed.calendars, defaultCalendarId: u.parsed.defaultCalendarId, projectStart: u.parsed.projectStart, dataDate: u.parsed.dataDate, mustFinishBy: u.parsed.mustFinishBy ?? null, progressMode: 'retained' as const }
    expect(validateFragnet(parsed.fields.fragnet!, net).errors).toEqual([])
  })

  it('is free of the upload limit for as many files as it has, and no more', () => {
    expect(ups).toHaveLength(DC_SAMPLE_FILES)
    expect(uploadsUsed({ own: 3, sample: DC_SAMPLE_FILES })).toBe(3)
    expect(uploadsUsed({ own: 3, sample: DC_SAMPLE_FILES + 5 })).toBe(8)
    expect(uploadsUsed({ own: 0, sample: 1 })).toBe(0)
  })

  it('costs what a 60 MW data center costs, about ten million dollars a megawatt', () => {
    const t = readXerTables(ups[0].file.xer)
    const budget = t['TASKRSRC'].reduce((n, r) => n + Number(r['target_cost']), 0)
    expect(budget / 60e6).toBeGreaterThan(8); expect(budget / 60e6).toBeLessThan(13)
  })

  it('DCMA reads like a real job: a sound baseline, then a late one that fails on delay, not on broken logic', () => {
    const reports = ups.map(u => runDcma(analyzableFromDb(u.schedule, u.activities, u.relationships)))
    const failed = (i: number) => reports[i].checks.filter(c => c.result === 'fail').map(c => c.id)
    expect(failed(0)).toEqual([6, 8]) // long procurement activities and early float: what a reviewer would ask about
    expect(failed(3)).toEqual(expect.arrayContaining([7, 11, 13, 14]))
    for (const r of reports) for (const id of [1, 2, 3, 4, 5, 9, 12]) expect(r.checks.find(c => c.id === id)!.result, `check ${id}`).toBe('pass')
  })
})
