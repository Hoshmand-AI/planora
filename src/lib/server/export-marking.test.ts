import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PDFParse } from 'pdf-parse'

// The marking on downloads of an uploaded schedule, through the real route and an in-memory stand-in for
// Postgres: Update 3 carries no marking, and the Baseline upload of the same project is set per test. The
// PDF Gantt draws the Baseline's dates, so it carries the Baseline's marking.

type Row = Record<string, unknown>
const ORG = 'org_1'
const sched = (id: string, version: string, data_date: string, project_key = 'p'): Row => ({
  id, org_id: ORG, user_id: 'u', name: 'Hospital', version, source_type: 'csv', file_name: `${id}.csv`, uploaded_at: '2027-01-01T00:00:00Z', activity_count: 2, relationship_count: 1,
  project_start: '2027-01-04', project_finish: null, data_date, variance_days: null, critical_count: 0, percent_complete: 0, calendars: [], default_calendar_id: null, warnings: [], plan_id: null,
  analysis: null, project_key, in_history: true, finish_milestone_id: null, workspace_id: null, classification: null,
})
const act = (schedule_id: string, activity_id: string, duration: number, early_start: string, early_finish: string): Row => ({
  id: `${schedule_id}-${activity_id}`, schedule_id, activity_id, name: `Work ${activity_id}`, wbs: 'Site', duration, remaining_duration: duration, percent_complete: 0,
  early_start, early_finish, late_start: null, late_finish: null, actual_start: null, actual_finish: null, baseline_start: null, baseline_finish: null,
  total_float: 0, free_float: 0, is_critical: false, status: 'not_started', activity_type: 'task',
})
const base = sched('s0', 'Baseline', '2027-01-04'), update = sched('s3', 'Update 3', '2027-02-01'), other = sched('x0', 'Baseline', '2027-01-04', 'other')
const schedules = [base, update, other]
const activities = ['s0', 's3', 'x0'].flatMap(s => (s === 's3'
  ? [act(s, 'A100', 10, '2027-02-01', '2027-02-12'), act(s, 'A200', 20, '2027-02-15', '2027-03-12')]
  : [act(s, 'A100', 10, '2027-01-04', '2027-01-15'), act(s, 'A200', 15, '2027-01-18', '2027-02-05')]))
const relationships = ['s0', 's3', 'x0'].map(s => ({ id: `${s}-r`, schedule_id: s, predecessor_id: `${s}-A100`, successor_id: `${s}-A200`, type: 'FS', lag: 0 }))

function fakeQuery(sql: string, params: unknown[] = []) {
  const ok = (rows: Row[]) => Promise.resolve({ rows, rowCount: rows.length })
  if (!/^\s*SELECT/.test(sql) || /schedule_edits|schedule_files|COUNT\(/.test(sql)) return ok([])
  if (/AS member_of/.test(sql)) return ok([{ restricted: false, member_of: [], walled: [] }])
  // The project's marking reads every upload filed under the schedule's project, itself included.
  if (/security\.classification/.test(sql) && /JOIN schedules u/.test(sql)) { const s = schedules.find(x => x.id === params[0]); return ok(schedules.filter(u => s && params[1] === ORG && u.project_key === s.project_key).map(u => ({ own: u.classification, c: null }))) }
  if (/security\.classification/.test(sql) && /FROM schedules/.test(sql)) return ok(schedules.filter(s => s.id === params[0] && params[1] === ORG).map(s => ({ own: s.classification, c: null })))
  if (/FROM activities/.test(sql)) return ok(activities.filter(a => a.schedule_id === params[0]))
  if (/FROM relationships/.test(sql)) return ok(relationships.filter(r => r.schedule_id === params[0]))
  if (/FROM schedules\b/.test(sql)) return ok(schedules.filter(s => params.includes(s.org_id) && (params.includes(s.id) || (/project_key\s*=/.test(sql) && params.includes(s.project_key)))))
  return ok([])
}
vi.mock('pg', () => ({
  Pool: class {
    query = (sql: string, params?: unknown[]) => fakeQuery(sql, params)
    connect = async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} })
    end = async () => {}
  },
}))
vi.mock('@/lib/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getAuthContext: async () => ({
    userId: 'u', email: 'u@firm.test', name: 'Pat', orgId: ORG, orgName: 'Firm', role: 'scheduler', sessionId: 's1', settings: (await import('./settings')).normalizeSettings({}),
    plan: 'enterprise', sessionMethod: 'password', mfaEnabled: true, mfaSetupRequired: false, emailVerified: true,
  }),
}))
vi.mock('./rate-limit', async importOriginal => ({ ...(await importOriginal<typeof import('./rate-limit')>()), hit: async () => ({ ok: true, remaining: 100, retryAfterSec: 0 }) }))
vi.mock('./maintenance', () => ({ maybeRunMaintenance: async () => {} }))
const audited = vi.hoisted(() => [] as { action: string; detail?: Record<string, unknown> }[])
vi.mock('./audit', async importOriginal => ({ ...(await importOriginal<typeof import('./audit')>()), audit: async (e: { action: string }) => { audited.push(e) }, appendAudit: async () => {}, auditQuietly: async () => {} }))

async function download(format: string) {
  const { GET } = await import('@/app/api/schedules/[id]/export/route')
  const res = await GET(new NextRequest(`http://localhost/api/schedules/s3/export?format=${format}`), { params: Promise.resolve({ id: 's3' }) })
  const bytes = new Uint8Array(await res.arrayBuffer())
  expect(res.status, new TextDecoder().decode(bytes.slice(0, 300))).toBe(200)
  const text = format === 'pdf' ? (await new PDFParse({ data: bytes }).getText()).text : new TextDecoder().decode(bytes)
  return { text, marking: audited.findLast(e => e.action === 'schedule.export')?.detail?.marking }
}

describe('marking of a download that draws another upload', () => {
  beforeEach(() => { audited.length = 0; for (const s of schedules) s.classification = null })

  it('the PDF Gantt with a CUI baseline is marked CUI, and the audit entry says so', async () => {
    base.classification = 'cui'
    const { text, marking } = await download('pdf')
    expect(text).toMatch(/Baseline: .*'Baseline' uploaded/) // the CUI upload's dates are on the page
    expect(text).toContain('CUI')
    expect(marking).toMatch(/^CUI/)
  })
  it('no marking when no upload of the project has one, whatever another project carries', async () => {
    other.classification = 'cui'
    const { text, marking } = await download('pdf')
    expect(text).not.toContain('CUI')
    expect(marking).toBeNull()
  })
  it('a format that carries only this file is marked by this upload', async () => {
    base.classification = 'cui'
    expect((await download('csv')).marking).toBeNull()
    update.classification = 'cui'
    expect((await download('xml')).marking).toMatch(/^CUI/)
  })
})
