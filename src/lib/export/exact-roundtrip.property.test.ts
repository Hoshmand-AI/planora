// Random networks calculated to the minute, written as a P6 XER and as MS Project XML and read back: the
// recalculation of what was read must give the same dates (and in the XER everything else). Fixed seed.
import { describe, expect, it } from 'vitest'
import { parseXER } from '@/lib/parsers/xer-parser'
import { parseMSProjectXML } from '@/lib/parsers/xml-parser'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { runCpm } from '@/lib/planning/cpm'
import { network } from '@/lib/planning/test-helpers/random-networks'
import type { CpmInput, CpmResult, GeneratedSchedule } from '@/lib/planning/types'
import { exportMspXml } from './msp-xml'
import { exportXer } from './xer'

function generated(input: CpmInput, cpm: CpmResult): GeneratedSchedule {
  return {
    generatedAt: '2026-03-02', projectStart: input.projectStart.slice(0, 10), dataDate: input.dataDate!.slice(0, 10), mustFinishBy: input.mustFinishBy?.slice(0, 10), progressMode: input.progressMode,
    options: { timeUnit: 'minute', lagCalendar: input.lagCalendar, projectStartAt: input.projectStart, dataDateAt: input.dataDate, mustFinishByAt: input.mustFinishBy },
    calendars: input.calendars, defaultCalendarId: input.defaultCalendarId!, assumptions: [], cpm,
    activities: input.activities.map(a => ({ ...a, category: 'other', phase: 'sitework', rationale: { summary: '', sources: [], confidence: 'low' }, baselineStart: null })),
    links: input.links.map((l, i) => ({ ...l, id: `l${i}`, rationale: { summary: '', sources: [], confidence: 'low' } })),
  }
}
const pick = (cpm: CpmResult, ids: [string, string][], full: boolean) => Object.fromEntries(ids.map(([code, id]) => {
  const t = cpm.times[id]
  return [code, [t.remainingStart ?? t.earlyStartAt, t.earlyFinishAt, ...(full ? [t.lateStartAt, t.lateFinishAt, t.totalFloatMinutes, t.freeFloatMinutes] : [])]]
}))
function check(net: CpmInput, read: (g: GeneratedSchedule) => ParsedSchedule, full: boolean, label: string) {
  // An external early start no longer holds started work (cpm-input.ts), so started work has none here.
  const input = { ...net, activities: net.activities.map(a => (a.actualStart ? { ...a, externalEarlyStart: undefined } : a)) }
  const cpm = runCpm(input), g = generated(input, cpm), p = read(g)
  const again = completeSchedule({ ...p, progressMode: input.progressMode }).cpm
  if (!input.links.length) return
  expect(pick(again!, p.activities.filter(a => a.activityType !== 'summary').map(a => [a.activityId, a.id]), full), `${label}: ${JSON.stringify({ ...input, calendars: undefined })}`)
    .toEqual(pick(cpm, input.activities.map(a => [a.code, a.id]), full))
}
/** MS Project has no start or finish milestones (the import tells them apart by their time of day) and this export writes no resume date. */
const forMsp = (n: CpmInput): CpmInput => ({ ...n, activities: n.activities.map(a => ({ ...a, resumeDate: undefined, ...(a.type === 'milestone' ? { type: 'task' as const, milestoneKind: undefined, durationMinutes: 60 } : {}) })) })
const seeds = Array.from({ length: Number(process.env.CPM_SEEDS ?? 60) }, (_, i) => (i + 1) * 104_729)

describe('exports to the minute round trip', () => {
  it.each([['plain', {}], ['progress and constraints', { progress: true, constraints: true }]] as const)('P6 XER, %s: dates, float and free float', (name, o) => {
    for (const seed of seeds) check(network(seed, o), g => parseXER(exportXer(g, 'P', { progressMode: g.progressMode }), 's'), true, `${name} ${seed}`)
  }, 60_000)
  it('MS Project XML, one calendar: dates, float and free float', () => {
    for (const seed of seeds) check({ ...forMsp(network(seed, { oneCalendar: true, progress: true })), lagCalendar: 'predecessor' }, g => parseMSProjectXML(exportMspXml(g, 'P'), 's'), true, `one calendar ${seed}`)
  }, 60_000)
  it('MS Project XML: an FF lead that ends in the successor\'s night keeps the finish on its side of the night', () => {
    // Found with CPM_SEEDS=8000: the finish came back as the evening before (or the next morning), and moved what followed it.
    for (const seed of [39_692_291, 47_546_966, 795_312_026]) check(forMsp(network(seed, {})), g => parseMSProjectXML(exportMspXml(g, 'P'), 's'), false, `night ${seed}`)
  })
  it('MS Project XML: a day with other hours than its week is not taken for a gap in the task', () => {
    check(forMsp(network(964_763_548, {})), g => parseMSProjectXML(exportMspXml(g, 'P'), 's'), false, 'changed days')
  })
  it('MS Project XML, mixed calendars and lag calendars: early dates', () => {
    for (const seed of seeds) check(forMsp(network(seed, {})), g => parseMSProjectXML(exportMspXml(g, 'P'), 's'), false, `mixed ${seed}`)
  }, 60_000)
})
