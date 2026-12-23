import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ query: vi.fn(), schedule: undefined as unknown, classification: null as string | null, plan: null as unknown }))
vi.mock('@/lib/db', () => ({ initSchema: async () => {}, query: db.query, getScheduleById: async () => db.schedule, getPlan: async (id: string) => (id === 'gone' ? undefined : { id }) }))
const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; text: string; html?: string; replyTo?: string }[] }))
vi.mock('./email', async orig => ({ ...(await orig<typeof import('./email')>()), emailConfigured: () => true, sendEmail: async (m: { to: string; subject: string; text: string }) => { mail.sent.push(m); return { sent: true, provider: 'outbox' } } }))

import { feedbackDelivery, parseFeedback, parsePlace, placeMarking, sendFeedback } from './feedback'
import { supportAddress } from './email'

const auth = { orgId: 'org1', orgName: 'Acme Builders', userId: 'u1', name: 'Ada', email: 'ada@acme.test' }
const input = { kind: 'problem' as const, message: 'The float looks wrong on A1020.', page: '/dashboard/quality', scheduleId: 's1', programId: null, from: null, include: true }
const inserted = () => db.query.mock.calls.find(c => /INSERT INTO feedback/.test(c[0]))![1] as unknown[]

beforeEach(() => {
  mail.sent.length = 0
  db.schedule = { id: 's1', name: 'Harbor Tower', version: 'Update 4' }
  db.classification = null; db.plan = null
  db.query.mockReset()
  db.query.mockImplementation(async (sql: string) => (/FROM plans p/.test(sql) ? { rows: [{ own: null, c: db.plan }], rowCount: 1 } : /FROM programs/.test(sql) ? { rows: [{}], rowCount: 1 } : /classification AS own/.test(sql) ? { rows: [{ own: db.classification, c: null }], rowCount: 1 } : { rows: [], rowCount: 0 }))
  vi.unstubAllEnvs()
})

describe('where feedback may go', () => {
  it('is emailed from the cloud, from a self-hosted install only when its operator asked, never air-gapped', () => {
    expect(feedbackDelivery(false, {})).toBe('full')
    expect(feedbackDelivery(true, {})).toBe('notice')
    expect(feedbackDelivery(false, { RUNF9_DEPLOYMENT: 'onprem' })).toBe('none')
    expect(feedbackDelivery(false, { RUNF9_DEPLOYMENT: 'onprem', RUNF9_SUPPORT_EMAIL: 'help@firm.test' })).toBe('full')
    expect(feedbackDelivery(true, { RUNF9_DEPLOYMENT: 'onprem', RUNF9_SUPPORT_EMAIL: 'help@firm.test' })).toBe('notice')
    expect(feedbackDelivery(false, { RUNF9_AIRGAPPED: 'true', RUNF9_SUPPORT_EMAIL: 'help@firm.test' })).toBe('none')
  })
  it('uses the configured support address', () => {
    expect(supportAddress({})).toBe('support@hoshmand.ai')
    expect(supportAddress({ EMAIL_REPLY_TO: 'reply@x.test' })).toBe('reply@x.test')
    expect(supportAddress({ EMAIL_REPLY_TO: 'reply@x.test', RUNF9_SUPPORT_EMAIL: 'help@x.test' })).toBe('help@x.test')
  })
})

describe('sending', () => {
  it('stores and emails an ordinary message with its page and schedule', async () => {
    expect(await sendFeedback(auth, input, 'https://runf9.ai')).toMatchObject({ emailed: true, restricted: false })
    expect(mail.sent[0].text).toContain('The float looks wrong on A1020.')
    expect(mail.sent[0].text).toContain('Harbor Tower (Update 4)')
    expect(mail.sent[0].subject).not.toMatch(/Harbor|float/)
    expect(inserted()).toContain('org1')
    expect(mail.sent[0].replyTo).toBe('ada@acme.test') // Reply answers the member, not the support mailbox
  })

  it('leaves the page and schedule out when the box is not ticked', async () => {
    await sendFeedback(auth, { ...input, include: false }, 'https://runf9.ai')
    expect(JSON.stringify([mail.sent[0], inserted()])).not.toMatch(/Harbor|dashboard\/quality/)
  })

  for (const c of ['cui', 'classified']) it(`never emails the text, the name or the sender of a message on a ${c} project, ticked or not`, async () => {
    db.classification = c
    for (const include of [true, false]) {
      mail.sent.length = 0
      expect(await sendFeedback(auth, { ...input, include }, 'https://runf9.ai')).toMatchObject({ emailed: false, restricted: true })
      expect(JSON.stringify(mail.sent)).not.toMatch(/float|Harbor|Ada|Acme|A1020/i)
      expect(mail.sent[0].replyTo).toBeUndefined()
    }
    expect(inserted()).not.toContain('Harbor Tower (Update 4)')
  })

  it('from the guide, still checks the project that was open, and names none', async () => {
    const guide = { ...input, page: '/dashboard/help' }
    await sendFeedback(auth, guide, 'https://runf9.ai')
    expect(JSON.stringify([mail.sent[0], inserted()])).not.toMatch(/Harbor|"s1"/)
    db.classification = 'cui'; mail.sent.length = 0
    expect(await sendFeedback(auth, guide, 'https://runf9.ai')).toMatchObject({ emailed: false, restricted: true })
    expect(JSON.stringify(mail.sent)).not.toMatch(/float|A1020/)
  })

  it('treats a marking in the words, or a failed lookup, as controlled', async () => {
    expect((await sendFeedback(auth, { ...input, message: 'See the CUI drawing' }, 'https://runf9.ai')).restricted).toBe(true)
    db.query.mockImplementation(async (sql: string) => { if (/classification AS own/.test(sql)) throw new Error('down'); return { rows: [], rowCount: 0 } })
    expect((await sendFeedback(auth, input, 'https://runf9.ai')).restricted).toBe(true)
    expect(JSON.stringify(mail.sent)).not.toMatch(/drawing|A1020/)
  })

  it('emails nothing from an air-gapped install', async () => {
    vi.stubEnv('RUNF9_AIRGAPPED', 'true')
    expect((await sendFeedback(auth, input, 'https://runf9.internal')).emailed).toBe(false)
    expect(mail.sent).toEqual([])
  })
})

