import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { parseXER } from '@/lib/parsers/xer-parser'
import { makeActivity } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { applyScheduleEdits, validateEditChange, type ScheduleEdit } from '@/lib/planning/uploaded-edits'
import { buildDailyBrief, missingScope, pathSettingFinish, previousWorkday, type DailyBriefInput, type RegisterItem } from './daily-brief'
import { analyzeSchedule } from './schedule-analysis'
import { extractSignals } from './correspondence'
import { parseRegisterFields } from '@/lib/server/register'
import { exportXerFromOriginal, xerEditsFrom } from '@/lib/export/xer'
import { projectWatch } from './project-watch'
import { schedulePercentComplete } from './progress'

const xer = fs.readFileSync(path.join(__dirname, '../parsers/__fixtures__/sample.xer'), 'latin1')
const p = parseXER(xer, 's1')
const done = completeSchedule({ activities: p.activities, relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, dataDate: p.dataDate, mustFinishBy: p.mustFinishBy ?? null, progressMode: 'retained', projectFinish: null })
const acts = done.activities
const finish = acts.map(a => a.earlyFinish ?? '').sort().pop()!.slice(0, 10)

const input = (over: Partial<DailyBriefInput> = {}): DailyBriefInput => ({
  today: p.dataDate!.slice(0, 10), dataDate: p.dataDate, activities: acts, relationships: p.relationships, forecastFinish: finish,
  required: null, milestoneForecast: finish, drivingPathIds: done.cpm?.longestPath ?? [], register: [], signals: [], changes: [], whatIfs: [],
  logic: { looseEnds: 0, outOfSequence: [], proposals: [] }, missingScope: [], ...over,
})
const item = (o: Partial<RegisterItem>): RegisterItem => ({ id: 'i1', kind: 'risk', title: 'Switchgear delivery slips', detail: null, status: 'open', owner: null, dueDate: null, impactDays: null, activityCodes: [], sourceDocumentId: null, sourceQuote: null, createdByName: 'Ana', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null, ...o } as RegisterItem)

