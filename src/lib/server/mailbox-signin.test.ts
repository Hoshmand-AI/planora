import { afterEach, describe, expect, it, vi } from 'vitest'
import { encrypt } from './crypto'

// The sign-in service is shared with cloud storage; a mailbox that stops must say what helps the mailbox.

vi.mock('@/lib/db', () => ({
  initSchema: async () => {}, getScheduleById: vi.fn(), getScheduleSeries: vi.fn(),
  query: async (sql: string) => ({ rows: /FROM project_mailboxes/.test(sql) ? [{ id: 'm1', created_by: 'u1', sync_cursor: '2026-12-01T00:00:00Z', secret: encrypt(JSON.stringify({ refreshToken: 'r' })) }] : /FROM users/.test(sql) ? [{ id: 'u1', role: 'owner' }] : [] }),
}))
import { syncMailbox } from './project-mailbox'

const azure = { RUNF9_AZURE_CLIENT_ID: 'cid', RUNF9_AZURE_CLIENT_SECRET: 'csecret' }
const status = async (env: Record<string, string>, error = '') => {
  vi.stubGlobal('fetch', async () => Response.json({ error }, { status: 400 }))
  return (await syncMailbox('o1', 'm1', env)).status
}

describe('a mailbox whose sign-in no longer works', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  it('expired or revoked: disconnect it and connect it again', async () => {
    expect(await status(azure, 'invalid_grant')).toBe('Stopped: the Microsoft sign-in has expired or was revoked. Disconnect the mailbox and connect it again.')
  })
  it('sign-in taken off this server: no storage advice', async () => {
    expect(await status({})).toBe('Stopped: Microsoft sign-in is no longer set up on this RunF9.')
  })
  it('any other failure keeps its own reason', async () => {
    expect(await status(azure, 'invalid_client')).toBe('Stopped: The sign-in service refused the request (invalid_client).')
    expect(await status({ ...azure, RUNF9_AIRGAPPED: 'true' })).toMatch(/outside your network/)
  })
})