describe('the marking of a place, as the dialog tells it', () => {
  const at = (b: Record<string, unknown>) => placeMarking(parsePlace(b), 'org1')
  it('says what is marked: the project, the one opened before, a plan', async () => {
    expect(await at({ page: '/dashboard/quality', scheduleId: 's1' })).toEqual({ restricted: false, because: null })
    db.classification = 'cui'
    expect((await at({ page: '/dashboard/quality', scheduleId: 's1' })).because).toBe('This project is marked CUI.')
    for (const page of ['/dashboard/help', '/dashboard/account', '/dashboard/history', '/dashboard/programs', '/dashboard/org', '/dashboard', undefined]) {
      expect(await at({ page, scheduleId: 's1' }), String(page)).toMatchObject({ restricted: true })
    }
    db.classification = null
    db.plan = { status: 'known', value: 'cui' }
    expect(await at({ page: '/dashboard/plan/p1' })).toEqual({ restricted: true, because: 'This plan is marked CUI.' })
    expect(await at({ page: '/dashboard/help', from: '/dashboard/plan/p1' })).toEqual({ restricted: true, because: 'The plan you last opened is marked CUI.' })
    expect((await at({ page: '/dashboard/quality', scheduleId: 's1', from: '/dashboard/plan/p1' })).restricted).toBe(false)
  })
  it('counts what is no longer there as controlled, and does not say why', async () => {
    db.schedule = undefined
    const gone = { restricted: true, because: 'RunF9 cannot check the marking of the project you last opened, so it counts as controlled.' }
    expect(await at({ page: '/dashboard', scheduleId: 's1' })).toEqual(gone)
    db.classification = 'cui' // a project behind a wall reads the same as one that was deleted
    expect(await at({ page: '/dashboard', scheduleId: 's1' })).toEqual(gone)
    expect((await at({ page: '/dashboard/help', from: '/dashboard/plan/gone' })).because).toBe('RunF9 cannot check the marking of the plan you last opened, so it counts as controlled.')
  })
})

describe('reading a request', () => {
  it('takes out control characters, which the database refuses, and keeps lines and tabs', () => {
    expect(parseFeedback({ ...input, message: 'a\u0000b\u0007\r\nc\td\u001b' }).message).toBe('ab\nc\td')
    expect(() => parseFeedback({ ...input, message: '\u0000\u0001' })).toThrow(/few words/)
    expect(parseFeedback({ ...input, message: 'x'.repeat(4000) + '\u0000' }).message).toHaveLength(4000)
    expect(parseFeedback({ ...input, scheduleId: 's\u00001' }).scheduleId).toBe('s1')
  })
  it('keeps the master schedule an address names, and only that', () => {
    expect(parsePlace({ page: '/dashboard/programs?program=pr1&q=secret' })).toMatchObject({ page: '/dashboard/programs', programId: 'pr1' })
    expect(parsePlace({ page: '/dashboard/help', from: 'https://evil.test/dashboard/programs?program=x' }).from).toBeNull()
  })
  it('keeps the page\'s path only and refuses what is not a RunF9 page', () => {
    expect(parseFeedback({ ...input, page: '/dashboard/ask?q=secret#x' }).page).toBe('/dashboard/ask')
    expect(parseFeedback({ ...input, page: 'https://evil.test/dashboard' }).page).toBeNull()
    expect(parseFeedback({ ...input, page: 7 }).page).toBeNull()
  })
  it('refuses an unknown kind, an empty message and one that is too long', () => {
    expect(() => parseFeedback({ ...input, kind: 'rant' })).toThrow(/Problem, Idea or Question/)
    expect(() => parseFeedback({ ...input, message: '  ' })).toThrow()
    expect(() => parseFeedback({ ...input, message: 'x'.repeat(4001) })).toThrow(/4,000/)
    expect(parseFeedback({ ...input, include: 'yes' }).include).toBe(false)
  })
})