describe('daily brief', () => {
  it('previous work day skips the weekend', () => {
    expect(previousWorkday('2026-11-09')).toBe('2026-11-06') // Monday → Friday
    expect(previousWorkday('2026-11-10')).toBe('2026-11-09')
  })

  it('a required date that has passed with the work unfinished is behind, even when the file still shows that date', () => {
    // The finish equals the required date (a milestone pinned by a "Finish On" constraint), and today is long after it.
    const d = new Date(finish + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 134)
    // Between two updates: the data date is two weeks old. This passed the file's own data date, months before, and so
    // encoded the fault that an old file was read as today's disaster (next test).
    const today = d.toISOString().slice(0, 10), recent = new Date(d.getTime() - 14 * 86_400_000).toISOString().slice(0, 10)
    const late = buildDailyBrief(input({ today, dataDate: recent, required: { date: finish, source: 'A1070 FO constraint', milestone: null } }))
    expect(late.headline.status).toBe('behind')
    expect(late.headline.daysBehind).toBe(134)
    expect(late.audiences.pm.join(' ')).toMatch(/is not finished, 134 calendar days ago/)
    // On the required date itself, with the forecast on it, it is on time.
    expect(buildDailyBrief(input({ required: { date: finish, source: 'Contract', milestone: null } })).headline.status).toBe('on_track')
  })

  it('an old data date: late work is counted to the data date, and the age of the file is said first', () => {
    const today = new Date(Date.parse(p.dataDate!.slice(0, 10)) + 261 * 86_400_000).toISOString().slice(0, 10)
    const b = buildDailyBrief(input({ today, required: { date: finish, source: 'Contract', milestone: null } }))
    expect(b.overdue).toMatchObject({ finishCount: 0, startCount: 0 })
    expect(b.headline).toMatchObject({ status: 'on_track', daysBehind: 0 })
    const us = `${p.dataDate!.slice(5, 7)}/${p.dataDate!.slice(8, 10)}/${p.dataDate!.slice(0, 4)}`
    const note = `The schedule is statused to ${us}, 261 days ago. Upload the latest update to see what is late today.`
    expect([b.staleNote, b.audiences.pm[0], b.audiences.field[0], b.issues[0].text]).toEqual([note, note, note, note])
    expect(b.audiences.client[0]).toBe(`These dates come from the schedule update of ${us}, 261 days ago.`)
    const all = [...b.audiences.pm, ...b.audiences.field, ...b.issues.map(i => i.text), ...b.risks.map(r => r.text)].join(' ')
    expect(all).not.toMatch(/Overdue|Starting today|Must finish today|the finish today|should have (started|finished)/)
    // 45 days is still between two updates: late work is counted to today, and the sentence gives the data date.
    const month = buildDailyBrief(input({ today: new Date(Date.parse(p.dataDate!.slice(0, 10)) + 45 * 86_400_000).toISOString().slice(0, 10) }))
    expect(month.staleNote).toBeNull()
    expect(month.audiences.pm.join(' ')).toContain(`have no actual dates (data date ${us})`)
  })

  it('says how many days behind against the required date, and ahead when early', () => {
    const d = new Date(finish + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 12)
    const late = buildDailyBrief(input({ required: { date: d.toISOString().slice(0, 10), source: 'Contract', milestone: null } }))
    expect(late.headline.status).toBe('behind')
    expect(late.headline.daysBehind).toBe(12)
    d.setUTCDate(d.getUTCDate() + 20)
    const early = buildDailyBrief(input({ required: { date: d.toISOString().slice(0, 10), source: 'Contract', milestone: null } }))
    expect(early.headline.status).toBe('ahead')
    expect(early.headline.daysBehind).toBe(-8)
    expect(buildDailyBrief(input()).headline.status).toBe('unknown')
  })

  it('lists overdue work, and every list holds only open activities', () => {
    const far = new Date(finish + 'T00:00:00Z'); far.setUTCDate(far.getUTCDate() + 30)
    const b = buildDailyBrief(input({ today: far.toISOString().slice(0, 10), dataDate: new Date(far.getTime() - 14 * 86_400_000).toISOString().slice(0, 10) }))
    const open = acts.filter(a => a.activityType === 'task' && a.status !== 'complete' && !a.actualFinish)
    expect(b.overdue.finishCount).toBeGreaterThanOrEqual(open.length) // open tasks, plus any open milestone
    expect(b.overdue.shouldHaveFinished.every(r => (r.daysLate ?? 0) > 0)).toBe(true)
    expect(b.staleDays).toBeGreaterThan(0)
    const completeIds = new Set(acts.filter(a => a.status === 'complete').map(a => a.id))
    for (const r of [...b.today.starting, ...b.today.finishing, ...b.today.inProgress, ...b.overdue.shouldHaveFinished, ...b.overdue.shouldHaveStarted, ...b.driving.path]) expect(completeIds.has(r.id)).toBe(false)
  })

  it('the driving activity today is the first open activity on the driving path', () => {
    const b = buildDailyBrief(input())
    const firstOpen = (done.cpm?.longestPath ?? []).map(id => acts.find(a => a.id === id)!).find(a => a.status !== 'complete' && !a.actualFinish)
    expect(b.driving.today?.id).toBe(firstOpen?.id)
  })

  it('work before a start constraint that holds the rest of the path has float, so it does not drive the finish', () => {
    const chain = ['A1000', 'A1010', 'A1070', 'A1080'].map((code, i) => makeActivity('s', { activityId: code, name: code, duration: 5, ...(i === 2 ? { constraintType: 'SNET', constraintDate: '2027-07-01' } : {}) }))
    const links = chain.slice(1).map((a, i) => ({ id: `r${i}`, scheduleId: 's', predecessorId: chain[i].id, successorId: a.id, type: 'FS' as const, lag: 0 }))
    const cpm = completeSchedule({ activities: chain, relationships: links, calendars: [], defaultCalendarId: null, projectStart: '2027-01-04', projectFinish: null, dataDate: '2027-01-04' })
    const traced = analyzeSchedule({ activities: cpm.activities, links: [], cpm: cpm.cpm, reportedFinish: null, mustFinishBy: null, dataDate: '2027-01-04' }).drivingPath!
    expect(traced.ids).toHaveLength(4)
    const b = buildDailyBrief(input({ today: '2027-01-04', dataDate: '2027-01-04', activities: cpm.activities, relationships: links, drivingPathIds: pathSettingFinish(traced) }))
    expect([b.driving.today?.code, b.driving.path.map(x => x.code)]).toEqual(['A1070', ['A1070', 'A1080']])
    // An activity held earlier than its logic, or a path that only starts at a constraint, changes nothing.
    expect(pathSettingFinish({ basis: 'scheduled', ids: ['a', 'b'], constraints: [{ id: 'b', type: 'MSO', effect: 'earlier' }, { id: 'a', type: 'SNET', effect: 'start' }] })).toEqual(['a', 'b'])
  })

  it('where the forecast ignores mandatory dates, the work before one held later still drives the finish', () => {
    // A2 must start a week after its logic, A3 before it: the forecast is the logic finish, which A0 sets.
    const must: Record<number, string> = { 2: '2027-02-01', 3: '2027-01-20' }
    const finishWith = (first: number) => {
      const chain = [first, 5, 5, 20, 5].map((duration, i) => makeActivity('s', { activityId: `A${i}`, name: `A${i}`, duration, ...(must[i] ? { constraintType: 'MSO', constraintDate: must[i] } : {}) }))
      const links = chain.slice(1).map((a, i) => ({ id: `r${i}`, scheduleId: 's', predecessorId: chain[i].id, successorId: a.id, type: 'FS' as const, lag: 0 }))
      const done = completeSchedule({ activities: chain, relationships: links, calendars: [], defaultCalendarId: null, projectStart: '2027-01-04', projectFinish: null, dataDate: '2027-01-04' })
      const an = analyzeSchedule({ activities: done.activities, links: [], cpm: done.cpm, reportedFinish: null, mustFinishBy: null, dataDate: '2027-01-04' })
      return { finish: an.forecastFinish, traced: an.drivingPath!, path: pathSettingFinish(an.drivingPath!).map(id => chain.find(a => a.id === id)!.activityId) }
    }
    const now = finishWith(10)
    expect(now.traced).toMatchObject({ basis: 'logic', constraints: [{ code: 'A2', effect: 'later' }, { code: 'A3', effect: 'earlier' }] })
    expect([now.finish, finishWith(15).finish]).toEqual(['2027-03-05', '2027-03-12'])
    expect(now.path).toEqual(['A0', 'A1', 'A2', 'A3', 'A4'])
  })

  it('open register items reach the right sections; closed ones do not', () => {
    const b = buildDailyBrief(input({ register: [
      item({ id: 'r', kind: 'risk', title: 'Transformer lead time' }), item({ id: 'x', kind: 'issue', title: 'Crane down' }),
      item({ id: 'c', kind: 'pco', title: 'PCO 14 added conduit', impactDays: 6 }), item({ id: 'z', kind: 'risk', title: 'Closed risk', status: 'closed' }),
    ] }))
    expect(b.risks.some(r => r.text.includes('Transformer lead time'))).toBe(true)
    expect(b.issues.some(r => r.text.includes('Crane down'))).toBe(true)
    expect(b.changeItems.map(c => c.id)).toEqual(['c'])
    expect(b.changeImpactDays).toBe(6)
    expect(JSON.stringify(b)).not.toContain('Closed risk')
  })

  it('writes a version for the PM, the field and the client; the client never sees internal risk wording', () => {
    const b = buildDailyBrief(input({ register: [item({ kind: 'risk', title: 'Sub may default' })] }))
    expect(b.audiences.pm.length).toBeGreaterThan(0)
    expect(b.audiences.field.length).toBeGreaterThan(0)
    expect(b.audiences.client.length).toBeGreaterThan(0)
    expect(b.audiences.client.join(' ')).not.toContain('Sub may default')
  })

  it('carries percent complete by duration and the count of finished activities, the same numbers the client version quotes', () => {
    const b = buildDailyBrief(input())
    const work = acts.filter(a => a.activityType === 'task' || a.activityType === 'milestone')
    expect(b.progress.percentComplete).toBe(schedulePercentComplete(acts))
    expect(b.progress.total).toBe(work.length)
    expect(b.progress.finished).toBe(work.filter(a => a.status === 'complete' || !!a.actualFinish).length)
    expect(b.audiences.client.join(' ')).toContain(`The work is ${b.progress.percentComplete}% complete by duration (${b.progress.finished} of ${b.progress.total} activities finished).`)
    // A schedule with no activities has no percentage: the figure is absent, not 0.
    expect(buildDailyBrief(input({ activities: [], drivingPathIds: [] })).progress).toEqual({ percentComplete: null, finished: 0, total: 0 })
  })

  it('work with a few days of float can reach the finish; it is not said to', () => {
    const base = acts.find(a => a.activityType === 'task' && a.status !== 'complete' && !a.actualStart)!
    const near = (id: string, totalFloat: number) => ({ ...base, id, activityId: id, isCritical: false, totalFloat, earlyStart: '2027-01-06', earlyFinish: '2027-01-20' })
    const said = (activities: typeof acts) => buildDailyBrief(input({ today: '2027-01-04', dataDate: '2027-01-04', activities, drivingPathIds: activities.map(a => a.id) })).risks.map(r => r.text).find(t => /in the next 7 days/.test(t))
    expect(said([near('N1', 8)])).toBe('1 critical or near-critical activity starts or finishes in the next 7 days; it has little or no float (10 work days or less), so a miss can reach the finish.')
    expect(said([near('N1', 8), near('N2', 3)])).toMatch(/they have little or no float/)
  })
  it('missing scope: flags data-center systems that no activity names, and stays quiet on small schedules', () => {
    expect(missingScope(acts, 'data_center')).toEqual([]) // under 25 activities: not enough to judge
    const many = Array.from({ length: 40 }, (_, i) => ({ ...acts[0], id: `x${i}`, activityId: `X${i}`, name: i % 2 ? 'Install generators and UPS' : 'Pour slab on grade', wbsName: 'Building' }))
    const miss = missingScope(many, 'data_center')
    expect(miss.some(m => /commission/i.test(m))).toBe(true)
    expect(miss.some(m => /generator/i.test(m))).toBe(false)
  })

  describe('only a data center is asked for data center scope', () => {
    const list = (names: string[]) => Array.from({ length: 40 }, (_, i) => ({ name: names[i] ?? `Pour slab ${i}`, wbs: 'Building', activityType: 'task' as const }))
    const dcItems = (m: string[]) => m.filter(x => /UPS|CRAH|MMR|EPMS|Data hall/.test(x))
    const hospital = list(['Generator submittal', 'Generator review', 'Generator delivery', 'Install chillers', 'Integrated systems test (IST)', 'UPS for operating rooms'])
    it('a hospital with a generator, chillers and a UPS, typed or not', () => {
      expect(dcItems(missingScope(hospital, 'healthcare', 'Riverside Medical Center'))).toEqual([])
      expect(dcItems(missingScope(hospital, null, 'Riverside Medical Center'))).toEqual([])
    })
    it('an office with three chiller activities', () => {
      expect(dcItems(missingScope(list(['Chiller 1', 'Chiller 2', 'Chiller 3']), null, 'Main Street Offices'))).toEqual([])
    })
    it('an untyped data center is still recognised, by its name or by its equipment', () => {
      expect(dcItems(missingScope(list([]), null, 'Ashburn Data Center 4')).length).toBeGreaterThan(3)
      expect(dcItems(missingScope(list(['Set CRAH units', 'Install RPPs', 'White space painting']), null, 'Building 7')).length).toBeGreaterThan(1)
    })
    it('one word repeated is not enough', () => {
      expect(dcItems(missingScope(list(['CRAC 1', 'CRAC 2', 'CRAC 3', 'CRAC 4']), null, 'Lab'))).toEqual([])
    })
  })
})

