import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { gzipSync } from 'zlib'
import { NextRequest } from 'next/server'

// The upload route against a real Postgres (the transaction, the per-project lock, joining projects, data dates)
// when UPLOAD_TEST_DATABASE_URL is set; CI sets it in the e2e job. Skipped otherwise.
//   UPLOAD_TEST_DATABASE_URL=postgres://… npx vitest run src/lib/server/upload.db.test.ts

const URL_ = process.env.UPLOAD_TEST_DATABASE_URL
if (URL_) process.env.DATABASE_URL = URL_
const run = randomUUID().slice(0, 8)
const A = `org_upA_${run}`, B = `org_upB_${run}`
let org = A
let failSaving = false
/** Runs once, just before the next upload's transaction: something else changes the project meanwhile. */
let onSave: (() => Promise<void>) | null = null

vi.mock('@/lib/auth', async orig => ({
  ...(await orig<typeof import('@/lib/auth')>()),
  getAuthContext: async () => ({
    userId: `u_${org}`, email: `${org}@firm.test`, name: 'Uma', orgId: org, orgName: 'Firm', role: 'owner', sessionId: 's1',
    settings: (await import('./settings')).normalizeSettings({}), plan: 'enterprise', sessionMethod: 'password', mfaEnabled: true, mfaSetupRequired: false, emailVerified: true,
  }),
}))
vi.mock('./rate-limit', async orig => ({ ...(await orig<typeof import('./rate-limit')>()), hit: async () => ({ ok: true, remaining: 100, retryAfterSec: 0 }) }))
vi.mock('./maintenance', () => ({ maybeRunMaintenance: async () => {} }))
vi.mock('@/lib/db', async orig => {
  const db = await orig<typeof import('@/lib/db')>()
  return { ...db, withTransaction: async (...a: Parameters<typeof db.withTransaction>) => { const first = onSave; onSave = null; await first?.(); return db.withTransaction(...a) }, saveScheduleFile: async (...a: Parameters<typeof db.saveScheduleFile>) => { if (failSaving) throw new Error('the database went away'); return db.saveScheduleFile(...a) } }
})

type Task = { id: string; name: string; days: number; start?: string; finish?: string; remaining?: number }
/** A small P6 file: a finish-to-start chain, and a baseline project in the same file when `baseline` is given. */
function xer(project: string, tasks: Task[], o: { dataDate?: string; baseline?: Record<string, [string, string]> } = {}): string {
  const dd = o.dataDate ?? '2026-03-02'
  const rows = tasks.map((t, i) => ['%R', 100 + i, 1, t.id, t.name, 'TT_Task', t.finish ? 'TK_Complete' : t.start ? 'TK_Active' : 'TK_NotStart', t.days * 8, t.finish ? 0 : (t.remaining ?? t.days) * 8, t.start ? `${t.start} 08:00` : '', t.finish ? `${t.finish} 17:00` : '', '', '', '', ''].join('\t'))
  const base = Object.entries(o.baseline ?? {}).map(([code, [s, f]], i) => ['%R', 900 + i, 2, code, code, 'TT_Task', 'TK_NotStart', 40, 40, '', '', `${s} 08:00`, `${f} 17:00`, `${s} 08:00`, `${f} 17:00`].join('\t'))
  return ['ERMHDR\t19.12\t2026-03-24\tProject\tadmin\tPrimavera', '%T\tPROJECT', '%F\tproj_id\tproj_short_name\tsum_base_proj_id\torig_proj_id\tlast_recalc_date\tplan_start_date',
    `%R\t1\t${project}\t${o.baseline ? '2' : ''}\t\t${dd} 00:00\t2026-03-02 00:00`, ...(o.baseline ? [`%R\t2\t${project} - B1\t\t1\t2026-03-02 00:00\t2026-03-02 00:00`] : []),
    '%T\tTASK', '%F\ttask_id\tproj_id\ttask_code\ttask_name\ttask_type\tstatus_code\ttarget_drtn_hr_cnt\tremain_drtn_hr_cnt\tact_start_date\tact_end_date\tearly_start_date\tearly_end_date\ttarget_start_date\ttarget_end_date', ...rows, ...base,
    '%T\tTASKPRED', '%F\ttask_pred_id\ttask_id\tpred_task_id\tproj_id\tpred_proj_id\tpred_type\tlag_hr_cnt', ...tasks.slice(1).map((_, i) => ['%R', i + 1, 101 + i, 100 + i, 1, 1, 'PR_FS', 0].join('\t')), '%E'].join('\r\n')
}
/** One P6 file with two projects: the second is P6's copy of the first (same activity codes, its own task ids and dates). */
function twoProjects(a: string, b: string, first: Task[], second: Task[], dates: [string, string]): string {
  const rows = (text: string, table: string) => text.split('\r\n%T\t').find(t => t.replace('%T\t', '').startsWith(`${table}\r\n`))!.split('\r\n').filter(r => r.startsWith('%R'))
  const one = xer(a, first, { dataDate: dates[0] }), two = xer(b, second, { dataDate: dates[1] })
  const copied = {
    PROJECT: rows(two, 'PROJECT').map(r => r.replace('%R\t1\t', '%R\t2\t')), TASK: rows(two, 'TASK').map(r => r.replace(/^%R\t(\d+)\t1\t/, (_, id) => `%R\t${Number(id) + 400}\t2\t`)),
    TASKPRED: rows(two, 'TASKPRED').map(r => r.split('\t')).map(([, id, task, pred, , , ...rest]) => ['%R', Number(id) + 400, Number(task) + 400, Number(pred) + 400, 2, 2, ...rest].join('\t')),
  }
  return Object.entries(copied).reduce((text, [table, add]) => { const last = rows(one, table).at(-1)!; return text.replace(last, [last, ...add].join('\r\n')) }, one)
}
const WORK = ['Excavate', 'Footings', 'Steel', 'Roofing', 'Framing', 'Drywall', 'Paint', 'Punch list'].map((name, i): Task => ({ id: `T${100 + i * 10}`, name, days: 5 }))
const named = (p: string) => `${p}-${run}`

