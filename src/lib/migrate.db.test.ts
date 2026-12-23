import { afterAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { MIGRATIONS } from './migrations'

// Runs against a real Postgres when AUTH_TEST_DATABASE_URL is set (CI sets it in the e2e job):
//   AUTH_TEST_DATABASE_URL=postgres://… npx vitest run src/lib/migrate.db.test.ts
// It creates its own empty database beside that one, so nothing in the shared test database is touched.
const BASE = process.env.AUTH_TEST_DATABASE_URL
const name = `runf9_migrate_${Date.now()}`
const fresh = BASE ? (() => { const u = new URL(BASE); u.pathname = `/${name}`; return u.toString() })() : ''

describe.skipIf(!BASE)('schema migrations on a fresh database', () => {
  const admin = async <T>(fn: (c: pg.Client) => Promise<T>) => { const c = new pg.Client({ connectionString: BASE }); await c.connect(); try { return await fn(c) } finally { await c.end() } }
  afterAll(async () => { if (BASE) await admin(c => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)).catch(() => {}) })

  it('three instances starting at once apply every migration exactly once, and a later start takes no lock', async () => {
    await admin(c => c.query(`CREATE DATABASE ${name}`))
    process.env.DATABASE_URL = fresh
    // Three separate copies of the module, as three server instances would be.
    const instances = []
    for (let i = 0; i < 3; i++) { vi.resetModules(); instances.push(await import('./db')) }
    await Promise.all(instances.map(m => m.initSchema()))
    const check = new pg.Client({ connectionString: fresh }); await check.connect()
    try {
      const rows = (await check.query('SELECT id FROM schema_migrations ORDER BY id')).rows.map(r => Number(r.id))
      expect(rows).toEqual(MIGRATIONS.map(m => m.id))
      // Someone else holds the migration lock (a stuck instance): a start with nothing to apply must not wait for it.
      await check.query('SELECT pg_advisory_lock(727002)')
      vi.resetModules()
      const late = await import('./db')
      const started = Date.now()
      await late.initSchema()
      expect(Date.now() - started).toBeLessThan(5000)
      expect((await late.schemaStatus()).applied.length).toBe(MIGRATIONS.length)
    } finally { await check.end() }
  }, 120_000)

  it('keeps a schedule’s exact values, calculation options and WBS, and reads an older row without them', async () => {
    process.env.DATABASE_URL = fresh
    vi.resetModules()
    const db = await import('./db')
    await db.initSchema()
    const u = await db.createUser({ id: 'u1', email: 'a@example.test', name: 'A', passwordHash: 'x', plan: 'pro', createdAt: new Date().toISOString(), orgName: 'Firm' })
    const options = { timeUnit: 'minute' as const, lagCalendar: '24h' as const, criticalRule: { kind: 'float' as const, maxHours: 8 }, dataDateAt: '2026-03-13T17:00' }
    const schedule = (id: string, o: typeof options | null) => ({
      id, userId: u.id, orgId: u.orgId, name: id, version: 'Baseline', sourceType: 'p6_xer' as const, fileName: 'a.xer', uploadedAt: new Date().toISOString(), activityCount: 2, relationshipCount: 1,
      projectStart: '2026-03-02', projectFinish: null, dataDate: '2026-03-13', varianceDays: null, criticalCount: 0, percentComplete: 0, calendars: [], defaultCalendarId: null, warnings: [], planId: null, projectType: null, region: null, grossSqft: null, options: o,
    })
    await db.createSchedule(schedule('s1', options)); await db.createSchedule(schedule('s2', null))
    expect((await db.getScheduleById('s1', u.orgId))!.options).toEqual(options)
    expect((await db.getScheduleById('s2', u.orgId))!.options).toBeNull()
    const act = (id: string, scheduleId: string, x: object = {}) => ({
      id, scheduleId, activityId: id, name: id, wbs: '', duration: 1.25, remainingDuration: 1.25, percentComplete: 0, earlyStart: null, earlyFinish: null, lateStart: null, lateFinish: null, actualStart: null, actualFinish: null,
      baselineStart: null, baselineFinish: null, totalFloat: 2.38, freeFloat: 0.01, isCritical: false, status: 'not_started' as const, activityType: 'task' as const, ...x,
    })
    const exact = {
      durationMinutes: 600, remainingMinutes: 599, actualStartAt: '2026-03-02T08:00', actualFinishAt: '2026-03-03T10:00', constraintAt: '2026-03-02T08:00', constraint2Type: 'FNLT', constraint2Date: '2026-04-01', constraint2At: '2026-04-01T17:00',
      suspendDate: '2026-03-02', resumeDate: '2026-03-09T08:00', externalEarlyStart: '2026-03-02T08:00', externalLateFinish: '2026-04-01T17:00', wbsId: 'w2',
    }
    await db.createActivities([act('a', 's1', exact), act('b', 's1'), act('old', 's2')])
    const [a, b] = await db.getActivities('s1')
    expect(a).toMatchObject({ ...exact, totalFloat: 2.38, freeFloat: 0.01, duration: 1.25 })
    expect(Object.keys(exact).map(k => b[k as keyof typeof b])).toEqual(Object.keys(exact).map(() => null))
    await db.createRelationships([{ id: 'r1', scheduleId: 's1', predecessorId: 'a', successorId: 'b', type: 'FS', lag: 7, lagMinutes: 10080, lagCalendar: '24h' }, { id: 'r2', scheduleId: 's1', predecessorId: 'a', successorId: 'b', type: 'SS', lag: 0 }])
    expect((await db.getRelationships('s1')).map(r => [r.lagMinutes, r.lagCalendar])).toEqual([[10080, '24h'], [null, null]])
    const nodes = [{ id: 'w1', parentId: null, code: 'P', name: 'Project', seq: 0 }, { id: 'w2', parentId: 'w1', code: 'P.1', name: 'Level 1', seq: 1 }]
    await db.saveScheduleWbs('s1', u.orgId, nodes)
    expect(await db.getScheduleWbs('s1', u.orgId)).toEqual(nodes)
    expect(await db.getScheduleWbs('s1', 'org_other')).toEqual([])
    expect(await db.getScheduleWbsTree('s1', u.orgId)).toEqual({ project: null, nodes })
    // With the project it sits under, which the lists of nodes never show as a node.
    await db.saveScheduleWbs('s1', u.orgId, nodes, undefined, { code: 'P-U03', name: 'Harbor' })
    expect(await db.getScheduleWbs('s1', u.orgId)).toEqual(nodes)
    expect(await db.getScheduleWbsTree('s1', u.orgId)).toEqual({ project: { code: 'P-U03', name: 'Harbor' }, nodes })
    expect(await db.getScheduleWbsTree('s1', 'org_other')).toEqual({ project: null, nodes: [] })
    await db.closePool()
  }, 60_000)
})
