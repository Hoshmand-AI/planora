import { beforeEach, describe, expect, it, vi } from 'vitest'

// One DNS TXT record proves a domain for SAML and OpenID Connect, whichever was set up first.

let org: { sso: Record<string, unknown>; saml: Record<string, unknown> }
vi.mock('@/lib/db', () => ({
  initSchema: async () => {},
  query: async (sql: string, p: unknown[]) => {
    if (/^UPDATE organizations SET sso=/.test(sql)) org.sso = JSON.parse(String(p[1]))
    if (/^SELECT sso FROM organizations WHERE id=\$1/.test(sql)) return { rows: [{ sso: org.sso }] }
    if (/^SELECT saml->>'verificationToken' AS token FROM organizations WHERE id=\$1/.test(sql)) return { rows: p[0] === 'o1' ? [{ token: org.saml.verificationToken ?? null }] : [] }
    return { rows: [] }
  },
}))
import { saveSsoConfig } from './sso'

describe('the domain verification token of OpenID Connect', () => {
  beforeEach(() => { org = { sso: {}, saml: {} } })
  it('is the one SAML already uses', async () => {
    org.saml = { verificationToken: 'saml-token' }
    expect((await saveSsoConfig('o1', { domains: ['example.com'] })).verificationToken).toBe('saml-token')
  })
  it('never changes once issued, and is new when neither has one', async () => {
    org = { sso: { verificationToken: 'oidc-token' }, saml: { verificationToken: 'saml-token' } }
    expect((await saveSsoConfig('o1', {})).verificationToken).toBe('oidc-token')
    org = { sso: {}, saml: {} }
    const first = (await saveSsoConfig('o1', {})).verificationToken
    expect(first).toMatch(/^[\w-]{16}$/)
    expect((await saveSsoConfig('o1', {})).verificationToken).toBe(first)
  })
})
