import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { fileNameOf } from '@/lib/content-disposition'
import { generateSchedule } from '@/lib/planning/generator'

// What each person may get, on a real Postgres: risk results by whose firm history they rest on, downloads and their
// audit entries, settings changed together, workspaces of updates, and complete exports.
//   UPLOAD_TEST_DATABASE_URL=postgres://… npx vitest run src/lib/server/access.db.test.ts

const URL_ = process.env.UPLOAD_TEST_DATABASE_URL
if (URL_) process.env.DATABASE_URL = URL_
const run = randomUUID().slice(0, 8)
const ORG = `org_acc_${run}`, OWNER = `u_own_${run}`, MEMBER = `u_mem_${run}`
let who: 'owner' | 'scheduler' = 'owner'

vi.mock('@/lib/auth', async orig => ({
  ...(await orig<typeof import('@/lib/auth')>()),
  getAuthContext: async () => ({
    userId: who === 'owner' ? OWNER : MEMBER, email: `${who}@firm.test`, name: 'Uma', orgId: ORG, orgName: 'Firm', role: who, sessionId: 's1',
    settings: (await import('./settings')).normalizeSettings({}), plan: 'enterprise', sessionMethod: 'password', mfaEnabled: true, mfaSetupRequired: false, emailVerified: true,
  }),
}))
vi.mock('./rate-limit', async orig => ({ ...(await orig<typeof import('./rate-limit')>()), hit: async () => ({ ok: true, remaining: 100, retryAfterSec: 0 }) }))
vi.mock('./maintenance', () => ({ maybeRunMaintenance: async () => {} }))

const TRADES = ['Excavate footings', 'Pour concrete slab', 'Erect structural steel', 'Install roofing', 'Metal stud framing', 'Hang drywall', 'Paint walls', 'Rough-in electrical']
const day = (n: number) => new Date(Date.UTC(2026, 0, 5 + n)).toISOString().slice(0, 10)
/** A chain of trades; `done` with actuals that took three times the plan. `n` makes each file its own project. */
const csv = (n: string, done = false) => ['Activity ID,Activity Name,Duration,Start,Finish,Baseline Start,Baseline Finish,Actual Start,Actual Finish,% Complete,Predecessors',
  ...TRADES.map((t, i) => [`${n}${i}`, t, 5, day(i * (done ? 21 : 7)), day(i * (done ? 21 : 7) + (done ? 18 : 4)), day(i * 7), day(i * 7 + 4), done ? day(i * 21) : '', done ? day(i * 21 + 18) : '', done ? 100 : 0, i ? `${n}${i - 1}` : ''].join(','))].join('\n')

