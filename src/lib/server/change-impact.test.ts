import { describe, expect, it, vi } from 'vitest'
import type { Activity } from '@/lib/db'

const N = 216
const acts = (shift: number) => Array.from({ length: N + 1 }, (_, i) => ({
  id: `i${i}`, activityId: `A${i}`, name: `Activity ${i}`, activityType: 'task', status: 'not_started', actualStart: null, actualFinish: null,
  earlyStart: '2027-01-04', earlyFinish: i < N ? `2027-01-${String(8 + shift).padStart(2, '0')}` : '2027-01-08',
}) as unknown as Activity)
const analysis = { forecastFinish: null, finishMilestone: null, mustFinishBy: null, varianceDays: null }
vi.mock('@/lib/planning/service', () => ({
  loadScheduleData: async (_id: string, _org: string, o: { basis: string }) => o.basis === 'submitted' ? { activities: acts(0), analysis, edits: [] } : {
    activities: acts(3), analysis,
    edits: [{ status: 'applied', at: '2026-12-22T10:00:00Z', change: { activityId: 'i0' }, label: 'Duration of A0', before: '5', after: '8', byName: 'Ana', reason: 'Test' }],
  },
}))

describe('what an edit moves', () => {
  it('every moved activity is returned to be marked, not only the 200 largest; names only for the first', async () => {
    const { loadChangeImpact, MAX_NAMED } = await import('./change-impact')
    const r = (await loadChangeImpact('s', 'o', Date.parse('2026-12-23T00:00:00Z')))!
    expect(r.movedCount).toBe(N)
    expect(r.moved).toHaveLength(N)
    expect(r.moved.every(m => m.finishDays === 3)).toBe(true)
    expect(r.moved.filter(m => m.name)).toHaveLength(MAX_NAMED)
    expect(r.moved[0]).toMatchObject({ code: 'A0', name: 'Activity 0' })
  })
})