describe.skipIf(!URL_)('uploading a schedule', () => {
  let db: typeof import('@/lib/db'), route: typeof import('@/app/api/schedules/route')
  const stored = async (key: string) => (await db.query('SELECT s.id, s.version, s.activity_count, (SELECT COUNT(*)::int FROM activities a WHERE a.schedule_id=s.id) AS n FROM schedules s WHERE s.org_id=$1 AND s.project_key=$2 ORDER BY s.uploaded_at', [org, key.toLowerCase()])).rows
  const send = async (name: string, text: string | Buffer, fields: Record<string, string> = {}) => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array(Buffer.from(text))], name))
    for (const [k, v] of Object.entries(fields)) form.set(k, v)
    const res = await route.POST(new NextRequest('http://localhost/api/schedules', { method: 'POST', body: form }))
    return { status: res.status, data: await res.json() }
  }
  const req = async (method: 'GET' | 'PATCH', query: string, body?: unknown) => {
    const res = await route[method](new NextRequest(`http://localhost/api/schedules${query}`, { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) }))
    return { status: res.status, data: await res.json() }
  }

  beforeAll(async () => {
    db = await import('@/lib/db')
    route = await import('@/app/api/schedules/route')
    await db.initSchema()
    for (const o of [A, B]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1,$1)', [o])
      await db.query(`INSERT INTO users (id, email, name, password_hash, org_id, role) VALUES ($1,$2,'T','x',$3,'owner')`, [`u_${o}`, `${o}@example.com`, o])
    }
  })
  beforeEach(() => { org = A; failSaving = false; onSave = null })

  it('leaves nothing behind when saving fails', async () => {
    failSaving = true
    expect((await send('a.xer', xer(named('FAIL'), WORK))).status).toBe(500)
    expect(await stored(named('FAIL'))).toEqual([])
    failSaving = false
    expect((await send('a.xer', xer(named('FAIL'), WORK))).data.schedule.version).toBe('Baseline')
  })

  it('shows nobody a half-saved upload', async () => {
    const many = Array.from({ length: 3000 }, (_, i): Task => ({ id: `B${i}`, name: `Work ${i}`, days: 1 }))
    let done = false
    const seen = new Set<string>()
    const upload = send('big.xer', xer(named('BIG'), many)).finally(() => { done = true })
    while (!done) for (const r of await stored(named('BIG'))) seen.add(`${r.n}/${r.activity_count}`)
    expect((await upload).status).toBe(200)
    expect([...seen].filter(x => x !== '3000/3000')).toEqual([])
  }, 60_000)

  it('stores the same file sent twice at once only once', async () => {
    const text = xer(named('TWICE'), WORK)
    const both = await Promise.all([send('a.xer', text), send('a.xer', text), send('a.xer', text)])
    expect(both.map(r => r.status)).toEqual([200, 200, 200])
    expect(both.filter(r => r.data.duplicate)).toHaveLength(2)
    expect(new Set(both.map(r => r.data.schedule.id)).size).toBe(1)
    expect(await stored(named('TWICE'))).toHaveLength(1)
  })

  it('measures two updates sent at once one after the other', async () => {
    const p = named('PAIR')
    await send('0.xer', xer(p, WORK))
    const upd = (d: string, days: number) => xer(p, WORK.map((t, i) => (i ? t : { ...t, days })), { dataDate: d })
    const both = await Promise.all([send('1.xer', upd('2026-03-09', 9)), send('2.xer', upd('2026-03-16', 12))])
    expect(both.map(r => r.data.schedule.version).sort()).toEqual(['Update 1', 'Update 2'])
    expect(both.every(r => r.data.summary.varianceDays > 0)).toBe(true)
  })

  it('removes characters the database cannot store, and says so', async () => {
    const r = await send('nul.xer', xer(named('NUL'), WORK.map((t, i) => (i === 2 ? { ...t, name: 'Ste\u0000el' } : t))))
    expect(r.status).toBe(200)
    expect(r.data.summary.importExceptions.records).toContainEqual(expect.objectContaining({ field: 'text', disposition: 'dropped', count: 1, examples: ['T120'] }))
    const { data } = await req('GET', `?id=${r.data.schedule.id}`)
    expect(data.activities.map((a: { name: string }) => a.name)).toContain('Steel')
  })

  it('stores nothing for a file without activities', async () => {
    const r = await send('empty.csv', 'Activity ID,Activity Name,Duration\n')
    expect(r.status).toBe(400)
  })

  it('reads a compressed file as the original, and finds it by its fingerprint', async () => {
    const text = Buffer.from(xer(named('GZIP'), WORK)), sha = createHash('sha256').update(text).digest('hex')
    const r = await send('gz.xer', gzipSync(text), { fileEncoding: 'gzip' })
    expect(r.data.summary.sha256).toBe(sha)
    expect((await db.getScheduleFile(r.data.schedule.id, A))!.content.equals(text)).toBe(true)
    expect((await req('GET', `?sha256=${sha}`)).data.schedules).toEqual([expect.objectContaining({ id: r.data.schedule.id, version: 'Baseline' })])
    org = B
    expect((await req('GET', `?sha256=${sha}`)).data.schedules).toEqual([])
  })

  describe('which project a file updates', () => {
    const p = named('TOWER')
    let first: { id: string }
    beforeAll(async () => { org = A; first = (await send('0.xer', xer(p, WORK))).data.schedule })

    it('an update sent from a project joins it although P6 gave the copy another Project ID', async () => {
      const r = await send('1.xer', xer(named('TOWER-UP1'), WORK, { dataDate: '2026-03-09' }), { seriesOf: first.id })
      expect(r.data.schedule).toMatchObject({ name: p, version: 'Update 1', projectKey: p.toLowerCase() })
      expect(r.data.summary.updateOf).toMatchObject({ id: first.id })
      expect(r.data.summary.warnings.join(' ')).toMatch(/names the project "TOWER-UP1/)
    })
    it('asks first when most activity IDs are not in that project', async () => {
      const other = xer(named('OTHER'), WORK.map((t, i) => ({ ...t, id: `Z${i}` })))
      expect((await send('z.xer', other, { seriesOf: first.id })).status).toBe(409)
      const asked = await send('z.xer', other, { seriesOf: first.id, ask: 'true' })
      expect(asked.data).toMatchObject({ needsAnswer: true, questions: { updateOf: { reason: 'low_match', choices: [{ scheduleId: first.id, codes: 0 }], suggested: null } } })
      expect((await send('z.xer', other, { seriesOf: first.id, confirmSeries: 'true' })).data.schedule.projectKey).toBe(p.toLowerCase())
    })
    it('suggests the project from Home, and never joins without being told', async () => {
      const copy = xer(named('COPY'), WORK, { dataDate: '2026-03-16' })
      const asked = await send('c.xer', copy, { ask: 'true' })
      expect(asked.data.questions.updateOf).toMatchObject({ reason: 'suggested', choices: [{ codes: 1, names: 1 }] })
      expect(asked.data.questions.updateOf.suggested).toBe(asked.data.questions.updateOf.choices[0].scheduleId)
      expect(await stored(named('COPY'))).toEqual([])
      expect((await send('c.xer', copy)).data.schedule).toMatchObject({ version: 'Baseline', projectKey: named('COPY').toLowerCase() })
      // Default P6 numbering alone is no reason: same IDs, other work.
      expect((await send('d.xer', xer(named('DEFAULT'), WORK.map(t => ({ ...t, name: `${t.name} pump station` }))), { ask: 'true' })).data.needsAnswer).toBeUndefined()
    })
    it('a separate project with a Project ID already in use, and the same file again', async () => {
      const text = xer(p, WORK, { dataDate: '2026-04-06' })
      const r = await send('s.xer', text, { separate: 'true' })
      expect(r.data.schedule.version).toBe('Baseline')
      expect(r.data.schedule.projectKey).not.toBe(p.toLowerCase())
      expect((await send('s.xer', text, { separate: 'true' })).data).toMatchObject({ duplicate: true, schedule: { id: r.data.schedule.id } })
    })
    it('another firm cannot add to it', async () => {
      org = B
      expect((await send('1.xer', xer(p, WORK), { seriesOf: first.id })).status).toBe(404)
      expect((await send('1.xer', xer(p, WORK), { ask: 'true' })).data.schedule.version).toBe('Baseline')
    })
  })

  // P6 numbers every project A1000, A1010, …: the IDs of these are all the same, the work is not.
  const p6 = (work: string, n = 30, from = 0): Task[] => Array.from({ length: n }, (_, i): Task => ({ id: `A${1000 + (from + i) * 10}`, name: `${work} ${from + i}`, days: 2 }))
  const question = (r: { data: { needsAnswer?: boolean; questions?: { updateOf?: unknown } } }) => (r.data.needsAnswer ? r.data.questions!.updateOf : null) as { reason: string; suggested: string | null; fileProject: string; choices: { scheduleId: string; name: string; codes: number; names: number }[] } | null

  describe('two projects with the default P6 activity IDs', () => {
    const T = named('TWR'), G = named('BRG')
    const update = () => xer(G, p6('Girder'), { dataDate: '2026-03-09' })
    let tower: { id: string }, bridge: { id: string }
    beforeAll(async () => {
      org = A
      tower = (await send('t.xer', xer(T, p6('Floor', 60)))).data.schedule
      bridge = (await send('b.xer', xer(G, p6('Girder')))).data.schedule
    })

    it("asks before adding one project's update to the other, and points to the right one", async () => {
      const refused = await send('b2.xer', update(), { seriesOf: tower.id })
      expect(refused).toMatchObject({ status: 409, data: { code: 'other_project' } })
      expect(refused.data.error).toContain(G)
      const q = question(await send('b2.xer', update(), { seriesOf: tower.id, ask: 'true' }))
      expect(q).toMatchObject({ reason: 'other_project', fileProject: G, suggested: bridge.id })
      expect(q!.choices.map(c => c.scheduleId)).toEqual([bridge.id, tower.id])
      expect(await stored(T)).toHaveLength(1)
      const r = await send('b2.xer', update(), { seriesOf: q!.suggested!, confirmSeries: 'true', ask: 'true' })
      expect(r.data.schedule).toMatchObject({ name: G, version: 'Update 1', projectKey: G.toLowerCase() })
    })
    it('asks when the IDs match but the names do not, whatever Project ID the file has', async () => {
      const q = question(await send('x.xer', xer(named('PIER'), p6('Pile')), { seriesOf: tower.id, ask: 'true' }))
      expect(q).toMatchObject({ reason: 'low_match', suggested: null, choices: [{ scheduleId: tower.id, codes: 1, names: 0 }] })
      expect((await send('x.xer', xer(named('PIER'), p6('Pile')), { seriesOf: tower.id })).data.code).toBe('low_match')
    })
    it('says the Project ID is in use before it starts a second project with it', async () => {
      const next = xer(G, p6('Girder'), { dataDate: '2026-03-16' })
      const q = question(await send('b3.xer', next, { separate: 'true', ask: 'true' }))
      expect(q).toMatchObject({ reason: 'id_in_use', suggested: null })
      expect(q!.choices).toHaveLength(1)
      expect((await send('b3.xer', next, { separate: 'true', confirmSeries: 'true', ask: 'true' })).data.schedule).toMatchObject({ version: 'Baseline', projectKey: expect.stringMatching(/^brg-.*#[0-9a-f]{12}$/) })
    })
    it('an own update needs no question, also when it grew a lot or is a small part', async () => {
      expect((await send('t1.xer', xer(T, p6('Floor', 300), { dataDate: '2026-03-09' }), { seriesOf: tower.id, ask: 'true' })).data.schedule?.version).toBe('Update 1')
      expect((await send('t2.xer', xer(T, p6('Floor', 12), { dataDate: '2026-03-16' }), { ask: 'true' })).data.schedule?.version).toBe('Update 2')
      // The newest upload counts, not only the one the dialog was opened from.
      const renumbered = p6('Floor', 40).map(t => ({ ...t, id: `N${t.id}` }))
      await send('t3.xer', xer(T, renumbered, { dataDate: '2026-03-23' }), { seriesOf: tower.id, confirmSeries: 'true' })
      expect((await send('t4.xer', xer(T, renumbered, { dataDate: '2026-03-30' }), { seriesOf: tower.id, ask: 'true' })).data.schedule?.version).toBe('Update 4')
    })
  })

  it('does not suggest a project because of a handful of shared activities', async () => {
    org = B
    const milestone: Task = { id: 'A1000', name: 'Notice to proceed', days: 1 }
    await send('small.xer', xer(named('SMALL'), [milestone, ...p6('Trial', 5, 1)]))
    expect((await send('big.xer', xer(named('LARGE'), [milestone, ...p6('Build', 2999, 1)]), { ask: 'true' })).data.schedule?.version).toBe('Baseline')
    // All of a small one is in the large one, which is still no update of it.
    await send('part.xer', xer(named('PIECE'), p6('Build', 6, 1)))
    const q = question(await send('big2.xer', xer(named('LARGE-B'), [milestone, ...p6('Build', 2999, 1)], { dataDate: '2026-03-09' }), { ask: 'true' }))
    expect(q!.choices.map(c => c.name)).toEqual([named('LARGE')])
    expect(q!.choices[0]).toMatchObject({ codes: 1, names: 1 })
  }, 60_000)

  it('a new project sent twice as a separate one is stored once', async () => {
    for (const [id, ask] of [['ONCE', {}], ['ONCE-ASK', { ask: 'true' }]] as const) {
      const text = xer(named(id), p6(id)), o = { separate: 'true', ...ask }
      const one = await send('n.xer', text, o)
      expect(one.data.schedule.projectKey).toBe(named(id).toLowerCase())
      expect((await send('n.xer', text, o)).data).toMatchObject({ duplicate: true, schedule: { id: one.data.schedule.id } })
      const both = xer(named(`${id}-PAR`), p6(`${id} par`))
      const r = await Promise.all([1, 2, 3].map(() => send('n.xer', both, o)))
      expect(new Set(r.map(x => x.data.schedule.id)).size).toBe(1)
      expect(r.filter(x => x.data.duplicate)).toHaveLength(2)
      // Asked for expressly, it is stored again: as a project of its own each time.
      const again = [await send('n.xer', text, { ...o, confirmSeries: 'true', allowDuplicate: 'true' }), await send('n.xer', text, { ...o, confirmSeries: 'true', allowDuplicate: 'true' })]
      expect(again.map(x => x.data.schedule.version)).toEqual(['Baseline', 'Baseline'])
      expect(new Set(again.map(x => x.data.schedule.projectKey)).size).toBe(2)
    }
  })

  it('two different files kept separate under one new Project ID at once stay two projects', async () => {
    const id = named('RACE')
    const r = await Promise.all([send('1.xer', xer(id, p6('Pump')), { separate: 'true' }), send('2.xer', xer(id, p6('Valve')), { separate: 'true' })])
    expect(r.map(x => x.data.schedule.version)).toEqual(['Baseline', 'Baseline'])
    expect(new Set(r.map(x => x.data.schedule.projectKey)).size).toBe(2)
  })

  it('asks which of two projects with one Project ID an update belongs to', async () => {
    const id = named('P1'), other = (t: Task[]) => t.map(a => ({ ...a, id: `Y${a.id}` }))
    const x = (await send('x.xer', xer(id, p6('Xylo')))).data.schedule
    const y = (await send('y.xer', xer(id, other(p6('Yard'))), { separate: 'true' })).data.schedule
    const y1 = xer(id, other(p6('Yard')), { dataDate: '2026-03-09' })
    const q = question(await send('y1.xer', y1, { ask: 'true' }))
    expect(q).toMatchObject({ reason: 'same_id', suggested: y.id })
    expect(q!.choices.map(c => c.scheduleId)).toEqual([y.id, x.id])
    const added = (await send('y1.xer', y1, { ask: 'true', seriesOf: y.id, confirmSeries: 'true' })).data.schedule
    expect(added).toMatchObject({ version: 'Update 1', projectKey: y.projectKey })
    // Opened from the wrong one of the two, it asks as well; from the right one it does not.
    expect(question(await send('y2.xer', xer(id, other(p6('Yard')), { dataDate: '2026-03-16' }), { ask: 'true', seriesOf: x.id }))).toMatchObject({ reason: 'other_project', suggested: added.id })
    expect((await send('y2.xer', xer(id, other(p6('Yard')), { dataDate: '2026-03-16' }), { ask: 'true', seriesOf: y.id })).data.schedule).toMatchObject({ version: 'Update 2', projectKey: y.projectKey })
    expect((await send('x1.xer', xer(id, p6('Xylo'), { dataDate: '2026-03-09' }), { ask: 'true' })).data.schedule).toMatchObject({ version: 'Update 1', projectKey: id.toLowerCase() })
    // The same file again is found where it was kept.
    expect((await send('y1.xer', y1, { ask: 'true' })).data).toMatchObject({ duplicate: true, schedule: { projectKey: y.projectKey } })
  })

  it('follows MS Project tasks whose row numbers moved', async () => {
    const work = ['Excavate', 'Footings', 'Steel', 'Roofing', 'Framing', 'Drywall']
    // Every row moves down by one, the way MS Project numbers them after a row is inserted at the top.
    const msp = (title: string, rows: { uid: number; name: string }[]) => `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><Title>${title}</Title><StartDate>2026-03-02T08:00:00</StartDate><Tasks>${rows
      .map((t, i) => `<Task><UID>${t.uid}</UID><ID>${i + 1}</ID><Name>${t.name}</Name><Duration>PT40H0M0S</Duration><OutlineLevel>1</OutlineLevel></Task>`).join('')}</Tasks></Project>`
    const rows = work.map((name, i) => ({ uid: i + 1, name }))
    const first = await send('m.xml', msp(named('MSP'), rows))
    expect(first.data.schedule?.activityCount).toBe(6)
    const r = await send('m2.xml', msp(named('MSP-copy'), [{ uid: 50, name: 'Mobilize' }, ...rows]), { seriesOf: first.data.schedule.id, ask: 'true' })
    expect(r.data.schedule?.version).toBe('Update 1')
  })

  it('stores every one of many updates sent at once, from two servers', async () => {
    const id = named('MANY')
    await send('0.xer', xer(id, p6('Slab')))
    const here = route.POST
    vi.resetModules()
    const there = (await import('@/app/api/schedules/route')).POST // a second server: queues of its own
    expect(there).not.toBe(here)
    const post = async (handler: typeof here, day: number) => {
      const form = new FormData()
      form.set('file', new File([xer(id, p6('Slab'), { dataDate: `2026-04-${String(day).padStart(2, '0')}` })], `${day}.xer`))
      const res = await handler(new NextRequest('http://localhost/api/schedules', { method: 'POST', body: form }))
      return { status: res.status, version: (await res.json()).schedule?.version }
    }
    const r = await Promise.all(Array.from({ length: 16 }, (_, i) => post(i % 2 ? here : there, i + 1)))
    expect(r.map(x => x.status)).toEqual(Array(16).fill(200))
    expect(new Set(r.map(x => x.version)).size).toBe(16)
    expect(await stored(id)).toHaveLength(17)
  }, 60_000)

  describe('a file with progress and no data date', () => {
    const csv = (tag: string) => ['Activity ID,Activity Name,Duration,Remaining Duration,Actual Start,Actual Finish,Predecessors',
      `A,Excavate ${tag},40,40,01/04/2027,,`, `B,Footings ${tag},20,20,,,A`, `C,Steel ${tag},20,20,,,B`].join('\n')

    it('asks for it, and the forecast follows the answer', async () => {
      const without = await send(`${named('nodd')}.csv`, csv('n'))
      expect(without.data.summary.warnings[0]).toMatch(/no data date/)
      const text = csv('d')
      const asked = await send(`${named('dd')}.csv`, text, { ask: 'true' })
      expect(asked.data.questions.dataDate).toEqual({ latestActual: '2027-01-04', suggested: '2027-01-05' })
      const r = await send(`${named('dd')}.csv`, text, { ask: 'true', dataDate: '2027-02-01' })
      expect(r.data.schedule).toMatchObject({ dataDate: '2027-02-01', dataDateEntered: true })
      expect(r.data.summary.forecastFinish > without.data.summary.forecastFinish).toBe(true)
      expect(r.data.summary.warnings.join(' ')).not.toMatch(/no data date/)

      // Set later instead: the same finish, the warning gone, and the change on the record.
      const id = without.data.schedule.id
      expect((await req('GET', `?id=${id}&view=summary`)).data.schedule.warnings.join(' ')).toMatch(/no data date/)
      const patched = await req('PATCH', '', { id, dataDate: '2027-02-01' })
      expect(patched.data.analysis.forecastFinish).toBe(r.data.summary.forecastFinish)
      const after = (await req('GET', `?id=${id}&view=summary`)).data
      expect(after.metrics.forecastFinish).toBe(r.data.summary.forecastFinish)
      expect(after.schedule.warnings.join(' ')).not.toMatch(/no data date/)
      expect((await db.query(`SELECT detail FROM audit_events WHERE org_id=$1 AND action='schedule.data_date'`, [A])).rows[0].detail).toMatchObject({ before: null, after: '2027-02-01' })
    })
    it('of an update: says that Projects keeps showing the previous one, and numbers the first upload 0', async () => {
      const first = (await send(`${named('ud')}.csv`, csv('u'), { dataDate: '2027-02-01' })).data.schedule
      const r = await send(`${named('ud2')}.csv`, csv('u').replace(',40,40,', ',40,30,'), { seriesOf: first.id, dataDate: '' })
      expect(r.data.summary.warnings[0]).toMatch(/Set the data date to correct it\. Until it has a data date, Projects keeps showing the previous update\.$/)
      const id = r.data.schedule.id, read = async () => (await req('GET', `?id=${id}&view=summary`)).data
      expect((await read()).metrics.baseline).toMatch(/^Baseline: Update 0 'First upload'/)
      await req('PATCH', '', { id, dataDate: '2027-02-08' })
      expect((await read()).schedule.warnings.join(' ')).not.toMatch(/data date, /)
      expect((await read()).metrics.baseline).toMatch(/^Baseline: Update 0 'First upload'/)
    })
    it('refuses a date that is not one, one the file already states, and settings it does not know', async () => {
      expect((await send('x.csv', csv('x'), { dataDate: '2027-02-30' })).status).toBe(400)
      const { data } = await send('p6.xer', xer(named('OWN'), WORK), { dataDate: '2026-05-01' })
      expect(data.schedule.dataDate).toBe('2026-03-02')
      expect((await req('PATCH', '', { id: data.schedule.id, dataDate: '2026-05-01' })).status).toBe(409)
      expect((await req('PATCH', '', { id: data.schedule.id, projectKey: 'x' })).data.code).toBe('unknown_field')
    })
  })

  it('the brief names the activity a start constraint holds, not the work with float before it', async () => {
    const s = (await send('held.xer', xer(named('HELD'), WORK))).data.schedule
    await db.query(`UPDATE activities SET constraint_type='SNET', constraint_date='2026-06-01' WHERE schedule_id=$1 AND activity_id='T140'`, [s.id])
    const b = (await (await import('./brief-service')).loadDailyBrief(s.id, A, { asOf: '2026-03-02' }))!.brief
    expect([b.driving.today?.code, b.driving.path.map(x => x.code)]).toEqual(['T140', ['T140', 'T150', 'T160', 'T170']])
    expect(b.whatIfs.find(w => /^Default what-if/.test(w.title))?.title).toMatch(/T140 Framing/)
  })

  it('requests that share one reading never get an answer older than a change made before they asked', async () => {
    const { loadScheduleData } = await import('@/lib/planning/service')
    const id = (await send('share.xer', xer(named('SHARE'), WORK))).data.schedule.id
    const before = [loadScheduleData(id, A), loadScheduleData(id, A)]
    await db.setScheduleVersion(id, A, 'Rebaseline')
    const after = await loadScheduleData(id, A)
    const [x, y] = await Promise.all(before)
    expect(after!.schedule.version).toBe('Rebaseline')
    expect(x!.activities).toEqual(y!.activities)
    x!.activities.length = 0; x!.schedule.warnings.push('mine')
    expect(y!.activities).toHaveLength(WORK.length)
    expect(y!.schedule.warnings).not.toContain('mine')
    expect(await loadScheduleData(id, B)).toBeNull()
  })

  it('never keeps a finish worked out from part of a schedule', async () => {
    const { loadScheduleData } = await import('@/lib/planning/service')
    const s = (await send('part.xer', xer(named('PART'), WORK))).data.schedule
    const finish = async () => (await db.getScheduleById(s.id, A))!.projectFinish
    const whole = await finish()
    await db.query('DELETE FROM relationships WHERE schedule_id=$1', [s.id])
    await db.query(`DELETE FROM activities WHERE schedule_id=$1 AND activity_id='T170'`, [s.id])
    expect((await loadScheduleData(s.id, A))!.analysis.forecastFinish).not.toBe(whole)
    expect(await finish()).toBe(whole)
    await db.query('DELETE FROM activities WHERE schedule_id=$1', [s.id])
    const empty = (await req('GET', `?id=${s.id}&view=summary`)).data
    expect(empty.metrics).toMatchObject({ status: 'attention', statusReasons: [expect.stringMatching(/did not finish.*Delete it and upload the file again/)] })
  })

  it('measures every update against the P6 baseline in its file unless someone chose another', async () => {
    const p = named('EMB')
    const baseline = Object.fromEntries(WORK.map((t, i) => [t.id, [`2026-03-${String(2 + i * 3).padStart(2, '0')}`, `2026-03-${String(4 + i * 3).padStart(2, '0')}`] as [string, string]]))
    const progress = (days: number): Task[] => WORK.map((t, i) => (i ? t : { ...t, days, start: '2026-03-02', remaining: days - 3 }))
    const one = await send('1.xer', xer(p, progress(8), { dataDate: '2026-03-05', baseline }))
    const two = await send('2.xer', xer(p, progress(14), { dataDate: '2026-03-12', baseline }))
    expect(one.data.schedule.version).toBe('First upload')
    expect(two.data.schedule.version).toBe('Update 1')
    for (const r of [one, two]) expect(r.data.summary.baseline).toMatch(/P6 project baseline "EMB-.* - B1"/)
    // Typed as Baseline, it is the baseline.
    await req('PATCH', '', { id: one.data.schedule.id, version: 'Baseline' })
    expect((await req('GET', `?id=${two.data.schedule.id}&view=summary`)).data.metrics.baseline).toMatch(/Update 0 'Baseline'/)
  })

  it('refuses a project that is not in the file instead of importing another one', async () => {
    const r = await send('p.xer', xer(named('PICK'), WORK), { projectId: '77' })
    expect([r.status, r.data.code]).toEqual([400, 'project_not_in_file'])
    expect(r.data.error).toMatch(/has no project "77"\. It holds PICK-.* \(projectId 1\)/)
    expect((await send('p.xer', xer(named('PICK'), WORK), { projectId: '1' })).status).toBe(200)
    // Typed in another case or with spaces, it is the same project.
    const code = named('PICK').toLowerCase()
    expect((await send('p.xer', xer(named('PICK'), WORK), { projectId: ` ${code} ` })).status).toBe(200)
  })

  it('the note about the finish in the file follows a data date set later', async () => {
    const text = `Activity ID,Activity Name,Duration,Start,Finish,Actual Start,Predecessors,% Complete\nN${run}1,Pour,10,2026-03-02,2026-03-13,2026-03-02,,40\nN${run}2,Frame,5,2026-03-16,2026-03-20,,N${run}1,0\n`
    const s = (await send('note.csv', text, { dataDate: '' })).data.schedule
    const notes = async () => (await req('GET', `?id=${s.id}`)).data.schedule.warnings.filter((w: string) => /file's header says/.test(w))
    expect(await notes()).toEqual([expect.stringMatching(/forecast finish is 03\/16\/2026; the file's header says 03\/20\/2026/)])
    await req('PATCH', '', { id: s.id, dataDate: '2026-03-06' })
    expect(await notes()).toEqual([])
    await req('PATCH', '', { id: s.id, dataDate: '2026-03-10' })
    expect(await notes()).toEqual([expect.stringMatching(/forecast finish is 03\/24\/2026; the file's header says 03\/20\/2026/)])
  })

  it('confirms a baseline RunF9 labelled itself when the same label is typed', async () => {
    const p = named('CONF')
    const baseline = Object.fromEntries(WORK.map((t, i) => [t.id, [`2026-03-${String(2 + i * 3).padStart(2, '0')}`, `2026-03-${String(4 + i * 3).padStart(2, '0')}`] as [string, string]]))
    const one = (await send('1.xer', xer(p, WORK))).data.schedule
    const two = (await send('2.xer', xer(p, WORK.map((t, i) => (i ? t : { ...t, days: 9 })), { dataDate: '2026-03-09', baseline }))).data.schedule
    const measured = async () => (await req('GET', `?id=${two.id}&view=summary`)).data.metrics.baseline
    expect(one).toMatchObject({ version: 'Baseline', versionTyped: false })
    expect(await measured()).toMatch(/P6 project baseline/)
    for (const before of [false, null]) {
      await db.query('UPDATE schedules SET version_typed=$2 WHERE id=$1', [one.id, before])
      expect((await req('PATCH', '', { id: one.id, version: 'Baseline' })).data.schedule.versionTyped).toBe(true)
      expect(await measured()).toMatch(/Update 0 'Baseline'/)
    }
    expect((await db.query(`SELECT detail FROM audit_events WHERE org_id=$1 AND action='schedule.relabel' AND target_id=$2`, [A, one.id])).rows.map(r => r.detail)).toEqual([expect.objectContaining({ confirmed: true }), expect.objectContaining({ confirmed: true })])
  })

  it('finds the series of a long project name with an emoji in it', async () => {
    for (const lead of ['\u{1F6A7}\u{1F6A7} ', `${'x'.repeat(97 - run.length)}\u{1F6A7}`, `${'y'.repeat(119 - run.length)}\u{1F6A7}`]) {
      const p = `${run}${lead}Very long project name for the harbor tunnel and its two approach roads, stage two of the northern section`
      expect((await send('1.xer', xer(p, WORK))).data.schedule.version).toBe('Baseline')
      expect((await send('2.xer', xer(p, WORK.map((t, i) => (i ? t : { ...t, days: 9 })), { dataDate: '2026-03-09' }))).data.schedule.version).toBe('Update 1')
    }
  })

  it('starts a separate project beside a Project ID that ends in # and 12 hex digits', async () => {
    const p = `${named('HEX')}#0123456789ab`, change = (days: number) => xer(p, WORK.map((t, i) => (i ? t : { ...t, days })))
    await send('1.xer', xer(p, WORK))
    await send('0.xer', xer(named('HEX'), WORK))
    const r = await send('2.xer', change(9), { separate: 'true' })
    expect([r.status, r.data.schedule?.version]).toEqual([200, 'Baseline'])
    expect(r.data.schedule.projectKey).toMatch(/#0123456789ab#[0-9a-f]{12}$/)
    // Its own next update is asked about, because three projects now fit.
    expect((await send('3.xer', change(12), { ask: 'true' })).data.questions.updateOf.choices.map((c: { scheduleId: string }) => c.scheduleId)).toContain(r.data.schedule.id)
  }, 20_000)

  it('an update being imported follows its project into a workspace', async () => {
    const { createWorkspace, assignToWorkspace } = await import('./workspaces')
    const ws = await createWorkspace(A, { name: `Matter ${run}`, walled: true, createdBy: `u_${A}` })
    const move = (id: string) => assignToWorkspace(A, { type: 'schedule', id }, ws.id)
    const of = async (ids: string[]) => (await db.query('SELECT workspace_id FROM schedules WHERE id = ANY($1)', [ids])).rows.map(r => r.workspace_id)
    // Both a project with a Project ID and one without, whose first update is joined to it.
    const plain = 'Activity ID,Activity Name,Duration\n' + WORK.map(t => `${t.id},${t.name},${t.days}`).join('\n')
    for (const [first, next, join] of [[xer(named('MOVE'), WORK), xer(named('MOVE'), WORK.map(t => ({ ...t, days: 6 })), { dataDate: '2026-03-09' }), false], [plain, plain.replace(/,5/g, ',6'), true]] as const) {
      const one = (await send(join ? 'a.csv' : 'a.xer', first)).data.schedule
      onSave = async () => { onSave = null; await move(one.id) }
      const two = await send(join ? 'b.csv' : 'b.xer', next, join ? { seriesOf: one.id, confirmSeries: 'true' } : {})
      expect(two.status).toBe(200)
      expect(onSave).toBeNull()
      expect(await of([one.id, two.data.schedule.id])).toEqual([ws.id, ws.id])
    }
  })

  describe('an upload an earlier version stored', () => {
    type Loaded = { schedule: import('@/lib/db').Schedule; analysis: import('@/lib/analysis/schedule-analysis').ScheduleAnalysis; metrics: Record<string, any>; activities: import('@/lib/db').Activity[] } // eslint-disable-line @typescript-eslint/no-explicit-any
    const load = async (id: string) => (await req('GET', `?id=${id}`)).data as Loaded
    /** Four-hour shifts: P6 fits two in a day; the earlier version rounded each up to a whole one. */
    const SHIFTS = WORK.map((t, i): Task => ({ ...t, days: i < 6 ? 0.5 : 5 }))
    /** What the earlier version left: whole days, no options, its own dates and no number for the engine. */
    const age = async (id: string) => {
      const s = (await db.getScheduleById(id, org))!, acts = (await db.getActivities(id)).map(a => ({ ...a, duration: Math.ceil(a.duration), remainingDuration: Math.ceil(a.remainingDuration), durationMinutes: null, remainingMinutes: null }))
      const { engine: _, ...analysis } = s.analysis!
      await db.withTransaction(async q => {
        await db.replaceActivities(id, org, acts, q)
        await q('UPDATE relationships SET lag_minutes=NULL WHERE schedule_id=$1', [id])
        await q(`UPDATE schedules SET schedule_options=NULL, analysis=$2, project_finish='2026-12-31', variance_days=99, version_typed=NULL WHERE id=$1`, [id, JSON.stringify({ ...analysis, forecastFinish: '2026-12-31', varianceDays: 99, status: 'at_risk' })])
      })
    }
    const refresh = async () => (await import('@/app/api/schedules/refresh/route')).POST(new NextRequest('http://localhost/api/schedules/refresh', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).then(r => r.json())
    const audits = async (id: string) => (await db.query(`SELECT detail, actor_email FROM audit_events WHERE target_id=$1 AND action='schedule.reread' ORDER BY seq`, [id])).rows

    it('is read again from its original, once, and everything attached stays', async () => {
      const p = named('OLD'), s = (await send('o.xer', xer(p, SHIFTS), { version: 'September' })).data.schedule, right = await load(s.id)
      const pour = right.activities.find(a => a.activityId === 'T160')!
      await db.addScheduleEdits(s.id, A, [{ id: randomUUID(), change: { kind: 'duration', activityId: pour.id, remaining: 3 }, reason: 'Second crew', by: 'u', at: new Date().toISOString() }])
      await db.saveScheduleRiskInputs(s.id, A, { ranges: [{ activityId: pour.id, optimistic: 3, mostLikely: 5, pessimistic: 9 }], events: [] }, 'u')
      await db.setActivityCategory(A, s.id, pour.id, 'demolition')
      await (await import('./audit')).audit({ action: 'schedule.activity_category', orgId: A, targetType: 'schedule', targetId: s.id, detail: { activityId: pour.id } })
      await age(s.id)

      // Until then the lists show no date or status of it, only that it is being updated.
      const listed = (await req('GET', '')).data.schedules.find((x: { id: string }) => x.id === s.id)
      expect(listed).toMatchObject({ updating: true, projectFinish: null, varianceDays: null })
      expect(listed.analysis.status).toBeUndefined()
      const { buildPortfolio } = await import('@/lib/planning/portfolio')
      expect(buildPortfolio([], [(await db.getScheduleById(s.id, A))!]).rows[0]).toMatchObject({ updating: true, finish: null, gapDays: null, status: 'not_started' })

      // Several at once, by whichever way they come: one of them does it.
      await Promise.all([load(s.id), refresh(), load(s.id), refresh()])
      const now = await load(s.id)
      expect(now.metrics.forecastFinish).toBe(right.metrics.forecastFinish)
      expect(now.analysis).toMatchObject({ engine: 2, reread: { from: 'file' } })
      expect(now.activities.map(a => [a.id, a.activityId, a.earlyStart, a.earlyFinish, a.totalFloat, a.durationMinutes])).toEqual(right.activities.map(a => [a.id, a.activityId, a.earlyStart, a.earlyFinish, a.totalFloat, a.durationMinutes]))
      expect(now.activities.find(a => a.id === pour.id)!.category).toBe('demolition')
      expect(now.schedule).toMatchObject({ id: s.id, version: 'September', activityCount: 8, relationshipCount: 7 })
      expect(now.schedule.uploadedAt).toEqual(right.schedule.uploadedAt)
      expect((await req('GET', `?id=${s.id}&basis=scenario&view=summary`)).data.metrics.editsCount).toBe(1)
      expect((await db.getScheduleRiskInputs(s.id, A)).ranges[0].activityId).toBe(pour.id)
      expect(await audits(s.id)).toEqual([{ actor_email: 'system', detail: expect.objectContaining({ why: 'new_version', activities: { before: 8, after: 8, removed: 0 }, before: expect.objectContaining({ varianceDays: 99 }) }) }])
      expect((await refresh()).refreshed).toEqual([])
    }, 20_000)

    it('is brought up to date after the upload it is measured against', async () => {
      const p = named('OLDSER')
      const one = (await send('1.xer', xer(p, SHIFTS), { version: 'Baseline' })).data.schedule
      const two = (await send('2.xer', xer(p, SHIFTS.map(t => ({ ...t, days: t.days * 2 })), { dataDate: '2026-03-09' }))).data.schedule
      await age(one.id); await age(two.id)
      expect((await load(two.id)).metrics.varianceDays).toBe(two.varianceDays)
      expect((await db.getScheduleById(one.id, A))!.analysis!.engine).toBe(2)
      // Another organization starts nothing here.
      await age(two.id); org = B
      expect((await refresh()).refreshed).toEqual([])
      org = A
    })

    it('without its original, keeps the stored rows, calculates them once and says so', async () => {
      const s = (await send('k.xer', xer(named('KEPT'), SHIFTS))).data.schedule
      await age(s.id)
      await db.query('DELETE FROM schedule_files WHERE schedule_id=$1', [s.id])
      const now = await load(s.id)
      expect(now.analysis).toMatchObject({ engine: 2, reread: { from: 'stored', reason: 'no_original' } })
      expect(now.metrics.reread).toEqual({ note: expect.stringMatching(/from what an earlier version of RunF9 stored, because RunF9 has no copy of its original file\..*can differ from P6/), again: false, accept: false })
      // Six shifts of a whole day each, then two weeks: what the stored rows give, in the activity table as on screen.
      expect(now.metrics.forecastFinish).toBe('2026-03-23')
      expect((await db.getActivities(s.id)).map(a => a.earlyFinish).sort().at(-1)).toBe('2026-03-23')
      expect(await audits(s.id)).toHaveLength(1)
      await load(s.id)
      expect(await audits(s.id)).toHaveLength(1)
    })

    it('built in RunF9: says that its dates moved only when its finish did', async () => {
      const s = (await send('b.xer', xer(named('BUILT'), WORK))).data.schedule, right = s.projectFinish
      await db.query(`UPDATE schedules SET source_type='generated' WHERE id=$1`, [s.id])
      await age(s.id)
      expect((await load(s.id)).metrics.reread.note).toMatch(/Its dates and float were calculated again on .* and moved\.$/)
      await age(s.id)
      await db.query(`UPDATE schedules SET project_finish=$2, analysis=(analysis - 'reread') || $3::jsonb WHERE id=$1`, [s.id, right, JSON.stringify({ forecastFinish: right, minFloat: 40 })])
      expect((await load(s.id)).metrics.reread.note).toMatch(/Its float was calculated again on [\d/]+; its forecast finish did not change\.$/)
    })

    it('marked classified: the cloud service never updates it, so no list says it is updating', async () => {
      const s = (await send('c.xer', xer(named('CLASS'), WORK))).data.schedule
      const programs = await import('./programs'), made = await programs.buildProgramFromSchedules(A, `Held ${run}`, [s.id], { userId: `u_${A}`, name: 'Uma' })
      if (!made || made === 'none') throw new Error('no program')
      await age(s.id)
      const seen = async () => {
        const row = (await (await (await import('@/app/api/portfolio/route')).GET(new NextRequest('http://localhost/api/portfolio'), { params: Promise.resolve({}) })).json()).rows.find((x: { id: string }) => x.id === s.id)
        const listed = (await req('GET', '')).data.schedules.find((x: { id: string }) => x.id === s.id), view = (await programs.loadMaster(A, made.program.id, '2026-03-12'))!
        return { row: [!!row.updating, !!row.notProcessed, row.finish], list: [listed.updating, listed.notProcessed, listed.projectFinish], master: [view.updating.length, view.projects[0].hold] }
      }
      expect(await seen()).toEqual({ row: [true, false, null], list: [true, false, null], master: [1, 'updating'] })
      await db.query(`UPDATE schedules SET classification='classified' WHERE id=$1`, [s.id])
      expect(await seen()).toEqual({ row: [false, true, null], list: [false, true, null], master: [0, 'not_processed'] })
    })

    it('the daily brief by email is about the newest upload, also when only this version reads its data date', async () => {
      const p = named('MAIL'), one = (await send('1.xer', xer(p, WORK))).data.schedule, two = (await send('2.xer', xer(p, WORK, { dataDate: '2026-03-09' }))).data.schedule
      await age(two.id)
      await db.query('UPDATE schedules SET data_date=NULL WHERE id=$1', [two.id])
      const user = `u_${A}`, email = `${A}@example.com`
      const digest = await import('./brief-digest'), { registerKey } = await import('./register')
      await digest.subscribe(A, user, registerKey((await db.getScheduleById(one.id, A))!), one.id, 'pm')
      const dir = mkdtempSync(path.join(tmpdir(), 'brief-'))
      vi.stubEnv('RUNF9_EMAIL_OUTBOX', dir); vi.stubEnv('RUNF9_BRIEF_HOUR_UTC', '0'); vi.stubEnv('RUNF9_SIGNUP', 'open')
      try {
        // A day long past, so that no other subscription in this database counts as sent today.
        await digest.sendDueBriefs(new Date('2001-01-08T12:00:00Z'))
        const mails = readdirSync(dir).map(f => readFileSync(path.join(dir, f), 'utf8')).filter(m => m.includes(email))
        expect(mails).toHaveLength(1)
        expect(mails[0]).toContain('03/09/2026')
        expect((await db.query(`SELECT target_id FROM audit_events WHERE org_id=$1 AND action='brief.digest_sent'`, [A])).rows).toEqual([{ target_id: two.id }])
      } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
    })

    it('keeps its rows when something points at an activity the file no longer gives', async () => {
      const s = (await send('u.xer', xer(named('INUSE'), WORK))).data.schedule, acts = await db.getActivities(s.id)
      await db.query(`UPDATE activities SET activity_id='X1', source_id='x1', name='Site setup' WHERE id=$1`, [acts[0].id])
      await db.addScheduleEdits(s.id, A, [{ id: randomUUID(), change: { kind: 'duration', activityId: acts[0].id, remaining: 2 }, reason: 'Known crew', by: 'u', at: new Date().toISOString() }])
      await age(s.id)
      expect((await load(s.id)).analysis.reread).toMatchObject({ from: 'stored', reason: 'in_use' })
      expect((await req('GET', `?id=${s.id}&basis=scenario`)).data.edits).toEqual([expect.objectContaining({ status: 'applied' })])
      // Nothing points at it: the file is followed.
      await db.query('DELETE FROM schedule_edits WHERE schedule_id=$1', [s.id])
      await age(s.id)
      expect((await load(s.id)).activities.map(a => a.activityId)).toEqual(WORK.map(t => t.id))
    })

    it('the same file uploaded again is read in place, not added as a copy', async () => {
      const p = named('AGAINOLD'), text = xer(p, SHIFTS), s = (await send('t.xer', text)).data.schedule, right = (await load(s.id)).metrics.forecastFinish
      await age(s.id)
      const again = (await send('t.xer', text)).data
      expect(again).toMatchObject({ duplicate: true, reread: true, schedule: { id: s.id, projectFinish: right }, warning: expect.stringMatching(/no new update was created\. RunF9 read it again and updated that upload/) })
      expect(again.warning).not.toMatch(/Delete/)
      expect(await stored(p)).toHaveLength(1)
    })

    it.each([['more activities', 8, false], ['as many, stored by an earlier version', 7, true]])('another project of the same P6 file is its own upload, not the same one again (%s)', async (_, tasks, old) => {
      const [a, b] = [named(`JOBA${tasks}`), named(`JOBB${tasks}`)], text = twoProjects(a, b, SHIFTS.slice(0, 7), SHIFTS.slice(0, tasks as number).map(t => ({ ...t, days: t.days * 2 })), ['2026-03-02', '2026-03-09'])
      const one = (await send('two.xer', text, { projectId: '1', version: 'Baseline' })).data.schedule, was = await load(one.id)
      if (old) await age(one.id)
      const asked = (await send('two.xer', text, { projectId: '2', ask: 'true' })).data
      expect(asked.questions.updateOf).toMatchObject({ reason: 'suggested', suggested: one.id })
      const two = (await send('two.xer', text, { projectId: '2', ask: 'true', seriesOf: one.id, confirmSeries: 'true' })).data
      expect(two.duplicate).toBeUndefined()
      expect(two.schedule).toMatchObject({ version: 'Update 1', dataDate: '2026-03-09', activityCount: tasks })
      expect(two.schedule.id).not.toBe(one.id)
      const kept = await load(one.id)
      expect([kept.schedule.version, kept.schedule.dataDate, kept.metrics.forecastFinish, kept.activities.map(x => [x.id, x.sourceId, x.earlyFinish])]).toEqual(['Baseline', '2026-03-02', was.metrics.forecastFinish, was.activities.map(x => [x.id, x.sourceId, x.earlyFinish])])
      // Each of the two is recognized when it is sent again, and both stay what they are.
      for (const ids of [true, false]) {
        await age(one.id); await age(two.schedule.id)
        // The first versions did not store P6's own task ids: there the data date tells the copies apart.
        if (!ids) await db.query('UPDATE activities SET source_id=NULL WHERE schedule_id = ANY($1::text[])', [[one.id, two.schedule.id]])
        for (const [projectId, id] of [['2', two.schedule.id], ['1', one.id]]) expect((await send('two.xer', text, { projectId, seriesOf: one.id })).data).toMatchObject({ duplicate: true, reread: true, schedule: { id, dataDate: projectId === '1' ? '2026-03-02' : '2026-03-09' } })
      }
      expect(await stored(a)).toHaveLength(2)
      expect((await load(one.id)).metrics.forecastFinish).toBe(was.metrics.forecastFinish)
    }, 30_000)

    it('a file that gives fewer activities now: a person can accept that reading, in place', async () => {
      const p = named('FEWER'), text = xer(p, SHIFTS), s = (await send('f.xer', text)).data.schedule, acts = await db.getActivities(s.id)
      const extra = { ...acts[0], id: randomUUID(), activityId: 'NOTE1', sourceId: 'x9', name: 'Legend' }
      const more = async () => { await age(s.id); const rows = [...await db.getActivities(s.id), extra]; await db.withTransaction(q => db.replaceActivities(s.id, A, rows, q)); await db.query('UPDATE schedules SET activity_count=9 WHERE id=$1', [s.id]) }
      const again = async (body: object) => (await (await import('@/app/api/schedules/[id]/reread/route')).POST(new NextRequest(`http://localhost/api/schedules/${s.id}/reread`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: s.id }) })).json()
      await more()
      const kept = await load(s.id)
      expect(kept.activities).toHaveLength(9)
      expect(kept.metrics.reread).toEqual({ note: expect.stringMatching(/finds only 8 activities in its original file, fewer than were stored\..*choose "Use the new reading" on the Overview\.$/), again: false, accept: true })
      // The same file sent again says how, and adds no copy.
      expect((await send('f.xer', text)).data).toMatchObject({ duplicate: true, reread: false, warning: expect.stringMatching(/choose "Use the new reading"/) })
      expect(await stored(p)).toHaveLength(1)
      // Not while something points at what would go.
      await db.addScheduleEdits(s.id, A, [{ id: randomUUID(), change: { kind: 'duration', activityId: extra.id, remaining: 2 }, reason: 'Known crew', by: 'u', at: new Date().toISOString() }])
      expect(await again({ accept: true })).toMatchObject({ from: 'stored', note: expect.stringMatching(/Once nothing refers to them any more/) })
      expect((await load(s.id)).metrics.reread).toMatchObject({ again: true, accept: false })
      await db.query('DELETE FROM schedule_edits WHERE schedule_id=$1', [s.id])
      expect(await again({})).toMatchObject({ from: 'stored' })
      expect(await again({ accept: true })).toEqual({ from: 'file', note: null })
      expect((await load(s.id)).activities.map(x => x.id)).toEqual(acts.map(x => x.id))
    }, 20_000)

    it('a label a person typed is recognized from the audit log; for the others the Overview asks once', async () => {
      const p = named('ASK'), started = SHIFTS.map((t, i) => (i ? t : { ...t, start: '2026-03-02', finish: '2026-03-02' }))
      const baseline = Object.fromEntries(WORK.map((t, i) => [t.id, [`2026-03-${String(2 + i * 3).padStart(2, '0')}`, `2026-03-${String(4 + i * 3).padStart(2, '0')}`] as [string, string]]))
      const one = (await send('1.xer', xer(p, started), { version: 'Baseline' })).data.schedule
      const two = (await send('2.xer', xer(p, started, { dataDate: '2026-03-09', baseline }))).data.schedule
      await age(one.id); await age(two.id)
      const metrics = async () => (await load(two.id)).metrics
      expect(await metrics()).toMatchObject({ baseline: expect.stringMatching(/P6 project baseline/), baselineChoice: { upload: { id: one.id, label: 'Baseline' }, embedded: { name: expect.stringMatching(/- B1$/) } } })
      expect((await req('PATCH', '', { id: one.id, versionTyped: 'yes' })).status).toBe(400)
      await req('PATCH', '', { id: one.id, versionTyped: true })
      expect(await metrics()).toMatchObject({ baseline: expect.stringMatching(/Update 0 'Baseline'/), baselineChoice: null })
      await req('PATCH', '', { id: one.id, versionTyped: false })
      expect(await metrics()).toMatchObject({ baseline: expect.stringMatching(/P6 project baseline/), baselineChoice: null })
      // Relabelled by hand before the upgrade: the migration finds it.
      const { MIGRATIONS } = await import('@/lib/migrations'), upgrade = () => db.query(MIGRATIONS.find(m => m.id === 35)!.sql)
      const typed = async () => (await db.getScheduleById(one.id, A))!.versionTyped
      await db.query(`UPDATE schedules SET version='September', version_typed=NULL WHERE id=$1`, [one.id])
      await upgrade()
      expect(await typed()).toBeNull()
      await req('PATCH', '', { id: one.id, version: 'Baseline' })
      await db.query('UPDATE schedules SET version_typed=NULL WHERE id=$1', [one.id])
      await upgrade()
      expect(await typed()).toBe(true)
    }, 20_000)

    it('the master schedule measures as the project\'s own page does, also after a data date is set', async () => {
      const programs = await import('./programs'), by = { userId: `u_${A}`, name: 'Uma' }
      const end = (t: Task[]): Task[] => t.map((x, i) => (i === t.length - 1 ? { ...x, name: 'Substantial Completion' } : x))
      const started = end(WORK.map((t, i) => (i ? t : { ...t, start: '2026-03-02', remaining: 3 })))
      const baseline = Object.fromEntries(WORK.map((t, i) => [t.id, [`2026-03-${String(2 + i * 3).padStart(2, '0')}`, `2026-03-${String(4 + i * 3).padStart(2, '0')}`] as [string, string]]))
      const series = async (p: string, second: string) => { await send('1.xer', xer(p, started, { dataDate: '2026-03-04' })); return (await send('2.xer', second)).data.schedule.id as string }
      const later = started.map((t, i) => (i === 3 ? { ...t, days: 15 } : t))
      const embedded = await series(named('MA'), xer(named('MA'), later, { dataDate: '2026-03-11', baseline })), first = await series(named('MB'), xer(named('MB'), later, { dataDate: '2026-03-11' }))
      const sheet = (await send('m.csv', `Activity ID,Activity Name,Duration,Start,Finish,Actual Start,Predecessors,% Complete\nM${run}1,Pour,10,2026-03-02,2026-03-13,2026-03-02,,40\nM${run}2,Substantial Completion,0,2026-03-13,2026-03-13,,M${run}1,0\n`, { dataDate: '' })).data.schedule.id
      const planned = (await send('n.csv', `Activity ID,Activity Name,Duration,Start,Finish,Predecessors,Baseline Start,Baseline Finish\nN${run}1,Pour,5,2026-10-05,2026-10-09,,2026-09-28,2026-10-02\nN${run}2,Substantial Completion,0,2026-10-09,2026-10-09,N${run}1,2026-10-02,2026-10-02\n`, { dataDate: '2026-10-05' })).data.schedule.id
      const made = await programs.buildProgramFromSchedules(A, `Prog ${run}`, [embedded, first, sheet, planned], by)
      if (!made || made === 'none') throw new Error('no program')
      const key = made.program.dictionary[0].key
      for (const x of (await programs.loadMaster(A, made.program.id, '2026-03-12'))!.projects) await programs.updateProgramProject(A, made.program.id, x.id, { mapping: { [key]: { code: (await load(x.scheduleId!)).analysis.finishMilestone!.code, use: 'finish' } } })
      const check = async (id: string) => {
        const view = (await programs.loadMaster(A, made.program.id, '2026-03-12'))!, row = view.master.rows[view.projects.findIndex(p => p.scheduleId === id)], own = (await load(id)).analysis
        const cell = row.cells.find(c => c.mapped?.code === own.finishMilestone!.code)!
        expect([cell.date, cell.baseline, cell.varianceDays]).toEqual([own.finishMilestone!.forecastFinish, own.finishMilestone!.baselineFinish, own.varianceDays])
        return own
      }
      expect((await check(embedded)).baseline!.source).toBe('p6_embedded')
      const late = await check(first)
      expect([late.baseline!.label, late.varianceDays! > 0]).toEqual(['First upload', true])
      await check(sheet)
      // Not started: the file's planned dates are shown, and a difference from them is not a slip.
      const plan = await check(planned)
      expect([plan.varianceDays, plan.finishMilestone!.baselineFinish, plan.varianceBasis]).toEqual([null, '2026-10-02', expect.stringMatching(/^No work has started/)])
      const master = (await programs.loadMaster(A, made.program.id, '2026-03-12'))!, idle = master.master.rows[master.projects.findIndex(p => p.scheduleId === planned)]
      expect([idle.finishVarianceDays, idle.baseline!.version, ...idle.phases.map(p => p.varianceDays).filter(v => v !== null)]).toEqual([null, 'Dates in the file (no work has started, so no slip is reported)'])
      await req('PATCH', '', { id: sheet, dataDate: '2026-03-16' })
      expect((await check(sheet)).forecastFinish).toBe('2026-03-23')
      // Stored by an earlier version, its dates are left out until it is up to date.
      await age(first)
      const view = (await programs.loadMaster(A, made.program.id, '2026-03-12'))!
      expect(view.updating).toHaveLength(1)
      expect(view.master.rows[view.projects.findIndex(p => p.scheduleId === first)].cells.every(c => !c.date && !c.missing)).toBe(true)
    }, 30_000)
  })

  it('deleting the upload a project is measured against says so, also when only its label made it the baseline', async () => {
    const remove = async (id: string) => (await route.DELETE(new NextRequest(`http://localhost/api/schedules?id=${id}`, { method: 'DELETE' }))).json()
    const p = named('GONE'), up = async (n: number, version = '') => (await send(`${n}.xer`, xer(p, WORK.map(t => ({ ...t, days: t.days + n })), { dataDate: `2026-03-0${2 + n}` }), { version })).data.schedule
    const base = await up(0), one = await up(1), two = await up(2)
    expect([base.version, two.varianceDays > 0]).toEqual(['Baseline', true])
    expect(await remove(one.id)).toEqual({ success: true })
    const three = await up(3)
    expect((await remove(base.id)).warning).toBe(`${three.version} and 1 other upload of this project were measured against it. ${three.version} has no baseline now, so its variance is not measured.`)
    // Chosen for the project, with another upload to fall back on.
    const q = named('ROLE'), of = async (n: number, version: string) => (await send(`q${n}.xer`, xer(q, WORK.map(t => ({ ...t, days: t.days + n })), { dataDate: `2026-03-0${2 + n}` }), { version })).data.schedule
    await of(0, 'Baseline'); const chosen = await of(1, 'Rebaseline')
    await of(2, 'May')
    const { setScheduleRoles } = await import('./schedule-roles'), { registerKey } = await import('./register')
    await setScheduleRoles(A, registerKey(chosen), { baselineScheduleId: chosen.id, comparisonScheduleId: null }, null)
    expect((await remove(chosen.id)).warning).toMatch(/^It was kept as the project's baseline\. Choose another upload under "Kept for this project"\. May was measured against it\. May is now measured against Update 0 'Baseline' uploaded/)
  })
})