describe('signals from correspondence', () => {
  const activities = [{ id: 'a1', code: 'A1050', name: 'Erect structural steel', open: true }, { id: 'a2', code: 'E2000', name: 'Install main switchgear', open: true }]
  const chunk = (text: string, docType = 'email') => ({ documentId: 'd1', title: 'OAC minutes', docType, citation: '§1', text })

  it('finds a delay with its days and the activity it is about', () => {
    const s = extractSignals([chunk('Vendor confirmed the main switchgear will be delayed by 3 weeks due to a breaker shortage. Lunch was good.')], activities)
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ kind: 'delay', days: 15, activity: { code: 'E2000' } })
    expect(s[0].quote).toContain('switchgear')
  })

  it('matches an activity by its ID and ignores sentences with no schedule meaning', () => {
    const s = extractSignals([chunk('A1050 is on hold pending the revised anchor bolt detail. Thanks all for attending.', 'meeting')], activities)
    expect(s.map(x => x.activity?.code)).toEqual(['A1050'])
    expect(extractSignals([chunk('Thanks all for attending. Parking is on the east lot.')], activities)).toEqual([])
  })
})

describe('register fields', () => {
  it('validates kind, title, dates and impact', () => {
    expect(parseRegisterFields({ kind: 'nope', title: 'abc' }, true)).toHaveProperty('error')
    expect(parseRegisterFields({ kind: 'risk', title: 'a' }, true)).toHaveProperty('error')
    expect(parseRegisterFields({ kind: 'pco', title: 'PCO 14', dueDate: '11/10/2026' }, true)).toHaveProperty('error')
    expect(parseRegisterFields({ kind: 'pco', title: 'PCO 14', dueDate: '2027-02-30' }, true)).toHaveProperty('error')
    expect(parseRegisterFields({ kind: 'pco', title: 'PCO 14', impactDays: 99999 }, true)).toHaveProperty('error')
    const ok = parseRegisterFields({ kind: 'pco', title: ' PCO 14 ', impactDays: '6', activityCodes: ['A1050', 'A1050', ''] }, true)
    expect(ok).toMatchObject({ fields: { kind: 'pco', title: 'PCO 14', impactDays: 6, activityCodes: ['A1050'] } })
    expect(parseRegisterFields({ status: 'closed' }, false)).toEqual({ fields: { status: 'closed' } })
  })
})

