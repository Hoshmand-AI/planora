import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { dataCenterSeries } from '@/lib/planning/sample-datacenter'

// The sample against a plan's upload limit, an older update added behind the current one, and the security marking
// of what feedback is written on, against a real Postgres when HELP_TEST_DATABASE_URL is set (CI sets it).
//   HELP_TEST_DATABASE_URL=postgres://… npx vitest run src/lib/server/help.db.test.ts

const URL_ = process.env.HELP_TEST_DATABASE_URL
if (URL_) process.env.DATABASE_URL = URL_
const run = randomUUID().slice(0, 8)
const A = `org_helpA_${run}`, B = `org_helpB_${run}`
let org = A

vi.mock('@/lib/auth', async orig => ({
  ...(await orig<typeof import('@/lib/auth')>()),
  getAuthContext: async () => ({
    userId: `u_${org}`, email: `${org}@firm.test`, name: 'Uma', orgId: org, orgName: 'Firm', role: 'owner', sessionId: 's1',
    settings: (await import('./settings')).normalizeSettings({}), plan: 'free', sessionMethod: 'password', mfaEnabled: true, mfaSetupRequired: false, emailVerified: true,
  }),
}))
vi.mock('./rate-limit', async orig => ({ ...(await orig<typeof import('./rate-limit')>()), hit: async () => ({ ok: true, remaining: 100, retryAfterSec: 0 }) }))
vi.mock('./maintenance', () => ({ maybeRunMaintenance: async () => {} }))

const file = (project: string, dataDate: string, days = 5) => ['ERMHDR\t19.12\t2026-03-24\tProject\tadmin\tPrimavera', '%T\tPROJECT', '%F\tproj_id\tproj_short_name\tlast_recalc_date\tplan_start_date', `%R\t1\t${project}\t${dataDate} 00:00\t2026-03-02 00:00`,
  '%T\tTASK', '%F\ttask_id\tproj_id\ttask_code\ttask_name\ttask_type\tstatus_code\ttarget_drtn_hr_cnt\tremain_drtn_hr_cnt', `%R\t100\t1\tA10\tExcavate\tTT_Task\tTK_NotStart\t${days * 8}\t${days * 8}`, `%R\t101\t1\tA20\tFootings\tTT_Task\tTK_NotStart\t40\t40`,
  '%T\tTASKPRED', '%F\ttask_pred_id\ttask_id\tpred_task_id\tproj_id\tpred_proj_id\tpred_type\tlag_hr_cnt', '%R\t1\t101\t100\t1\t1\tPR_FS\t0', '%E'].join('\r\n')

describe.skipIf(!URL_)('help on Postgres', () => {
  let db: typeof import('@/lib/db'), route: typeof import('@/app/api/schedules/route'), feedback: typeof import('./feedback')
  const send = async (text: string, fields: Record<string, string> = {}) => {
    const form = new FormData()
    form.set('file', new File([text], 'x.xer'))
    for (const [k, v] of Object.entries(fields)) form.set(k, v)
    const res = await route.POST(new NextRequest('http://localhost/api/schedules', { method: 'POST', body: form }))
    return { status: res.status, data: await res.json() }
  }
  beforeAll(async () => {
    db = await import('@/lib/db'); await db.initSchema()
    route = await import('@/app/api/schedules/route'); feedback = await import('./feedback')
    for (const o of [A, B]) {
      await db.query("INSERT INTO organizations (id, name, plan) VALUES ($1,$1,'free')", [o])
      await db.query(`INSERT INTO users (id, email, name, password_hash, org_id, role) VALUES ($1,$2,'Uma','x',$3,'owner')`, [`u_${o}`, `${o}@firm.test`, o])
    }
  }, 60_000)
  afterAll(async () => {
    if (!db) return
    for (const o of [A, B]) await db.deleteOrganization(o, { id: 'test', email: 'test@example.com' }).catch(() => {})
    await db.closePool()
  })

  it('a free organization at its limit still opens the sample, and files named like it are not free without end', async () => {
    org = A
    for (const n of [1, 2, 3]) expect((await send(file(`P${n}`, '2026-03-02'))).status).toBe(200)
    expect((await send(file('P4', '2026-03-02'))).status).toBe(402)
    for (const f of dataCenterSeries('2026-12-23')) expect((await send(f.xer, { version: f.version })).status, f.version).toBe(200)
    expect(await db.countUploadedSchedules(A)).toBe(3)
    const forged = await send(file('Sample: Hyperscale Data Center (60 MW)', '2026-03-02', 9))
    expect(forged.status).toBe(402)
    expect(forged.data.error).toMatch(/More than 3 uploaded schedules/)
    expect(await db.countUploadedSchedules(A)).toBe(3)
  }, 60_000)

  it('an older update is labelled as one, not as the next', async () => {
    org = B
    expect((await send(file('Tower', '2026-12-23'))).data.schedule.version).toBe('Baseline')
    const older = await send(file('Tower', '2026-11-23'))
    expect(older.data.schedule.version).toBe('Earlier update')
    expect(older.data.summary.warnings[0]).toMatch(/earlier than "Baseline" \(12\/23\/2026\), so it was added as an earlier update/)
  })

  it('a master schedule is as controlled as the projects in it', async () => {
    const programs = await import('./programs')
    const [s] = (await db.query("SELECT id FROM schedules WHERE org_id=$1 AND version='Baseline'", [B])).rows
    const by = { userId: `u_${B}`, name: 'Uma' }
    const [p, empty] = [(await programs.createProgram(B, 'Works', by))!, (await programs.createProgram(B, 'Other', by))!]
    await programs.addProgramProject(B, p.id, { projectKey: 'tower', sector: null, location: null, contractor: null })
    const place = (page: string, from?: string) => feedback.placeMarking(feedback.parsePlace({ page, from }), B)
    expect((await place(`/dashboard/programs?program=${p.id}`)).restricted).toBe(false)
    await db.query("UPDATE schedules SET classification='cui' WHERE id=$1 AND org_id=$2", [s.id, B])
    expect(await place(`/dashboard/programs?program=${p.id}`)).toEqual({ restricted: true, because: 'This master schedule holds a project marked CUI.' })
    expect((await place(`/dashboard/programs?program=${empty.id}`)).restricted).toBe(false)
    expect((await place('/dashboard/programs')).restricted).toBe(true) // not known which one
    expect((await place('/dashboard/help', `/dashboard/programs?program=${p.id}`)).because).toBe('The master schedule you last opened holds a project marked CUI.')
    // A workspace is part of the key a project is filed under.
    await db.query("UPDATE schedules SET workspace_id='w1' WHERE org_id=$1", [B])
    expect((await place(`/dashboard/programs?program=${p.id}`)).restricted).toBe(false)
    await programs.addProgramProject(B, empty.id, { projectKey: 'ws:w1|tower', sector: null, location: null, contractor: null })
    expect((await place(`/dashboard/programs?program=${empty.id}`)).restricted).toBe(true)
    // Another firm learns nothing from the id.
    expect((await feedback.placeMarking(feedback.parsePlace({ page: `/dashboard/programs?program=${empty.id}` }), A)).restricted).toBe(false)
  })
})
