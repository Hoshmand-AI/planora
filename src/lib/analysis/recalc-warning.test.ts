import { describe, expect, it } from 'vitest'
import { completeSchedule, needsCompletion } from '@/lib/planning/complete-schedule'
import { CORPUS, xerOf } from '@/lib/parsers/__fixtures__/p6-corpus'
import { parseXER } from '@/lib/parsers/xer-parser'
import { analyzeSchedule } from './schedule-analysis'
import { describeDifference, importNotes, recalcWarning, withoutStartedStarts } from './recalc-warning'

describe('importNotes', () => {
  const uploadNote = 'The file did not include calculated dates or float, so RunF9 scheduled 40 activities from their durations, logic and calendars (retained logic; critical path and float are RunF9\'s calculation).'
  const loadNote = 'RunF9 recalculated all 40 activities from their durations, logic, calendars and constraints (retained logic) instead of using the dates and float stored in the file; differences from the file are listed in the analysis.'
  it('keeps the upload-time note and does not add a contradictory one on read', () => {
    expect(importNotes([uploadNote, 'Calendar "X": odd'], loadNote, true, null)).toEqual([uploadNote, 'Calendar "X": odd'])
  })
  it('adds the read-time note for older uploads that recorded none, once', () => {
    expect(importNotes(['a', 'a'], loadNote, false, null)).toEqual([loadNote, 'a'])
    expect(importNotes([], loadNote, true, null)).toEqual([])
  })
  it('rewrites the stored file-vs-RunF9 comparison from its samples', () => {
    const old = '2 of 9 open activities have a finish or total float in the file that differs from RunF9\'s recalculation by more than 1 day (e.g. A1: file 5d / RunF9 5d float).'
    const out = importNotes([old], null, true, { compared: 9, differing: 2, samples: [{ code: 'A1', name: 'x', fileFinish: '2026-01-01', runf9Finish: '2026-01-10', fileFloat: 5, runf9Float: 5 }] })
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('A1: finish file 01/01/2026 / RunF9 01/10/2026')
    expect(out[0]).not.toContain('5d / RunF9 5d')
  })
})

describe('recalcWarning', () => {
  it('lists only the field that differs, with US dates', () => {
    const w = recalcWarning({
      compared: 50, differing: 3, samples: [
        { code: 'A100', name: 'Pour', fileFinish: '2026-10-01', runf9Finish: '2026-10-09', fileFloat: 5, runf9Float: 5 },
        { code: 'A200', name: 'Frame', fileFinish: '2026-10-01', runf9Finish: '2026-10-01', fileFloat: 10, runf9Float: 2 },
        { code: 'A300', name: 'Roof', fileFinish: '2026-10-01', runf9Finish: '2026-10-05', fileFloat: 0, runf9Float: -4 },
      ],
    })!
    expect(w).toContain('A100: finish file 10/01/2026 / RunF9 10/09/2026')
    expect(w).not.toMatch(/A100: [^;]*float/)
    expect(w).toContain('A200: float file 10d / RunF9 2d')
    expect(w).not.toMatch(/A200: [^;]*finish/)
    expect(w).toContain('A300: finish file 10/01/2026 / RunF9 10/05/2026, float file 0d / RunF9 -4d')
    expect(w).not.toMatch(/\d{4}-\d{2}-\d{2}/)
  })
  it('skips samples that differ by a day or less and returns null when nothing differs', () => {
    expect(describeDifference({ code: 'B', name: 'x', fileFinish: '2026-10-01', runf9Finish: '2026-10-02', fileFloat: 3, runf9Float: 4 })).toBe('')
    expect(recalcWarning({ compared: 10, differing: 0, samples: [] })).toBeNull()
    expect(recalcWarning(null)).toBeNull()
  })
})

describe('comparison to the minute', () => {
  const c = CORPUS.find(x => x.name === 'data date at 17:00')!
  const recalcOf = (change: Record<string, Record<string, string | number>> = {}) => {
    const p = parseXER(xerOf({ ...c.tables, TASK: c.tables.TASK.map(t => ({ ...t, ...change[t.task_code] })) }), 's')
    const done = completeSchedule({ ...p, progressMode: 'retained' })
    return analyzeSchedule({ activities: done.activities, links: [], cpm: done.cpm, reportedFinish: null, mustFinishBy: null, fileValues: done.fileValues, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId }).recalc!
  }
  it('the start P6 writes for started work (where its remaining work begins) is not a difference', () => {
    // A started on 03/06; the file's early start is 03/16.
    expect(recalcOf()).toMatchObject({ compared: 2, differing: 0 })
  })
  it('the same moment written another way is not a difference; two hours are', () => {
    expect(recalcOf({ B: { early_start_date: '2026-03-20 17:00' } }).differing).toBe(0) // Friday evening = Monday morning
    const r = recalcOf({ B: { early_end_date: '2026-03-27 15:00' } })
    expect(r).toMatchObject({ differing: 1, samples: [{ code: 'B', differs: ['finish'] }] })
    expect(recalcWarning(r)).toBe("1 of 2 open activities have dates or total float in the file that differ from RunF9's recalculation (e.g. B: finish file 03/27/2026 15:00 / RunF9 03/27/2026 17:00); the QA/QC report lists every one.")
  })
  it('a file with float of 0 everywhere has been calculated: it is one critical chain', () => {
    const p = parseXER(xerOf(c.tables), 's')
    expect(p.activities.every(a => a.totalFloat === 0)).toBe(true)
    expect(needsCompletion(p.activities, p.projectFinish)).toBe(false)
  })
  it('comparisons stored earlier lose the false start differences, and only those', () => {
    const start = { fileStart: '2026-03-23', runf9Start: '2026-03-16', fileFinish: '2026-04-03', runf9Finish: '2026-04-03', fileFloat: 0, runf9Float: 0 }
    const r = withoutStartedStarts({ compared: 9, differing: 3, samples: [{ code: 'T20', name: 'started', ...start }, { code: 'T30', name: 'open', ...start }, { code: 'T40', name: 'started, late too', ...start, fileFinish: '2026-04-10' }] }, new Set(['T20', 'T40']))!
    expect(r.differing).toBe(2)
    expect(r.samples.map(describeDifference)).toEqual(['T30: start file 03/23/2026 / RunF9 03/16/2026', 'T40: finish file 04/10/2026 / RunF9 04/03/2026'])
  })
})