describe('progress recorded in RunF9', () => {
  const open = p.activities.find(a => a.activityType === 'task' && a.status === 'not_started')!
  const edit = (change: ScheduleEdit['change']): ScheduleEdit => ({ id: 'e1', change, reason: 'Reported on site', by: 'u1', byName: 'Ana', at: '2026-01-05T00:00:00.000Z' })

  it('marking finished completes the activity without touching the import', () => {
    const v = validateEditChange({ kind: 'progress', activityId: open.id, actualStart: '2020-01-06', actualFinish: '2020-01-10' }, p.activities, p.relationships)
    expect(v).toHaveProperty('change')
    const r = applyScheduleEdits(p.activities, p.relationships, [edit((v as { change: ScheduleEdit['change'] }).change)])
    const a = r.activities.find(x => x.id === open.id)!
    expect(a).toMatchObject({ status: 'complete', percentComplete: 100 })
    expect(a.actualFinish?.slice(0, 10)).toBe('2020-01-10')
    expect(open.status).toBe('not_started')
  })

  it('marking started puts it in progress; future or reversed dates are refused', () => {
    const r = applyScheduleEdits(p.activities, p.relationships, [edit({ kind: 'progress', activityId: open.id, actualStart: '2020-01-06', actualFinish: null })])
    expect(r.activities.find(x => x.id === open.id)).toMatchObject({ status: 'in_progress' })
    expect(validateEditChange({ kind: 'progress', activityId: open.id, actualStart: '2999-01-01', actualFinish: null }, p.activities, p.relationships)).toHaveProperty('error')
    expect(validateEditChange({ kind: 'progress', activityId: open.id, actualStart: '2020-01-10', actualFinish: '2020-01-06' }, p.activities, p.relationships)).toHaveProperty('error')
  })
})

