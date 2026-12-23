import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { mkdtempSync, readdirSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { dataCenterSeries } from '@/lib/planning/sample-datacenter'

// The sample against a plan's upload limit, an older update added behind the current one, and the security marking
// of what feedback is written on, against a real Postgres when HELP_TEST_DATABASE_URL is set (CI sets it).
//   HELP_TEST_DATABASE_URL=postgres://… npx vitest run src/lib/server/help.db.test.ts

const URL_ = process.env.HELP_TEST_DATABASE_URL
if (URL_) process.env.DATABASE_URL = URL_
const OUTBOX = URL_ ? mkdtempSync(join(tmpdir(), 'runf9-outbox-')) : ''
if (URL_) process.env.RUNF9_EMAIL_OUTBOX = OUTBOX
const run = randomUUID().slice(0, 8)
const A = `org_helpA_${run}`, B = `org_helpB_${run}`, C = `org_helpC_${run}`, D = `org_helpD_${run}`
let org = A, role = 'owner'

vi.mock('@/lib/auth', async orig => ({
  ...(await orig<typeof import('@/lib/auth')>()),
  getAuthContext: async () => ({
    userId: `u_${org}`, email: `${org}@firm.test`, name: 'Uma', orgId: org, orgName: 'Firm', role, sessionId: 's1',
    settings: (await import('./settings')).normalizeSettings({}), plan: org.startsWith('org_helpC') ? 'pro' : 'free', sessionMethod: 'password', mfaEnabled: true, mfaSetupRequired: false, emailVerified: true,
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
    for (const o of [A, B, C, D]) {
      await db.query("INSERT INTO organizations (id, name, plan) VALUES ($1,$1,'free')", [o])
      await db.query(`INSERT INTO users (id, email, name, password_hash, org_id, role) VALUES ($1,$2,'Uma','x',$3,'owner')`, [`u_${o}`, `${o}@firm.test`, o])
    }
  }, 60_000)
  afterAll(async () => {
    if (!db) return
    for (const o of [A, B, C, D]) await db.deleteOrganization(o, { id: 'test', email: 'test@example.com' }).catch(() => {})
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
    // A CSV cannot carry the marking.
    org = B
    const csv = await (await import('@/app/api/programs/[id]/export/route')).GET(new NextRequest(`http://localhost/api/programs/${p.id}/export`), { params: Promise.resolve({ id: p.id }) })
    expect([csv.status, (await csv.json()).code]).toEqual([409, 'cui_csv_excluded'])
    expect((await place('/dashboard/programs')).restricted).toBe(true) // not known which one
    expect((await place('/dashboard/help', `/dashboard/programs?program=${p.id}`)).because).toBe('The master schedule you last opened holds a project marked CUI.')
    // A workspace is part of the key a project is filed under.
    await db.query("UPDATE schedules SET workspace_id='w1' WHERE org_id=$1", [B])
    expect((await place(`/dashboard/programs?program=${p.id}`)).restricted).toBe(false)
    await programs.addProgramProject(B, empty.id, { projectKey: 'ws:w1|tower', sector: null, location: null, contractor: null })
    expect((await place(`/dashboard/programs?program=${empty.id}`)).restricted).toBe(true)
    // Another firm learns nothing from the id: it reads like a master schedule that was deleted, which counts as
    // controlled (it read as unmarked before, so a message about a deleted one was emailed).
    const foreign = (id: string) => feedback.placeMarking(feedback.parsePlace({ page: `/dashboard/programs?program=${id}` }), A)
    expect(await foreign(empty.id)).toEqual(await foreign('never-existed'))
    expect((await foreign(empty.id)).because).toBe('RunF9 cannot check the marking of this master schedule, so it counts as controlled.')
  })

  it('a marking on one upload covers every update of the project, open or opened last', async () => {
    org = C
    const id = async (text: string, fields = {}) => String((await send(text, fields)).data.schedule.id)
    // Only the baseline is marked. The update is set back to no marking of its own, as updates were stored before an
    // upload took its project's marking.
    const baseline = await id(file('Depot', '2026-03-02'), { classification: 'cui' })
    const update = await id(file('Depot', '2026-04-02'))
    await db.query('UPDATE schedules SET classification=NULL WHERE id=$1 AND org_id=$2', [update, C])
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
    // Another firm's id reads like one that does not exist, never like a marked or an unmarked one.
    expect(await at(update, '/dashboard/project', A)).toEqual(await at('never-existed', '/dashboard/project', A))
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

  it('an update takes its project\'s marking at upload, and only an admin can choose a lower one', async () => {
    org = C
    const up = async (date: string, fields = {}) => (await send(file('Pier', date), fields)).data as { schedule: { id: string; classification: string | null; warnings: string[] }; summary: { marking: { classification: string; inherited: boolean; note: string } | null } }
    const first = await up('2026-03-02', { classification: 'cui' })
    expect(first.summary.marking).toBeNull()
    const next = await up('2026-04-02')
    expect(next.schedule.classification).toBe('cui')
    expect(next.summary.marking).toMatchObject({ classification: 'cui', inherited: true, note: expect.stringMatching(/^Marked CUI, like the rest of this project\./) })
    expect(next.schedule.warnings.join()).not.toMatch(/Marked CUI/) // not kept: the marking can change
    const row = async (id: string) => (await db.query('SELECT classification FROM schedules WHERE id=$1 AND org_id=$2', [id, C])).rows[0].classification
    expect(await row(next.schedule.id)).toBe('cui')
    const [event] = (await db.query("SELECT detail FROM audit_events WHERE org_id=$1 AND action='schedule.upload' AND target_id=$2", [C, next.schedule.id])).rows
    expect(event.detail).toMatchObject({ classification: 'cui', classificationFrom: 'project', classificationChosen: null })
    role = 'scheduler'
    const lowered = await up('2026-05-02', { classification: 'unclassified' })
    expect(lowered.schedule.classification).toBe('cui')
    expect(lowered.summary.marking!.note).toMatch(/Only an organization admin can choose a lower marking/)
    role = 'owner'
    const chosen = await up('2026-06-02', { classification: 'unclassified' })
    expect(chosen.schedule.classification).toBe('unclassified')
    expect(chosen.summary.marking).toMatchObject({ inherited: false, note: expect.stringMatching(/still handled as CUI/) })
    // An unmarked project stays unmarked, and marking a later upload says what that does to the rest.
    expect((await send(file('Shed', '2026-03-02'))).data.schedule.classification).toBeNull()
    const shed = await send(file('Shed', '2026-04-02'))
    expect([shed.data.schedule.classification, shed.data.summary.marking]).toEqual([null, null])
    expect((await send(file('Shed', '2026-05-02'), { classification: 'cui' })).data.summary.marking.note).toMatch(/whole project is now handled as CUI/)
    // The same file again is not a new update: the marking chosen for it is not dropped without a word.
    expect((await send(file('Shed', '2026-04-02'), { classification: 'cui' })).data.warning).toMatch(/CUI marking you chose was not set/)
  }, 60_000)

  it('an unmarked update of a CUI project is CUI to the AI guard, email, webhooks and everything that compares', async () => {
    org = C
    const id = async (date: string) => String((await send(file('Quay', date, 6))).data.schedule.id)
    const [baseline, one, two] = [await id('2026-03-02'), await id('2026-04-02'), await id('2026-05-02')]
    const { classificationResolver, projectClassification, planClassification } = await import('./classification')
    const { eventForWebhook } = await import('./webhooks')
    const brief = await import('@/app/api/schedules/[id]/brief/route')
    const digest = await import('./brief-digest')
    const guard = () => Promise.all([
      classificationResolver(new Request('http://x/api/ask', { method: 'POST', body: JSON.stringify({ scheduleId: two }) }), '/api/ask', C)!(),
      classificationResolver(new Request('http://x/api/reports', { method: 'POST', body: JSON.stringify({ scheduleId: two }) }), '/api/reports', C)!(),
      classificationResolver(new Request(`http://x/api/schedules/${two}/time-impact/e/runs/r`), `/api/schedules/${two}/time-impact/e/runs/r`, C)!(),
    ])
    const at = { params: Promise.resolve({ id: two }) }
    const mailBrief = async () => (await brief.POST(new NextRequest(`http://localhost/api/schedules/${two}/brief`, { method: 'POST', body: JSON.stringify({ audience: 'pm' }) }), at)).status
    const subscribe = async () => (await brief.PUT(new NextRequest(`http://localhost/api/schedules/${two}/brief`, { method: 'PUT', body: JSON.stringify({ audience: 'pm' }) }), at)).status
    const csv = async (route: 'compare' | 'windows') => {
      const { GET } = route === 'compare' ? await import('@/app/api/schedules/compare/route') : await import('@/app/api/schedules/windows/route')
      return (await GET(new NextRequest(`http://localhost/api/schedules/${route}?id=${two}&base=${one}&format=csv`), { params: Promise.resolve({}) })).status
    }
    const event = { id: 'e1', action: 'schedule.upload', at: '', targetType: 'schedule', targetId: two, detail: { name: 'Quay' }, actorEmail: null }
    const digestTo = async () => {
      await db.query('UPDATE brief_subscriptions SET last_sent_on=NULL WHERE org_id=$1', [C])
      const before = new Set(readdirSync(OUTBOX))
      await digest.sendDueBriefs(new Date('2026-12-23T23:00:00Z'), 'https://runf9.test')
      // The job covers every firm in the database, and another suite may have left one with a brief due: count this member's.
      return readdirSync(OUTBOX).filter(f => !before.has(f) && JSON.parse(readFileSync(join(OUTBOX, f), 'utf8')).to === `${C}@firm.test`).length
    }
    await db.query('UPDATE users SET beta_access_at=NOW() WHERE org_id=$1', [C]) // the morning email goes to members with access
    expect(await guard()).toEqual([null, null, null])
    expect([await mailBrief(), await subscribe(), await csv('compare'), await csv('windows'), await digestTo()]).toEqual([200, 200, 200, 200, 1])
    expect((await eventForWebhook(C, event)).detail).toEqual({ name: 'Quay' })

    await db.query("UPDATE schedules SET classification='cui' WHERE id=$1 AND org_id=$2", [baseline, C])
    expect(await guard()).toEqual(['cui', 'cui', 'cui'])
    expect([await mailBrief(), await subscribe(), await csv('compare'), await csv('windows'), await digestTo()]).toEqual([409, 409, 409, 409, 0])
    // The audit log holds the two downloads that were sent, not the two that were refused.
    expect((await db.query("SELECT action FROM audit_events WHERE org_id=$1 AND target_id=$2 AND detail->>'format'='csv' ORDER BY action", [C, two])).rows.map(r => r.action)).toEqual(['schedule.compare', 'schedule.windows'])
    expect(JSON.stringify((await eventForWebhook(C, event)).detail)).not.toMatch(/Quay/)
    expect(JSON.stringify((await eventForWebhook(C, { ...event, targetId: 'deleted', detail: { name: 'Quay', marking: 'cui' } })).detail)).not.toMatch(/Quay/)

    // The commercial cloud opens no documents of a project with an upload marked classified.
    const { projectScope } = await import('@/lib/rag/scope')
    expect((await projectScope(C, two)).schedule.id).toBe(two)
    await db.query("UPDATE schedules SET classification='classified' WHERE id=$1 AND org_id=$2", [baseline, C])
    await expect(projectScope(C, two)).rejects.toMatchObject({ status: 409 })
    expect((await projectScope(C, two, { metadataOnly: true })).schedule.id).toBe(two)

    // A schedule published from a plan and the plan carry each other's marking, and so do its other versions.
    const plan = randomUUID()
    await db.query("INSERT INTO plans (id, org_id, user_id, name, answers) VALUES ($1,$2,$3,'Works','{}')", [plan, C, `u_${C}`])
    const [v1, v2] = [randomUUID(), randomUUID()]
    for (const [v, c] of [[v1, 'cui'], [v2, null]]) await db.query(`INSERT INTO schedules (id, user_id, org_id, name, version, source_type, file_name, uploaded_at, plan_id, classification) VALUES ($1,$2,$3,'Works','Plan','generated','x',NOW(),$4,$5)`, [v, `u_${C}`, C, plan, c])
    expect([await planClassification(plan, C), await projectClassification(v2, C)]).toEqual(['cui', 'cui'])
    // Another firm's id says nothing.
    expect(await projectClassification(two, A)).toBeNull()
  }, 60_000)

  it('the brief compares a corrected upload with the update before it, as the reports do', async () => {
    org = C
    const { loadDailyBrief } = await import('./brief-service'), { previousUpdate } = await import('./report-service'), { loadScheduleData } = await import('@/lib/planning/service')
    const up = async (date: string, days: number, version: string) => { const r = await send(file('Pier', date, days), { version }); expect(r.status, JSON.stringify(r.data)).toBe(200); return String(r.data.schedule.id) }
    await up('2026-03-02', 5, 'Baseline'); await up('2026-04-02', 6, 'Second')
    const corrected = await up('2026-04-02', 7, 'Second, corrected')
    const brief = await loadDailyBrief(corrected, C)
    expect(brief?.brief.changed.sinceLastUpdate?.version).toBe('Pier (Baseline)')
    const report = await previousUpdate(C, (await loadScheduleData(corrected, C))!.schedule, 'submitted')
    expect(report?.schedule.version).toBe('Baseline')
  }, 60_000)

  it('deleting or publishing again never drops a marking: what stays of the project takes it, and the answer says so', async () => {
    org = C; role = 'owner'
    const { projectClassification, scheduleClassification, planClassification } = await import('./classification')
    const { POST: publish } = await import('@/app/api/plans/[id]/publish/route')
    const plans = await import('@/app/api/plans/[id]/route'), exporter = await import('@/app/api/schedules/[id]/export/route')
    const { generateSchedule } = await import('@/lib/planning/generator')
    const k = (value: unknown) => ({ status: 'known', value, answeredAt: '2026-01-01T00:00:00Z' })
    const answers = { 'project.type': k('commercial_office'), 'project.state': k('TX'), 'project.scope': k('new_construction'), 'project.gross_sqft': k(20000), 'project.stories': k(2), 'project.target_start': k('2026-03-02'), 'project.federal': k(true) }
    const g = generateSchedule({ answers: answers as never, today: '2026-01-15' })
    const at = (id: string) => ({ params: Promise.resolve({ id }) })
    const makePlan = async (extra: Record<string, unknown> = {}) => {
      const id = randomUUID()
      await db.query("INSERT INTO plans (id, org_id, user_id, name, answers, generated) VALUES ($1,$2,$3,'Works',$4,$5)", [id, C, `u_${C}`, JSON.stringify({ ...answers, ...extra }), JSON.stringify(g)])
      return id
    }
    const pub = async (id: string) => { const r = await publish(new NextRequest(`http://localhost/api/plans/${id}/publish`, { method: 'POST', body: '{"confirm":true}' }), at(id)); expect(r.status).toBe(200); return r.json() }
    const delPlan = async (id: string) => { const r = await plans.DELETE(new NextRequest(`http://localhost/api/plans/${id}`, { method: 'DELETE' }), at(id)); expect(r.status).toBe(200); return r.json() }
    const del = async (id: string) => { const r = await route.DELETE(new NextRequest(`http://localhost/api/schedules?id=${id}`, { method: 'DELETE' }), { params: Promise.resolve({}) }); expect(r.status).toBe(200); return r.json() }
    const mark = async (id: string, c: string | null) => { await db.query('UPDATE schedules SET classification=$3 WHERE id=$1 AND org_id=$2', [id, C, c]) }
    const stored = async (id: string) => (await db.query('SELECT classification AS c FROM schedules WHERE id=$1 AND org_id=$2', [id, C])).rows[0].c
    const csv = async (id: string) => (await exporter.GET(new NextRequest(`http://localhost/api/schedules/${id}/export?format=csv`), at(id))).status
    const kept = async (action: string, id: string) => (await db.query('SELECT detail FROM audit_events WHERE org_id=$1 AND action=$2 AND target_id=$3', [C, action, id])).rows[0].detail.markingKept

    // Published before the plan was marked, so nothing is stored with it: the plan's answer is all there is.
    const p1 = await makePlan({ 'security.classification': k('cui') })
    const first = await pub(p1), v1 = first.schedule.id as string
    expect([first.schedule.classification, first.marking.note]).toEqual(['cui', expect.stringMatching(/^Marked CUI, like this plan\./)])
    await mark(v1, null)
    const gone = await delPlan(p1)
    expect(gone.warning).toMatch(/^The schedule of this project that stays is now marked CUI, because the plan you deleted carried that marking\./)
    expect([await stored(v1), await projectClassification(v1, C), await scheduleClassification(v1, C), await csv(v1)]).toEqual(['cui', 'cui', 'cui', 409])
    expect(await kept('plan.deleted', p1)).toMatchObject({ marking: 'cui', schedules: [v1] })

    // Marked on the first version only: the next one is stored with it.
    const p2 = await makePlan()
    const a = await pub(p2)
    expect([a.schedule.classification, a.marking, await csv(a.schedule.id)]).toEqual([null, null, 200])
    await mark(a.schedule.id, 'cui')
    const b = await pub(p2)
    expect([await stored(b.schedule.id), b.marking.classification, b.marking.note, await csv(b.schedule.id)]).toEqual(['cui', 'cui', expect.stringMatching(/like the version published before it/), 409])
    expect((await db.query("SELECT detail->>'detail' AS d FROM audit_events WHERE org_id=$1 AND action='plan.publish' AND target_id=$2 ORDER BY seq DESC LIMIT 1", [C, p2])).rows[0].d).toMatch(/Marked CUI/)
    // The last marked version deleted: the plan, the same content, takes the marking.
    expect((await del(b.schedule.id)).warning).toBeUndefined()
    expect((await del(a.schedule.id)).warning).toMatch(/plan it was published from is now marked CUI/)
    expect(await planClassification(p2, C)).toBe('cui')
    // An admin who lowers a plan's answer is told when a published schedule keeps it marked.
    const c = await pub(p2)
    const lower = await (await plans.PATCH(new NextRequest(`http://localhost/api/plans/${p2}`, { method: 'PATCH', body: JSON.stringify({ answers: { 'security.classification': { status: 'known', value: 'unclassified' } } }) }), at(p2))).json()
    expect(lower.markingNote).toMatch(/still handled as CUI, because a schedule published from it is marked CUI/)
    expect(await stored(c.schedule.id)).toBe('cui')

    // Withheld is no marking while the plan is there. It counted as classified, which this cloud would open no more: CUI holds it.
    const p3 = await makePlan({ 'security.classification': { status: 'withheld', answeredAt: '2026-01-01T00:00:00Z' } })
    const w = await pub(p3)
    expect([w.schedule.classification, await projectClassification(w.schedule.id, C)]).toEqual([null, 'classified'])
    await delPlan(p3)
    expect([await stored(w.schedule.id), await csv(w.schedule.id)]).toEqual(['cui', 409])
    // A plan that is not marked says nothing.
    const p4 = await makePlan(); const n = await pub(p4)
    expect(await delPlan(p4)).toEqual({ success: true })
    expect(await stored(n.schedule.id)).toBeNull()

    // Uploads: a scheduler may not lower a marking, so deleting the marked one does not either, whatever the others say.
    const up = async (date: string) => String((await send(file('Weir', date, 7))).data.schedule.id)
    const [baseline, one, two] = [await up('2026-03-02'), await up('2026-04-02'), await up('2026-05-02')]
    const other = String((await send(file('Dyke', '2026-03-02', 8))).data.schedule.id)
    await mark(baseline, 'cui'); await mark(one, 'unclassified')
    role = 'scheduler'
    const r = await del(baseline)
    role = 'owner'
    // The marking first, then what the deleted upload was the baseline of (its own sentence, from the DELETE of a baseline).
    expect(r.warning).toMatch(/^The 2 uploads of this project that stay are now marked CUI, because the upload you deleted carried that marking\. Only an organization admin can lower it in Analysis tools, under How RunF9 schedules this file\. Update 2 and 1 other upload of this project were measured against it\./)
    expect([await stored(one), await stored(two), await stored(other), await projectClassification(two, C)]).toEqual(['cui', 'cui', null, 'cui'])
    expect((await kept('schedule.delete', baseline)).schedules.sort()).toEqual([one, two].sort())
    // Another upload that carries it is enough: nothing to say.
    expect(await del(one)).toEqual({ success: true })
  }, 60_000)

  it('retention deletes an old marked upload and plan without unmarking what stays', async () => {
    org = C; role = 'owner'
    const { runRetention } = await vi.importActual<typeof import('./maintenance')>('./maintenance')
    const up = async (date: string) => String((await send(file('Lift', date, 9))).data.schedule.id)
    const [old, recent] = [await up('2026-03-02'), await up('2026-04-02')]
    const plan = randomUUID(), published = randomUUID()
    await db.query(`INSERT INTO plans (id, org_id, user_id, name, answers, updated_at) VALUES ($1,$2,$3,'Old','{"security.classification":{"status":"known","value":"cui"}}', NOW() - INTERVAL '900 days')`, [plan, C, `u_${C}`])
    await db.query("INSERT INTO schedules (id, user_id, org_id, name, version, source_type, file_name, uploaded_at, plan_id) VALUES ($1,$2,$3,'Old','Plan','generated','x',NOW(),$4)", [published, `u_${C}`, C, plan])
    await db.query("UPDATE schedules SET classification='cui', uploaded_at=NOW() - INTERVAL '900 days' WHERE id=$1 AND org_id=$2", [old, C])
    await db.query("UPDATE organizations SET settings=jsonb_set(COALESCE(settings,'{}'), '{projectRetentionDays}', '365') WHERE id=$1", [C])
    const mine = (await runRetention()).orgs.find(o => o.orgId === C)
    await db.query("UPDATE organizations SET settings=settings - 'projectRetentionDays' WHERE id=$1", [C])
    expect(mine).toMatchObject({ plans: 1, schedules: 1, markingsKept: 2 })
    expect((await db.query('SELECT id, classification FROM schedules WHERE org_id=$1 AND id = ANY($2)', [C, [old, recent, published]])).rows.sort((x, y) => (x.id === recent ? -1 : 1))).toEqual([{ id: recent, classification: 'cui' }, { id: published, classification: 'cui' }])
  }, 60_000)

  it('logic suggestions of a marked project are not offered as CSV', async () => {
    org = C; role = 'owner'
    const { GET } = await import('@/app/api/schedules/[id]/logic-suggestions/route')
    const [first, next] = [await send(file('Sluice', '2026-03-02', 11)), await send(file('Sluice', '2026-04-02', 11))].map(x => String(x.data.schedule.id))
    const csv = async () => (await (await GET(new NextRequest(`http://localhost/api/schedules/${next}/logic-suggestions`), { params: Promise.resolve({ id: next }) })).json()).csv
    expect(await csv()).toBe(true)
    await db.query("UPDATE schedules SET classification='cui' WHERE id=$1 AND org_id=$2", [first, C])
    expect(await csv()).toBe(false)
  })

  it('the dialog counts pages about many projects and deleted ones as controlled, and names nothing behind a wall', async () => {
    org = D
    const { GET } = await import('@/app/api/help/marking/route')
    const ask = async (q: Record<string, string>) => (await GET(new NextRequest(`http://localhost/api/help/marking?${new URLSearchParams(q)}`), { params: Promise.resolve({}) })).json()
    const open = String((await send(file('Mole', '2026-03-02'))).data.schedule.id)
    expect(await ask({ page: '/dashboard' })).toEqual({ restricted: false, because: null })
    const cui = String((await send(file('Lock', '2026-03-02'), { classification: 'cui' })).data.schedule.id)
    for (const q of <Record<string, string>[]>[{ page: '/dashboard' }, { page: '/dashboard', scheduleId: open }, { page: '/dashboard/portfolio', scheduleId: open }, { page: '/dashboard/help' }]) {
      expect(await ask(q), JSON.stringify(q)).toEqual({ restricted: true, because: 'Your organization has a project marked CUI.' })
    }
    expect((await ask({ page: '/dashboard/help', scheduleId: open })).restricted).toBe(false) // that project is what it is about

    // Behind a wall: controlled all the same, with nothing said about the project.
    const wall = randomUUID(), programs = await import('./programs')
    await db.query("INSERT INTO workspaces (id, org_id, name, walled) VALUES ($1,$2,'Matter',TRUE)", [wall, D])
    await db.query('UPDATE schedules SET workspace_id=$1 WHERE id=$2 AND org_id=$3', [wall, cui, D])
    const p = (await programs.createProgram(D, 'Works', { userId: `u_${D}`, name: 'Uma' }))!
    await programs.addProgramProject(D, p.id, { projectKey: `ws:${wall}|lock`, sector: null, location: null, contractor: null })
    expect((await ask({ page: '/dashboard/programs' })).because).toBe('A master schedule here holds a project marked CUI.')
    role = 'viewer'
    const neutral = { restricted: true, because: 'This page may cover controlled projects.' }
    for (const page of ['/dashboard', '/dashboard/programs', `/dashboard/programs?program=${p.id}`]) expect(await ask({ page }), page).toEqual(neutral)
    const walled = await ask({ page: '/dashboard/project', scheduleId: cui })
    expect(walled).toEqual({ restricted: true, because: 'RunF9 cannot check the marking of this project, so it counts as controlled.' })
    expect(await ask({ page: '/dashboard/project', scheduleId: 'never-existed' })).toEqual(walled)
    role = 'owner'
    expect((await ask({ page: '/dashboard/project', scheduleId: cui })).because).toBe('This project is marked CUI.')

    // Deleted: the last place opened is no longer there to ask.
    await db.deleteSchedule(cui, D)
    expect((await ask({ page: '/dashboard', scheduleId: cui })).because).toMatch(/cannot check the marking of the project you last opened/)
    expect((await ask({ page: '/dashboard' })).restricted).toBe(false)
  }, 60_000)
})
