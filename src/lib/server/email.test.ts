import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendEmail } from './email'

const mail = { to: 'support@x.test', subject: 'S', text: 'T' }
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('who an answer reaches', () => {
  it('the outbox: the address given, else the support address', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'))
    vi.stubEnv('RESEND_API_KEY', ''); vi.stubEnv('POSTMARK_TOKEN', ''); vi.stubEnv('RUNF9_EMAIL_OUTBOX', dir); vi.stubEnv('EMAIL_REPLY_TO', 'support@x.test')
    try {
      await sendEmail({ ...mail, subject: 'a', replyTo: 'ada@acme.test' }); await sendEmail({ ...mail, subject: 'b' })
      const sent = fs.readdirSync(dir).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).sort((a, b) => a.subject.localeCompare(b.subject))
      expect(sent.map(m => m.replyTo)).toEqual(['ada@acme.test', 'support@x.test'])
    } finally { fs.rmSync(dir, { recursive: true }) }
  })
  for (const [key, field] of [['RESEND_API_KEY', 'reply_to'], ['POSTMARK_TOKEN', 'ReplyTo']] as const) it(`${key}: sends it as ${field}`, async () => {
    const calls: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', async (_u: string, i: { body: string }) => { calls.push(JSON.parse(i.body)); return new Response('{}') })
    vi.stubEnv('RESEND_API_KEY', ''); vi.stubEnv('POSTMARK_TOKEN', ''); vi.stubEnv(key, 'k'); vi.stubEnv('EMAIL_REPLY_TO', 'support@x.test'); vi.stubEnv('RUNF9_AIRGAPPED', ''); vi.stubEnv('RUNF9_DEPLOYMENT', '')
    await sendEmail({ ...mail, replyTo: 'ada@acme.test' }); await sendEmail(mail)
    expect(calls.map(c => c[field])).toEqual(['ada@acme.test', 'support@x.test'])
  })
})
