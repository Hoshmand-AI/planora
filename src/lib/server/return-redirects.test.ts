import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Behind a reverse proxy the request's own address is an internal one: every page a sign-in or an email link comes
// back to must be on the public address (APP_URL).

vi.mock('@/lib/server/api', () => ({ api: (_o: unknown, h: unknown) => h, publicApi: (h: unknown) => h, ApiError: class extends Error { constructor(readonly status: number, m: string) { super(m) } } }))
vi.mock('@/lib/server/audit', () => ({ audit: async () => {}, auditQuietly: async () => {} }))
vi.mock('@/lib/server/log', () => ({ log: () => {} }))
vi.mock('@/lib/db', () => ({ getUserById: async () => undefined, getUserByEmail: async () => ({ id: 'u1', email: 'a@firm.test', orgId: 'o1', role: 'viewer' }), createUser: vi.fn(), query: vi.fn(), initSchema: vi.fn() }))
vi.mock('@/lib/auth', () => ({ createSession: async () => ({ token: 't', expiresAt: new Date(), sessionId: 's' }), setSessionCookie: () => {}, hashPassword: vi.fn() }))
vi.mock('@/lib/server/beta', () => ({ assertBetaAccess: async () => {} }))
vi.mock('@/lib/server/sso', () => ({ finishSso: async (q: URLSearchParams) => { if (!q.get('code')) throw new Error('no'); return { orgId: 'o1', email: 'a@firm.test', name: 'A', subject: 's', config: { issuer: 'i', defaultRole: 'viewer' } } } }))
let limited = false
vi.mock('@/app/api/auth/verify/limit', () => ({ rateLimitedIp: async () => limited }))
vi.mock('@/lib/server/email-verification', () => ({ consumeVerificationToken: async (t: string) => (t === 'good' ? 'u1' : null), markEmailVerified: async () => {} }))

type Handler = (req: NextRequest, ctx: unknown) => Promise<Response>
const mail = JSON.stringify({ orgId: 'o1', userId: 'u1', state: 'st', exp: 0 })
vi.mock('@/lib/server/crypto', async orig => ({ ...(await orig<typeof import('./crypto')>()), decrypt: (s: string) => { if (!s) throw new Error('empty'); return s === 'mail' ? mail : s } }))
const where = async (route: Promise<{ GET: unknown }>, path: string, cookie = '') =>
  (await ((await route).GET as Handler)(new NextRequest(`https://localhost:3000${path}`, { headers: cookie ? { cookie } : {} }), { params: {}, auth: { orgId: 'o1', userId: 'u1' } })).headers.get('location')

const all = async () => {
  const verify = '/api/auth/verify', sso = '/api/auth/sso/callback', storage = '/api/storage/oauth/callback'
  const out = [
    await where(import('@/app/api/auth/verify/route'), `${verify}?token=good`), await where(import('@/app/api/auth/verify/route'), `${verify}?token=bad`),
    await where(import('@/app/api/auth/sso/callback/route'), `${sso}?code=c`), await where(import('@/app/api/auth/sso/callback/route'), sso),
    await where(import('@/app/api/storage/oauth/callback/route'), storage), await where(import('@/app/api/storage/oauth/callback/route'), `${storage}?state=st`, 'runf9-mail-oauth=mail'),
  ]
  limited = true
  out.push(await where(import('@/app/api/auth/verify/route'), `${verify}?token=good`))
  return out.map(u => u!.replace(/=[^=&#]{12,}/g, '=…'))
}
const paths = ['/dashboard/account?verified=1', '/auth?verified=0', '/dashboard', '/auth?sso_error=…', '/dashboard/org?storage_error=…#cloud-storage', '/dashboard/documents?mailbox_error=…', '/auth?verified=0']

describe('where a sign-in or email link comes back to', () => {
  beforeEach(() => { limited = false })
  afterEach(() => { vi.unstubAllEnvs() })
  it('is the public address when APP_URL is set', async () => {
    vi.stubEnv('APP_URL', 'https://runf9.example.internal')
    expect(await all()).toEqual(paths.map(p => `https://runf9.example.internal${p}`))
  })
  it('is the address of the request without APP_URL', async () => {
    vi.stubEnv('APP_URL', '')
    expect(await all()).toEqual(paths.map(p => `https://localhost:3000${p}`))
  })
})
