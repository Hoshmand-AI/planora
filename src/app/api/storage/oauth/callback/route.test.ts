import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Where a mailbox sign-in ends: on the project it was started from, with the outcome in the address.
const state = vi.hoisted(() => ({ cookie: {} as Record<string, unknown>, created: { id: 'box-1' } as Record<string, unknown> }))
vi.mock('@/lib/server/api', () => ({
  ApiError: class ApiError extends Error { constructor(public status: number, message: string) { super(message) } },
  api: (_o: unknown, handler: (req: NextRequest, ctx: unknown) => Promise<Response>) => (req: NextRequest) => handler(req, { auth: { orgId: 'org-1', userId: 'user-1' } }),
}))
vi.mock('@/lib/server/audit', () => ({ audit: vi.fn(), auditQuietly: vi.fn() }))
vi.mock('@/lib/server/crypto', () => ({ decrypt: () => JSON.stringify(state.cookie) }))
vi.mock('@/lib/storage/cloud-auth', () => ({ finishOAuth: async () => ({ accessToken: 'a', refreshToken: 'r' }), STORAGE_OAUTH_COOKIE: 'storage' }))
vi.mock('@/lib/storage/providers', () => ({ StorageError: class extends Error {} }))
vi.mock('@/lib/storage/store', () => ({}))
vi.mock('@/lib/server/project-mailbox', () => ({
  MAIL_OAUTH_COOKIE: 'mail', MAIL_SCOPE: '', MailboxError: class extends Error {}, syncMailbox: vi.fn(),
  describeMailbox: async () => ({ address: 'pm@contoso.example', folderId: 'f', folderName: 'RunF9 Project' }),
  createMailbox: async () => state.created,
}))
import { GET } from './route'

const finish = async (query = 'code=c&state=s') => {
  const res = await (GET as unknown as (req: NextRequest) => Promise<Response>)(new NextRequest(`https://app.example/api/storage/oauth/callback?${query}`, { headers: { cookie: 'mail=x' } }))
  return new URL(res.headers.get('location')!)
}

describe('the end of a project mailbox sign-in', () => {
  beforeEach(() => {
    state.created = { id: 'box-1' }
    state.cookie = { orgId: 'org-1', userId: 'user-1', scheduleId: 'sch 1', folder: 'RunF9 Project', state: 's', exp: Date.now() + 60_000 }
  })
  it('returns to the project it was started from', async () => {
    const to = await finish()
    expect(to.pathname + to.search).toBe('/dashboard/documents?mailbox=connected&folder=RunF9%20Project&schedule=sch%201')
  })
  it('a failed one does too, with the reason', async () => {
    state.created = { error: 'This folder is already connected.' }
    const to = await finish()
    expect(to.searchParams.get('mailbox_error')).toBe('This folder is already connected.')
    expect(to.searchParams.get('schedule')).toBe('sch 1')
  })
  it('names no project to someone who did not start it', async () => {
    state.cookie.userId = 'user-2'
    const to = await finish()
    expect(to.searchParams.get('mailbox_error')).toMatch(/started by someone else/)
    expect(to.searchParams.has('schedule')).toBe(false)
  })
})
