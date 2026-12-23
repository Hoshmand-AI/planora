import { describe, expect, it, vi } from 'vitest'
import type { Activity } from '@/lib/db'
import { HEADER_NOTE } from '@/lib/analysis/finish-position'
import { rereadNote } from '@/lib/analysis/recalc-warning'
import { ANALYSIS_ENGINE, currentDifferences, type RecalcDifference, type ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import type { CpmResult } from '@/lib/planning/types'
import { automaticVersion } from '@/lib/planning/upload-rules'
import { canRefresh, matchRows, needsReading, notProcessedHere } from './reread'

const row = (id: string, activityId: string, name: string, sourceId: string | null = null) => ({ id, activityId, name, sourceId })

describe('which stored row an activity of the file is', () => {
  it('keeps rows by code, and by the source id when the code changed', () => {
    const m = matchRows([row('r1', 'A10', 'Dig', '1'), row('r2', 'A20', 'Pour', '2'), row('r3', 'A30', 'Cure', '3')], [row('n1', 'A20', 'Pour slab', '2'), row('n2', 'B10', 'Dig', '1'), row('n3', 'A40', 'Strip', '4')])
    expect([...m.rowOf].map(([n, r]) => [n, r.id])).toEqual([['n2', 'r1'], ['n1', 'r2']])
    expect(m.gone.map(r => r.id)).toEqual(['r3'])
    expect(m.codesGone).toEqual(['A10', 'A30'])
  })
  it('follows the name when rows without an ID are numbered differently, never the neighbour', () => {
    const m = matchRows([row('r1', '1', 'Dig'), row('r2', '2', 'Pour'), row('r3', '3', 'Cure')], [row('n1', '2', 'Dig'), row('n2', '3', 'Pour'), row('n3', '4', 'Cure')])
    expect(Object.fromEntries([...m.rowOf].map(([n, r]) => [n, r.id]))).toEqual({ n1: 'r1', n2: 'r2', n3: 'r3' })
    // The codes now name other activities: whatever points at them by code has to be looked at.
    expect(m.codesGone).toEqual(['1', '2', '3'])
  })
  it('gives each of two activities with one code its own row', () => {
    const m = matchRows([row('r1', 'A', 'Dig', '1'), row('r2', 'A', 'Dig', '2')], [row('n1', 'A', 'Dig', '2'), row('n2', 'A', 'Dig', '1')])
    expect(Object.fromEntries([...m.rowOf].map(([n, r]) => [n, r.id]))).toEqual({ n1: 'r2', n2: 'r1' })
  })
})

describe('the comparison with the file, read later', () => {
  const act = (activityId: string, over: Partial<Activity>) => ({ id: activityId, activityId, name: activityId, activityType: 'task', status: 'not_started', actualStart: null, actualFinish: null, earlyStart: '2026-10-20', earlyFinish: '2026-11-03', lateStart: '2026-11-03', lateFinish: '2026-11-20', totalFloat: 1, ...over }) as Activity
  const was = (code: string, over: Partial<RecalcDifference>): RecalcDifference => ({ code, name: code, fileStart: null, runf9Start: null, fileFinish: null, runf9Finish: null, fileLateStart: '2026-11-03', runf9LateStart: '2026-10-20', fileLateFinish: '2026-11-20', runf9LateFinish: '2026-11-06', fileFloat: 1, runf9Float: -9, ...over })
  const cpm = { times: {} } as CpmResult

  it('says what RunF9 calculates now, and drops what no longer differs', () => {
    const now = currentDifferences({ compared: 13, differing: 2, samples: [was('A1050', {}), was('A3', { fileFloat: 4 })] }, [act('A1050', {}), act('A3', {})], cpm, [], null)!
    expect(now).toMatchObject({ compared: 13, differing: 1, samples: [{ code: 'A3', fileFloat: 4, runf9Float: 1, runf9LateFinish: '2026-11-20' }] })
  })
  it('counts the differences an old list left out', () => {
    expect(currentDifferences({ compared: 90, differing: 40, samples: [was('A1050', {})] }, [act('A1050', {})], cpm, [], null)).toMatchObject({ differing: 39, samples: [] })
  })
  it('recognizes both wordings of the note about the finish in the header', () => {
    expect("The file's header finish is 10/16/2026; RunF9's recalculated forecast finish is 09/18/2026. RunF9 reports its own forecast.").toMatch(HEADER_NOTE)
    expect("RunF9's recalculated forecast finish is 02/05/2027; the file's header says 02/19/2027. RunF9 reports its own dates.").toMatch(HEADER_NOTE)
  })
})

describe('uploads from an earlier version', () => {
  it('are recognized by the engine they were stored with', () => {
    expect([null, {}, { engine: ANALYSIS_ENGINE - 1 }, { engine: 0 }, { engine: ANALYSIS_ENGINE }].map(analysis => needsReading({ analysis }))).toEqual([true, true, true, true, false])
  })
  it('marked classified: never brought up to date on the cloud service, so not "updating" for good', () => {
    vi.stubEnv('RUNF9_AIRGAPPED', ''); vi.stubEnv('RUNF9_DEPLOYMENT', '')
    try {
      const of = (engine: number, classification: 'classified' | null) => ({ analysis: { engine } as ScheduleAnalysis, classification })
      const both = (s: ReturnType<typeof of>) => [canRefresh(s), notProcessedHere(s)]
      expect(both(of(ANALYSIS_ENGINE - 1, 'classified'))).toEqual([false, true])
      expect(both(of(ANALYSIS_ENGINE - 1, null))).toEqual([true, false])
      expect(both(of(ANALYSIS_ENGINE, 'classified'))).toEqual([false, false])
    } finally { vi.unstubAllEnvs() }
  })
  it('built in RunF9: only its float changed, so it does not say that its dates moved', () => {
    const built = (finishMoved: boolean | undefined, mustFinishBy: string | null = '2028-09-19') => rereadNote({ mustFinishBy, reread: { at: '2026-12-23T08:00:00Z', from: 'stored', reason: 'built', finishMoved } })
    expect(built(false)).toBe('This schedule was built in RunF9 with an earlier version. Its float was calculated again on 12/23/2026 against the required finish in the plan; its forecast finish did not change.')
    expect(built(false, null)).toMatch(/calculated again on 12\/23\/2026; its forecast finish did not change\.$/)
    expect(built(true)).toMatch(/Its dates and float were calculated again on 12\/23\/2026 and moved\.$/)
  })
  it('say what their dates rest on only when the file was not used', () => {
    const at = '2026-12-23T08:00:00Z'
    expect(rereadNote({ reread: { at, from: 'file' } }, 'p6_xml')).toBeNull()
    expect(rereadNote({ reread: { at, from: 'stored', reason: 'unreachable' } }, 'p6_xml')).toMatch(/^This forecast was calculated on 12\/23\/2026 from what an earlier version .* cloud storage\. .*calendar holidays, may be missing and the dates can differ from P6\.$/)
    expect(rereadNote({ reread: { at, from: 'stored', reason: 'no_original' } }, 'csv')).not.toMatch(/P6|holidays/)
  })
  it('do not make the next update skip a number', () => {
    const v = (...versions: string[]) => versions.map(version => ({ version, dataDate: '2026-09-01' }))
    expect(automaticVersion(v('Baseline', 'Update 1', 'Update 2', 'Update 3', 'Earlier update'), '2026-12-01')).toBe('Update 4')
    expect(automaticVersion(v('Baseline', 'Update 2', 'Update 3'), '2026-12-01')).toBe('Update 4')
    expect(automaticVersion(v('Baseline', 'March', 'April'), '2026-12-01')).toBe('Update 3')
  })
})