describe('progress reaches the exported P6 file', () => {
  it('writes the actual dates and the status into the original XER', () => {
    const open = p.activities.find(a => a.activityType === 'task' && a.status === 'not_started')!
    const applied = applyScheduleEdits(p.activities, p.relationships, [{ id: 'e1', change: { kind: 'progress', activityId: open.id, actualStart: '2026-03-17', actualFinish: '2026-03-24' }, reason: 'Reported on site', by: 'u1', byName: 'Ana', at: '2026-03-25T00:00:00.000Z' }]).applied
    const out = exportXerFromOriginal(xer, new Map(), { edits: xerEditsFrom(p.activities, applied) })
    const again = parseXER(out, 's2').activities.find(a => a.activityId === open.activityId)!
    expect(again.status).toBe('complete')
    expect(again.actualStart?.slice(0, 10)).toBe('2026-03-17')
    expect(again.actualFinish?.slice(0, 10)).toBe('2026-03-24')
    // Every other activity is written back as read.
    expect(parseXER(out, 's2').activities.filter(a => a.status === 'complete').length).toBe(p.activities.filter(a => a.status === 'complete').length + 1)
  })
})

describe('project documents read against the schedule', () => {
  const acts = [
    { id: 'a1', code: 'E4020', name: 'Set Medium-Voltage Switchgear', started: false, done: false },
    { id: 'a2', code: 'D6010', name: 'Data Hall 1 Containment and Cable Tray', started: false, done: false },
    { id: 'a3', code: 'M5030', name: 'Install CRAH Units', started: true, done: false },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `x${i}`, code: `X${i}`, name: 'Erect structural steel', started: false, done: false })),
  ]
  const doc = (docType: string, text: string) => ({ documentId: docType, title: `The ${docType}`, docType, citation: '§8', text })
  const ctx = { daysBehind: 12, delaysReported: [{ title: 'OAC minutes', activity: 'E4020 Set Medium-Voltage Switchgear' }], openChangeItems: 0, staleDays: 40, projectType: 'data_center' }

  it('contract watch: notice period, liquidated damages exposure and an overdue update', () => {
    const w = projectWatch([doc('contract', 'The Contractor shall give written notice of any delay within seven (7) days of the event. The Contractor shall pay liquidated damages of $50,000 per day for each calendar day of delay. The Contractor shall submit an updated schedule monthly.')], acts, ctx)
    const notice = w.contract.find(c => c.kind === 'notice')!, ld = w.contract.find(c => c.kind === 'damages')!, up = w.contract.find(c => c.kind === 'update')!
    expect(notice).toMatchObject({ days: 7, active: true })
    expect(notice.text).toContain('OAC minutes')
    expect(ld).toMatchObject({ perDay: 50000, exposure: 600000, active: true })
    expect(up.active).toBe(true)
    expect(notice.quote).toContain('seven (7) days')
  })

  it('on time and nothing reported: the clauses are listed but not raised', () => {
    const w = projectWatch([doc('contract', 'The Contractor shall give written notice of any delay within 10 days. Liquidated damages of $5,000 per day apply.')], acts, { ...ctx, daysBehind: 0, delaysReported: [], staleDays: 3 })
    expect(w.contract.every(c => !c.active)).toBe(true)
    expect(w.contract.find(c => c.kind === 'damages')!.exposure).toBeNull()
  })

  it('finds scope in the specifications that no activity covers, with the sentence', () => {
    const w = projectWatch([doc('specification', 'Each data hall shall be protected by a double-interlock pre-action sprinkler system. Structural steel shall conform to ASTM A992.')], acts, ctx)
    expect(w.notInSchedule.map(g => g.label)).toContain('Fire detection and suppression')
    expect(w.notInSchedule.find(g => /Fire/.test(g.label))!.quote).toContain('pre-action')
    expect(w.notInSchedule.map(g => g.label)).not.toContain('Structure')
  })

  it('compares the field report with the schedule', () => {
    const w = projectWatch([doc('daily_report', 'The crew started Data Hall 1 containment and cable tray in row A. M5030 is completed in the hall. The switchgear will complete next week.')], acts, ctx)
    expect(w.field.map(f => [f.activity.code, f.schedule])).toEqual([['D6010', 'not started'], ['M5030', 'in progress']])
  })

  it('reads only the right kinds of document', () => {
    const w = projectWatch([doc('email', 'Liquidated damages of $50,000 per day. Written notice of delay within 7 days. The crew started Data Hall 1 containment and cable tray.')], acts, ctx)
    expect(w).toMatchObject({ contract: [], field: [], notInSchedule: [] })
  })
})

