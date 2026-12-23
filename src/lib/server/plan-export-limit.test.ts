import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// The hourly export limit is checked before a plan's file is built, and an unknown format is not counted.

let ok = true
const hit = vi.fn(async () => ({ ok, retryAfterSec: 60 }))
const csv = vi.fn(() => 'Activity ID\r\n')
vi.mock('@/lib/server/api', () => ({ api: (_o: unknown, h: unknown) => h, ApiError: class extends Error { constructor(readonly status: number, m: string, readonly code?: string) { super(m) } } }))
vi.mock('@/lib/server/audit', () => ({ audit: async () => {} }))
vi.mock('@/lib/server/rate-limit', async orig => ({ ...(await orig<typeof import('./rate-limit')>()), hit: () => hit() }))
vi.mock('@/lib/server/classification', async orig => ({ ...(await orig<typeof import('./classification')>()), planClassification: async () => null }))
vi.mock('@/lib/export/csv', () => ({ exportScheduleCsv: () => csv() }))
vi.mock('@/lib/export/exceptions', () => ({ exportExceptions: () => ({ records: [], limits: [] }) }))
vi.mock('@/lib/parsers/exceptions', () => ({ exceptionHeader: () => '0', summarizeExceptions: () => ({ total: 0, losses: 0 }) }))
vi.mock('@/app/api/plans/[id]/context', () => ({
  planView: vi.fn(), loadPlanContext: async () => ({ ctx: { userId: 'u1', orgId: 'o1', orgName: 'Firm', name: 'Ana', plan: 'enterprise' }, plan: { id: 'p1', name: 'Pilot', version: 1, answers: {}, generated: { activities: [], links: [] } } }),
}))
import { GET } from '@/app/api/plans/[id]/export/route'
const get = (q: string) => (GET as unknown as (r: NextRequest, c: unknown) => Promise<Response>)(new NextRequest(`http://x/api/plans/p1/export?${q}`), { params: { id: 'p1' }, auth: {} })

describe('the export limit on a plan', () => {
  beforeEach(() => { ok = true; hit.mockClear(); csv.mockClear() })
  it('refuses before the file is built', async () => {
    ok = false
    await expect(get('format=csv')).rejects.toMatchObject({ status: 429, code: 'rate_limited' })
    expect(csv).not.toHaveBeenCalled()
    ok = true
    expect((await get('format=csv')).status).toBe(200)
    expect(csv).toHaveBeenCalledTimes(1)
  })
  it('does not count an unknown format or the exceptions report', async () => {
    ok = false
    expect((await get('format=doc')).status).toBe(400)
    expect((await get('format=csv&exceptions=json')).status).toBe(200)
    expect(hit).not.toHaveBeenCalled()
  })
})
