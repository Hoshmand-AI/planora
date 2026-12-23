import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'crypto'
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
  return { ...db, saveScheduleFile: async (...a: Parameters<typeof db.saveScheduleFile>) => { if (failSaving) throw new Error('the database went away'); return db.saveScheduleFile(...a) } }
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
  beforeEach(() => { org = A; failSaving = false })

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
      expect(asked.data).toMatchObject({ needsAnswer: true, questions: { updateOf: { scheduleId: first.id, reason: 'low_match', codes: 0 } } })
      expect((await send('z.xer', other, { seriesOf: first.id, confirmSeries: 'true' })).data.schedule.projectKey).toBe(p.toLowerCase())
    })
    it('suggests the project from Home, and never joins without being told', async () => {
      const copy = xer(named('COPY'), WORK, { dataDate: '2026-03-16' })
      const asked = await send('c.xer', copy, { ask: 'true' })
      expect(asked.data.questions.updateOf).toMatchObject({ reason: 'suggested', codes: 1, names: 1 })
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
    it('refuses a date that is not one, one the file already states, and settings it does not know', async () => {
      expect((await send('x.csv', csv('x'), { dataDate: '2027-02-30' })).status).toBe(400)
      const { data } = await send('p6.xer', xer(named('OWN'), WORK), { dataDate: '2026-05-01' })
      expect(data.schedule.dataDate).toBe('2026-03-02')
      expect((await req('PATCH', '', { id: data.schedule.id, dataDate: '2026-05-01' })).status).toBe(409)
      expect((await req('PATCH', '', { id: data.schedule.id, projectKey: 'x' })).data.code).toBe('unknown_field')
    })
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
})