describe('ordinary sentences are not misread', () => {
  const activities = [
    { id: 'a1', code: 'P1030', name: 'Procure Medium-Voltage Switchgear', open: true },
    { id: 'a2', code: 'E4030', name: 'Set Generators and Fuel System', open: true },
  ]
  const email = (text: string, docType = 'daily_report') => extractSignals([{ documentId: 'd', title: 'Report', docType, citation: '', text }], activities)

  it('a sentence that says there is no delay is not a delay', () => {
    for (const t of ['No delays were reported on site today, and the crew is working.', 'Lead time for the medium-voltage switchgear is 30 weeks, as planned in the schedule.',
      'The crew stopped for lunch at noon and resumed the generator work.', 'The conduit behind the UPS room was inspected by the engineer.', 'Switchgear procurement is on schedule and the vendor confirmed it.'])
      expect(email(t).filter(s => s.kind === 'delay'), t).toEqual([])
  })

  it('a real delay is still found, with its days', () => {
    expect(email('The medium-voltage switchgear will be delayed by 3 weeks.')[0]).toMatchObject({ kind: 'delay', days: 15, activity: { code: 'P1030' } })
    expect(email('Work stopped on the generators and fuel system for a failed pressure test.')[0]).toMatchObject({ kind: 'delay', activity: { code: 'E4030' } })
  })

  it('reads a line-formatted report one line at a time', () => {
    const s = email('Weather: clear\nDelays: none\nGenerators and fuel system set on pads 1 to 4\nManpower: 212')
    expect(s.filter(x => x.kind === 'delay')).toEqual([])
  })

  it('liquidated damages use the amount tied to "per day", not the contract value', () => {
    const acts = Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, code: `X${i}`, name: 'Erect structural steel', started: false, done: false }))
    const ctx = { daysBehind: 12, delaysReported: [], openChangeItems: 0, staleDays: 1, projectType: null }
    const w = projectWatch([{ documentId: 'c', title: 'Contract', docType: 'contract', citation: '', text: 'Under this $42,000,000 contract the Contractor shall pay liquidated damages of $10,000 per calendar day of delay.' }], acts, ctx)
    expect(w.contract.find(c => c.kind === 'damages')).toMatchObject({ perDay: 10000, exposure: 120000 })
    // A clause that names another milestone gives the rate but no amount: the days behind are not that milestone's.
    const named = projectWatch([{ documentId: 'c', title: 'Contract', docType: 'contract', citation: '', text: 'If Ready for Service of Data Hall 1 is not achieved by the required date, the Contractor shall pay liquidated damages of $50,000 per day for each calendar day of delay.' }], acts, { ...ctx, target: 'T8040 Substantial Completion' })
    expect(named.contract.find(c => c.kind === 'damages')).toMatchObject({ perDay: 50000, exposure: null, appliesTo: 'Ready for Service of Data Hall 1' })
    const same = projectWatch([{ documentId: 'c', title: 'Contract', docType: 'contract', citation: '', text: 'If Substantial Completion is not achieved by the required date, the Contractor shall pay liquidated damages of $50,000 per day.' }], acts, { ...ctx, target: 'T8040 Substantial Completion' })
    expect(same.contract.find(c => c.kind === 'damages')).toMatchObject({ perDay: 50000, exposure: 600000, appliesTo: null })
    const pay = projectWatch([{ documentId: 'c', title: 'Contract', docType: 'contract', citation: '', text: 'The Contractor shall submit each payment claim within 10 days of the end of the month.' }], acts, ctx)
    expect(pay.contract.filter(c => c.kind === 'notice')).toEqual([])
  })

  it('an activity finished today shows as completed, not nowhere', () => {
    const today = p.dataDate!.slice(0, 10)
    const one = acts.find(a => a.activityType === 'task' && a.status !== 'complete')!
    const b = buildDailyBrief(input({ today, activities: acts.map(a => (a.id === one.id ? { ...a, status: 'complete', actualStart: a.actualStart ?? today, actualFinish: today, percentComplete: 100 } : a)) }))
    expect(b.yesterday.completed.map(r => r.id)).toContain(one.id)
  })
})

describe('field reports that say work did not happen', () => {
  it('are not read as work in the ground', () => {
    const acts = [{ id: 'a', code: 'E4030', name: 'Set Generators and Fuel System', started: false, done: false }]
    const ctx = { daysBehind: 0, delaysReported: [], openChangeItems: 0, staleDays: 1, projectType: null }
    const w = projectWatch([{ documentId: 'd', title: 'Daily', docType: 'daily_report', citation: '', text: 'No work was started on the generators and fuel system today because of rain.\nThe generators and fuel system crew will start setting pads on Monday.' }], acts, ctx)
    expect(w.field).toEqual([])
  })
})
