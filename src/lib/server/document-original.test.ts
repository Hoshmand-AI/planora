import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DocumentRejected } from '@/lib/rag/extract'

// The original kept in the firm's own storage: a second upload of the same file on the same day has the same
// object key, so a refused upload must never delete the copy an earlier document points at.

const audit = vi.fn(async () => {})
const ingest = vi.fn(async (): Promise<unknown> => ({ document: { id: 'd2', title: 'Spec' }, flaggedChunks: [] }))
const del = vi.fn(async () => {})
let recorded: { connection: string; key: string }[] = [], lookupFails = false
vi.mock('@/lib/server/api', () => ({
  api: (_o: unknown, h: unknown) => h, json: (b: unknown) => Response.json(b),
  ApiError: class extends Error { constructor(readonly status: number, m: string, readonly code?: string) { super(m) } },
}))
vi.mock('@/lib/server/audit', () => ({ audit: () => audit() }))
vi.mock('@/lib/server/rate-limit', async orig => ({ ...(await orig<typeof import('./rate-limit')>()), hit: async () => ({ ok: true }) }))
vi.mock('@/lib/rag/scope', () => ({ projectScope: async () => ({ schedule: { id: 's1' } }), projectClassification: async () => null, auditTarget: () => ({}) }))
vi.mock('@/lib/db', () => ({
  initSchema: async () => {}, withTransaction: vi.fn(),
  query: async (sql: string, p: unknown[]) => {
    if (!/^SELECT 1 FROM project_documents/.test(sql)) return { rows: [] }
    if (lookupFails) throw new Error('connection lost')
    expect(sql).not.toMatch(/deleted_at/) // a deleted document's record still counts
    return { rows: recorded.filter(r => p[0] === 'o1' && p[1] === r.connection && p[2] === r.key) }
  },
}))
vi.mock('@/lib/rag/store', async orig => ({ ...(await orig<typeof import('@/lib/rag/store')>()), ingestDocument: () => ingest() }))
vi.mock('@/lib/storage/upload-source', () => ({
  keepInTarget: async () => ({ client: { del } }), readUploadSource: async () => ({ fileName: 'spec.pdf', bytes: Buffer.from('x'), from: null }),
  keepOriginal: async () => ({ connectionId: 'c1', objectKey: 'runf9/documents/k', location: 'l' }),
}))

import { POST } from '@/app/api/schedules/[id]/documents/route'
const upload = () => {
  const form = new FormData(); form.set('docType', 'contract')
  return (POST as unknown as (r: Request, c: unknown) => Promise<Response>)(new Request('http://x/api', { method: 'POST', body: form }), { params: { id: 's1' }, auth: { orgId: 'o1', userId: 'u1', role: 'owner' } })
}

describe('a document upload that is refused', () => {
  beforeEach(() => { recorded = []; lookupFails = false; del.mockClear(); ingest.mockClear(); audit.mockReset() })

  it('as a duplicate never deletes the kept original', async () => {
    ingest.mockRejectedValueOnce(new DocumentRejected('This exact file is already attached here.', 'duplicate'))
    await expect(upload()).rejects.toMatchObject({ status: 409, code: 'duplicate' })
    // Two uploads at once: the second one fails on the unique index instead.
    ingest.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }))
    await expect(upload()).rejects.toThrow('duplicate key')
    expect(del).not.toHaveBeenCalled()
  })
  it('for another reason keeps a copy that a document records, or when that cannot be checked', async () => {
    recorded = [{ connection: 'c1', key: 'runf9/documents/k' }]
    ingest.mockRejectedValueOnce(new DocumentRejected('Full.', 'too_many_documents'))
    await expect(upload()).rejects.toMatchObject({ status: 400 })
    recorded = []; lookupFails = true
    ingest.mockRejectedValueOnce(new DocumentRejected('Full.', 'too_many_documents'))
    await expect(upload()).rejects.toMatchObject({ status: 400 })
    expect(del).not.toHaveBeenCalled()
  })
  it('takes back a copy no document records', async () => {
    recorded = [{ connection: 'c1', key: 'runf9/documents/another' }]
    ingest.mockRejectedValueOnce(new DocumentRejected('No usable text.', 'empty'))
    await expect(upload()).rejects.toMatchObject({ status: 400 })
    expect(del).toHaveBeenCalledWith('runf9/documents/k')
  })
  it('keeps the copy when the document was added and a later step fails', async () => {
    audit.mockRejectedValueOnce(new Error('audit unavailable'))
    await expect(upload()).rejects.toThrow('audit unavailable')
    expect(del).not.toHaveBeenCalled()
  })
})
