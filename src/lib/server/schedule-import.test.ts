import { describe, expect, it } from 'vitest'
import { makeActivity, type ParsedSchedule } from '@/lib/parsers/types'
import { isDay, missingDataDate, NO_DATA_DATE_WARNING, noDataDateWarning } from '@/lib/planning/data-date'
import { cleanParsedText } from '@/lib/parsers/text-decode'
import { projectsOf } from './schedule-import'

const parsed = (f: Partial<ParsedSchedule>): ParsedSchedule => ({ projectName: 'Tower', dataDate: null, projectStart: null, projectFinish: null, activities: [], relationships: [], calendars: [], defaultCalendarId: null, warnings: [], sourceType: 'p6_xer', ...f })

describe('text a database cannot store', () => {
  it('is removed wherever it is, keeping emoji and other scripts, and recorded', () => {
    const p = parsed({ projectName: 'To\u0000wer 🏗', activities: [makeActivity('s', { activityId: 'A1', name: 'Pour \uD83D slab 混凝土 🏗' })], embeddedBaseline: { projectId: '2', name: 'BL', dataDate: null, starts: {}, finishes: { 'A\u00001': '2026-01-01' } } })
    cleanParsedText(p)
    expect(p.projectName).toBe('Tower 🏗')
    expect(p.activities[0].name).toBe('Pour  slab 混凝土 🏗')
    expect(p.embeddedBaseline!.finishes).toEqual({ A1: '2026-01-01' })
    expect(p.exceptions!.records).toEqual([expect.objectContaining({ field: 'text', count: 3, examples: ['A1'], severity: 'warning' })])
  })
  it('records nothing for an ordinary file', () => {
    const p = parsed({ activities: [makeActivity('s', { activityId: 'A1', name: 'Pour' })] })
    cleanParsedText(p)
    expect(p.exceptions).toBeUndefined()
  })
})

describe('the projects in a P6 file', () => {
  it('are listed without the baselines, and a file that gives none has no choice to make', () => {
    const p = { ...parsed({}), projectsInFile: [{ id: 1, shortName: 'BIG', name: 'Big tower', activityCount: 40, dataDate: '2026-03-02' }, { id: '2', shortName: 'BIG - B1', name: 'Big tower - B1', activityCount: 40, isBaseline: true }, { projectId: '3', name: 'Small', activities: 4 }] }
    expect(projectsOf(p as unknown as ParsedSchedule)).toEqual([{ id: '1', name: 'BIG · Big tower', activities: 40, dataDate: '2026-03-02' }, { id: '3', name: 'Small', activities: 4, dataDate: null }])
    expect(projectsOf(parsed({}))).toEqual([])
  })
})

describe('a missing data date', () => {
  const a = (f: Parameters<typeof makeActivity>[1]) => makeActivity('s', f)
  it('is asked for only when work is under way', () => {
    expect(missingDataDate(null, [a({})])).toBeNull()
    expect(missingDataDate('2026-03-02', [a({ actualStart: '2026-03-02' })])).toBeNull()
    expect(missingDataDate(null, [a({ actualStart: '2026-03-02', actualFinish: '2026-03-06', percentComplete: 100 })])).toBeNull()
  })
  it('suggests the next weekday after the last actual date', () => {
    expect(missingDataDate(null, [a({ actualStart: '2026-03-02', actualFinish: '2026-03-06' }), a({})])).toEqual({ latestActual: '2026-03-06', suggested: '2026-03-09' })
    expect(missingDataDate(null, [a({ percentComplete: 30 })])).toEqual({ latestActual: null, suggested: null })
  })
  it('of an update says that Projects keeps showing the previous one', () => {
    expect(noDataDateWarning(true)).toBe(`${NO_DATA_DATE_WARNING} Until it has a data date, Projects keeps showing the previous update.`)
    expect(noDataDateWarning(false)).toBe(NO_DATA_DATE_WARNING)
  })
  it('accepts only real calendar days', () => {
    expect(['2026-02-28', '2026-02-30', '03/02/2026', '1026-01-01', '', null].map(isDay)).toEqual([true, false, false, false, false, false])
  })
})