describe.skipIf(!URL_)('what each member gets', () => {
  let db: typeof import('@/lib/db'), schedules: typeof import('@/app/api/schedules/route'), exporting: typeof import('@/app/api/schedules/[id]/export/route')
  let risk: typeof import('@/app/api/schedules/[id]/risk/route'), planRisk: typeof import('@/app/api/plans/[id]/risk/route')
  let wall: string
  const send = async (name: string, text: string, fields: Record<string, string> = {}) => {
    const form = new FormData()
    form.set('file', new File([text], name))
    for (const [k, v] of Object.entries({ projectType: 'warehouse_industrial', ...fields })) form.set(k, v)
    const res = await schedules.POST(new NextRequest('http://localhost/api/schedules', { method: 'POST', body: form }))
    return { status: res.status, data: await res.json() }
  }
  const patch = async (body: unknown) => {
    const res = await schedules.PATCH(new NextRequest('http://localhost/api/schedules', { method: 'PATCH', body: JSON.stringify(body) }))
    return { status: res.status, data: await res.json() }
  }
  const audits = async (action: string, id: string) => (await db.query('SELECT detail FROM audit_events WHERE org_id=$1 AND action=$2 AND target_id=$3', [ORG, action, id])).rows
  const ask = async (route: { GET: typeof risk.GET }, id: string, as: typeof who) => {
    who = as
    const res = await route.GET(new NextRequest(`http://localhost/api/x/${id}/risk`), { params: Promise.resolve({ id }) })
    const text = await res.text()
    expect(res.status, text.slice(0, 200)).toBe(200)
    return { p80: JSON.parse(text).percentiles.p80 as string, history: /Firm history: actual/.test(text) }
  }

  beforeAll(async () => {
    db = await import('@/lib/db')
    schedules = await import('@/app/api/schedules/route')
    exporting = await import('@/app/api/schedules/[id]/export/route')
    risk = await import('@/app/api/schedules/[id]/risk/route')
    planRisk = await import('@/app/api/plans/[id]/risk/route')
    await db.initSchema()
    await db.query('INSERT INTO organizations (id, name) VALUES ($1,$1)', [ORG])
    for (const [id, role] of [[OWNER, 'owner'], [MEMBER, 'scheduler']]) await db.query(`INSERT INTO users (id, email, name, password_hash, org_id, role) VALUES ($1,$2,'T','x',$3,$4)`, [id, `${id}@example.com`, ORG, role])
    wall = (await (await import('./workspaces')).createWorkspace(ORG, { name: `Matter ${run}`, walled: true, createdBy: OWNER })).id
    for (const n of ['H', 'J']) expect((await send(`walled-${n}.csv`, csv(n, true), { workspaceId: wall })).status).toBe(200)
  })
  beforeEach(() => { who = 'owner' })

  describe('risk results rest on the firm history the caller may see', () => {
    const upload = async (n: string) => (await send(`open-${n}.csv`, csv(n))).data.schedule.id as string
    const plan = async () => {
      const known = (value: unknown) => ({ status: 'known', value, by: 'T', at: '2026-01-15T00:00:00Z' })
      const answers = Object.fromEntries(Object.entries({ 'project.type': 'warehouse_industrial', 'project.state': 'CA', 'project.gross_sqft': 110000, 'project.stories': 1, 'project.target_start': '2026-11-02', 'history.use': true }).map(([k, v]) => [k, known(v)])) as never
      const p = await db.createPlan({ id: randomUUID(), orgId: ORG, userId: OWNER, name: 'P' })
      return (await db.savePlan({ ...p, answers, generated: generateSchedule({ answers, today: '2026-01-15' }) })).id
    }
    for (const [what, route, make] of [['an uploaded schedule', () => risk, upload], ['a plan', () => planRisk, plan]] as const) {
      it(`${what}: whoever opens it first, nobody gets another's result`, async () => {
        const a = await make('A'), b = await make('B')
        const memberFirst = await ask(route(), a, 'scheduler'), ownerSecond = await ask(route(), a, 'owner')
        const ownerFirst = await ask(route(), b, 'owner'), memberSecond = await ask(route(), b, 'scheduler')
        for (const m of [memberFirst, memberSecond]) expect(m.history).toBe(false)
        for (const o of [ownerFirst, ownerSecond]) expect(o.history).toBe(true)
        expect(ownerSecond.p80 > memberFirst.p80 && ownerFirst.p80 > memberSecond.p80).toBe(true)
        // At the same moment too, while one run is still going.
        const c = await make('C'), owner = ask(route(), c, 'owner')
        await new Promise(r => setTimeout(r, 5))
        expect([(await ask(route(), c, 'scheduler')).history, (await owner).history]).toEqual([false, true])
      }, 60_000)
    }
    it('a completed project added later changes the result', async () => {
      const id = await upload('D'), before = await ask(risk, id, 'scheduler')
      who = 'owner'
      for (const n of ['K', 'L']) await send(`done-${n}.csv`, csv(n, true))
      const after = await ask(risk, id, 'scheduler')
      expect(before.history).toBe(false)
      expect(after.history).toBe(true)
      expect(after.p80 > before.p80).toBe(true)
    }, 60_000)
  })

  it('gives back the original file under its own name, whatever letters it has', async () => {
    const names = ['Baseline – Rev 2.csv', 'Harbor “Tower”.csv', '工程.csv', 'Zürich.csv', "O'Brien (final) 100%.csv", 'plain.csv']
    for (const [i, name] of names.entries()) {
      const text = csv(`N${i}`), { data } = await send(name, text)
      const res = await exporting.GET(new NextRequest(`http://localhost/api/schedules/x/export?format=original`), { params: Promise.resolve({ id: data.schedule.id }) })
      expect(res.status, name).toBe(200)
      expect(fileNameOf(res.headers.get('content-disposition'))).toBe(name)
      expect(createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex')).toBe(createHash('sha256').update(text).digest('hex'))
      expect(await audits('schedule.download_original', data.schedule.id)).toHaveLength(1)
    }
  }, 30_000)

  it('a refused change of settings changes nothing, and an accepted one everything', async () => {
    const { id } = (await send('set.csv', csv('S'))).data.schedule
    const now = async () => (await db.query('SELECT version, data_date, finish_milestone_id, required_finish, upload_origin, region FROM schedules WHERE id=$1', [id])).rows[0]
    const before = await now(), good = { id, version: 'Mine', dataDate: '2026-01-05', origin: 'own', region: 'ca', finishMilestoneId: 'S7' }
    for (const bad of [{ requiredFinish: '2027-02-30' }, { baselineScheduleId: 'nope' }, { finishMilestoneId: 'nope' }]) {
      expect((await patch({ ...good, ...bad })).status).toBe(400)
      expect(await now()).toEqual(before)
    }
    for (const a of ['relabel', 'data_date', 'finish_milestone', 'origin', 'tag']) expect(await audits(`schedule.${a}`, id)).toEqual([])
    expect((await patch({ ...good, requiredFinish: '2027-02-26' })).status).toBe(200)
    expect(await now()).toEqual({ version: 'Mine', data_date: '2026-01-05', finish_milestone_id: 'S7', required_finish: '2027-02-26', upload_origin: 'own', region: 'CA' })
    expect(await audits('schedule.required_finish', id)).toHaveLength(1)
  })

  it('an update is never stored outside the workspace that was asked for', async () => {
    const { id } = (await send('m.csv', csv('M'))).data.schedule
    const update = csv('M').replace(/,5,/g, ',6,')
    expect(await send('m2.csv', update, { seriesOf: id, confirmSeries: 'true', workspaceId: wall })).toMatchObject({ status: 409, data: { code: 'workspace_mismatch' } })
    expect((await send('m2.csv', update, { seriesOf: id, confirmSeries: 'true', workspaceId: 'ws_nope' })).status).toBe(404)
    expect((await send('m2.csv', update, { seriesOf: id, confirmSeries: 'true' })).status).toBe(200)
  })

  it('names typed in RunF9 lose the characters the database and Excel refuse', async () => {
    const { id } = (await send('t.csv', csv('T'))).data.schedule
    const r = await patch({ id, version: 'Rev\u0000 \uffff2\ud83d \ud83d\ude00' })
    expect([r.status, r.data.schedule?.version]).toEqual([200, 'Rev 2 \ud83d\ude00'])
  })

  it('the exports hold what is stored: the WBS, how the organization is set up, and no secret', async () => {
    const xer = ['ERMHDR\t19.12\t2026-03-24\tProject\tadmin\tPrimavera', '%T\tPROJECT', '%F\tproj_id\tproj_short_name\tlast_recalc_date\tplan_start_date', `%R\t1\tW-${run}\t2026-03-02 00:00\t2026-03-02 00:00`,
      '%T\tPROJWBS', '%F\twbs_id\tproj_id\twbs_short_name\twbs_name\tparent_wbs_id\tproj_node_flag', '%R\t10\t1\tW\tTower\t\tY', '%R\t11\t1\tCIV\tCivil\t10\tN',
      '%T\tTASK', '%F\ttask_id\tproj_id\twbs_id\ttask_code\ttask_name\ttask_type\tstatus_code\ttarget_drtn_hr_cnt\tremain_drtn_hr_cnt', '%R\t100\t1\t11\tA1\tDig\tTT_Task\tTK_NotStart\t40\t40', '%E'].join('\r\n')
    const { id } = (await send('w.xer', xer)).data.schedule
    await db.query('UPDATE users SET help_state=$2 WHERE id=$1', [OWNER, JSON.stringify({ firstSteps: 'closed' })])
    await db.query(`INSERT INTO webhooks (id, org_id, url, secret_enc, created_by) VALUES ($1,$2,'https://example.com/hook','sealed-${run}',$3)`, [randomUUID(), ORG, OWNER])
    const all = await db.exportOrganization(ORG), one = all.schedules.find(s => s.id === id)!
    expect(one.activities.every(a => one.wbsNodes.some(n => n.id === a.wbsId))).toBe(true)
    expect(one.originalFile).toMatchObject({ file_name: 'w.xer', sha256: createHash('sha256').update(xer).digest('hex') })
    expect(all.workspaces).toEqual([expect.objectContaining({ id: wall, walled: true })])
    expect(all.webhooks).toHaveLength(1)
    expect(JSON.stringify(all)).not.toContain(`sealed-${run}`)
    const { POST } = await import('@/app/api/account/route')
    const mine = await (await POST(new NextRequest('http://localhost/api/account', { method: 'POST', body: JSON.stringify({ action: 'export_my_data' }) }))).json()
    expect(mine.helpState).toEqual({ firstSteps: 'closed' })
  })
})
