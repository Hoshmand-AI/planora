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
const A = `org_helpA_${run}`, B = `org_helpB_${run}`, C = `org_helpC_${run}`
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
    for (const o of [A, B, C]) {
      await db.query("INSERT INTO organizations (id, name, plan) VALUES ($1,$1,'free')", [o])
      await db.query(`INSERT INTO users (id, email, name, password_hash, org_id, role) VALUES ($1,$2,'Uma','x',$3,'owner')`, [`u_${o}`, `${o}@firm.test`, o])
    }
  }, 60_000)
  afterAll(async () => {
    if (!db) return
    for (const o of [A, B, C]) await db.deleteOrganization(o, { id: 'test', email: 'test@example.com' }).catch(() => {})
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

  it('a marking on one upload covers every update of the project, open or opened last', async () => {
    org = C
    const id = async (text: string, fields = {}) => String((await send(text, fields)).data.schedule.id)
    // Only the baseline is marked: the next upload stores no marking of its own.
    const baseline = await id(file('Depot', '2026-03-02'), { classification: 'cui' })
    const update = await id(file('Depot', '2026-04-02'))
    const other = randomUUID()
    const stored = (await db.query('SELECT id, version, classification, project_key FROM schedules WHERE org_id=$1 AND id = ANY($2)', [C, [baseline, update]])).rows
    expect(stored.find(r => r.id === update)).toMatchObject({ version: 'Update 1', classification: null })
    const key = stored[0].project_key
    const at = (scheduleId: string, page: string, o = C) => feedback.placeMarking(feedback.parsePlace({ page, scheduleId }), o)
    for (const s of [baseline, update]) {
      expect(await at(s, '/dashboard/project')).toEqual({ restricted: true, because: 'This project is marked CUI.' })
      expect(await at(s, '/dashboard/help')).toEqual({ restricted: true, because: 'The project you last opened is marked CUI.' })
    }
    // What is sent from the update holds back the text and the name.
    const auth = { orgId: C, orgName: 'Firm', userId: `u_${C}`, name: 'Uma', email: `${C}@firm.test` }
    const sent = await feedback.sendFeedback(auth, feedback.parseFeedback({ kind: 'problem', message: 'Float looks wrong', page: '/dashboard/project', scheduleId: update, include: true }), 'https://runf9.test')
    expect(sent).toMatchObject({ restricted: true, emailed: false })
    expect((await db.query('SELECT schedule_name, restricted FROM feedback WHERE id=$1 AND org_id=$2', [sent.id, C])).rows[0]).toEqual({ schedule_name: null, restricted: true })

    // The same project name in another workspace, or in another firm, is another project.
    await db.query(`INSERT INTO schedules (id, user_id, org_id, name, version, source_type, file_name, uploaded_at, project_key, workspace_id)
      SELECT $1, user_id, org_id, name, version, source_type, file_name, uploaded_at, project_key, 'w2' FROM schedules WHERE id=$2 AND org_id=$3`, [other, update, C])
    expect((await at(other, '/dashboard/project')).restricted).toBe(false)
    expect((await at(update, '/dashboard/project', A)).restricted).toBe(false)
    // Uploads filed under no project do not mark each other.
    await db.query("UPDATE schedules SET project_key='' WHERE org_id=$1 AND id = ANY($2)", [C, [baseline, update]])
    expect((await at(update, '/dashboard/project')).restricted).toBe(false)
    expect((await at(baseline, '/dashboard/project')).restricted).toBe(true)

    // A plan behind any upload counts like a marking on it.
    await db.query('UPDATE schedules SET project_key=$3, classification=NULL WHERE org_id=$1 AND id = ANY($2)', [C, [baseline, update], key])
    expect((await at(update, '/dashboard/project')).restricted).toBe(false)
    const plan = randomUUID()
    await db.query(`INSERT INTO plans (id, org_id, user_id, name, answers) VALUES ($1,$2,$3,'Depot',$4)`, [plan, C, `u_${C}`, JSON.stringify({ 'security.classification': { status: 'known', value: 'classified' } })])
    await db.query('UPDATE schedules SET plan_id=$1 WHERE id=$2 AND org_id=$3', [plan, baseline, C])
    expect((await at(update, '/dashboard/project')).because).toBe('This project is marked classified.')
  })
})
