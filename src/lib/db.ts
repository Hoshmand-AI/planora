import { Pool } from 'pg'
import { DC_SAMPLE_KEY, isSampleKey, uploadsUsed } from '@/lib/planning/sample-key'
import { MIGRATIONS, LATEST_MIGRATION, checksum } from './migrations'
import type { Answer, GeneratedSchedule, LagCalendar, Question, ScheduleOptions, WbsNode, SourceWbs, WorkCalendar } from '@/lib/planning/types'
import { scheduleOptionsFrom } from '@/lib/planning/cpm-input'
import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import type { BaselineMeta } from '@/lib/analysis/baseline'
import { asExceptionReport, type ExceptionReport } from '@/lib/parsers/exceptions'
import type { ScheduleEdit, ScheduleEditChange } from '@/lib/planning/uploaded-edits'
import type { SraCommitment, SraRange, SraRiskEvent } from '@/lib/planning/sra'
import { selectHistorySchedules, type HistorySelection } from '@/lib/planning/history-selection'
import type { FindingDisposition, ReviewState, SubmissionDisposition } from '@/lib/analysis/review'
import { currentWorkspaceAccess, workspaceClause } from '@/lib/server/workspace-scope'
import { upgradeLegacyData } from './legacy-data'

// Tenancy: every firm is an organization. All schedule, plan, and history data is keyed by org_id,
// and every read of firm data filters on org_id — there is no query path that reads across orgs.
//
// Workspaces (ethical walls): inside an organization, every schedule and plan read below also applies
// the caller's workspace access (src/lib/server/workspace-scope.ts) through workspaceScope(). This is
// the single enforcement point: routes, services and exports all read through these functions, so a
// restricted member gets "not found" for another workspace's schedule or plan on every endpoint.

/**
 * TLS for remote databases always verifies the server certificate and host name (verify-full).
 * sslmode in the URL is stripped so it can't silently weaken this; the CA can be supplied with
 * PGSSLROOTCERT for on-prem databases with a private CA. PGSSLMODE=disable turns TLS off
 * (local / enclave databases on a trusted network only).
 */
export function databaseTlsConfig(env: Record<string, string | undefined> = process.env): { connectionString?: string; ssl: false | { rejectUnauthorized: true; ca?: string } } {
  const raw = env.DATABASE_URL
  const local = !!raw && /@(localhost|127\.0\.0\.1|\[::1\]|[^/]*\.local)(:\d+)?\//.test(raw)
  let connectionString = raw
  if (raw) {
    try {
      const u = new URL(raw)
      for (const k of ['sslmode', 'uselibpqcompat', 'sslrootcert', 'sslcert', 'sslkey']) u.searchParams.delete(k)
      connectionString = u.toString()
    } catch { /* leave as-is */ }
  }
  if (local || env.PGSSLMODE === 'disable') return { connectionString, ssl: false }
  let ca: string | undefined
  if (env.PGSSLROOTCERT) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ca = require('fs').readFileSync(env.PGSSLROOTCERT, 'utf8') as string
  }
  return { connectionString, ssl: ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true } }
}

const tls = databaseTlsConfig()
const pool = new Pool({
  connectionString: tls.connectionString,
  ssl: tls.ssl,
  max: Number(process.env.PG_POOL_MAX) || 10,
  connectionTimeoutMillis: 10_000,
  // No statement waits for ever on a connection that went quiet (a suspended database, a half-open socket):
  // the request fails after two minutes instead of holding the function until the platform kills it.
  query_timeout: 120_000,
  idleTimeoutMillis: 30_000,
  keepAlive: true,
})
// An idle pooled connection can be closed by the server (e.g. Neon suspending compute after inactivity).
// Without a listener that error would crash the process; the pool already discards the dead client.
if (typeof pool.on === 'function') pool.on('error', err => console.warn(JSON.stringify({ level: 'warn', msg: 'idle database connection closed', error: err.message })))

const STALE_CONNECTION = /Connection terminated unexpectedly|ECONNRESET|Client has encountered a connection error/i

/** Runs a query; a read that hits a connection the server already closed is retried once on a fresh one. */
export async function query(text: string, params?: unknown[]) {
  try {
    return await pool.query(text, params)
  } catch (err) {
    if (/^\s*SELECT\b/i.test(text) && STALE_CONNECTION.test((err as Error).message)) return pool.query(text, params)
    throw err
  }
}

/** Runs one statement: the pool, or the client of an open transaction (withTransaction). */
export type Exec = (text: string, params?: unknown[]) => Promise<import('pg').QueryResult>

let schemaReady: Promise<void> | null = null

export function initSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = createSchema().catch(err => { schemaReady = null; throw err })
  }
  return schemaReady
}

// A new key: an instance running the previous code may still hold the old session-level lock on a pooled connection.
const MIGRATION_LOCK = 727_002

/**
 * Applies pending migrations in order, each in its own transaction.
 *
 * A start with nothing to apply (every start except the first after a release that adds a migration) takes no
 * lock: it reads the applied ids and returns. A pending migration runs under a transaction-scoped advisory lock,
 * which is released at COMMIT or ROLLBACK and so also works through a transaction pooler (PgBouncer, Neon's
 * pooled endpoint). A session-level lock does not: the pooler can hand the unlock to a different server
 * connection, leaving the lock held and every later start waiting on it.
 */
async function createSchema() {
  const applied = async (): Promise<Map<number, string> | null> => {
    try { return new Map<number, string>((await pool.query('SELECT id, checksum FROM schema_migrations')).rows.map(r => [Number(r.id), String(r.checksum)])) }
    catch (err) { if ((err as { code?: string }).code === '42P01') return null; throw err } // the table does not exist yet
  }
  let done = await applied()
  if (done) {
    for (const m of MIGRATIONS) if (done.has(m.id) && done.get(m.id) !== checksum(m)) console.warn(JSON.stringify({ level: 'warn', msg: 'migration checksum drift', migration: m.id, name: m.name }))
    if (MIGRATIONS.every(m => done!.has(m.id))) return
  }
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    const inLock = async <T>(fn: () => Promise<T>): Promise<T> => {
      await client.query('BEGIN')
      try {
        await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK])
        const out = await fn()
        await client.query('COMMIT')
        return out
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      }
    }
    await inLock(() => client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`))
    done = (await applied()) ?? new Map()
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue
      try {
        await inLock(async () => {
          // Another instance may have applied it while this one waited for the lock.
          if ((await client.query('SELECT 1 FROM schema_migrations WHERE id=$1', [m.id])).rowCount) return
          await client.query(m.sql)
          await client.query('INSERT INTO schema_migrations (id, name, checksum) VALUES ($1,$2,$3)', [m.id, m.name, checksum(m)])
          console.log(JSON.stringify({ level: 'info', msg: 'migration applied', migration: m.id, name: m.name }))
        })
      } catch (err) {
        throw new Error(`Migration ${m.id} (${m.name}) failed: ${(err as Error).message}`)
      }
    }
  } catch (err) {
    broken = err as Error
    throw err
  } finally {
    // After a failure the connection may be mid-transaction: discard it instead of returning it to the pool.
    client.release(broken)
  }
}

export async function schemaStatus(): Promise<{ latest: number; applied: number[] }> {
  await initSchema()
  const res = await query('SELECT id FROM schema_migrations ORDER BY id')
  return { latest: LATEST_MIGRATION, applied: res.rows.map(r => Number(r.id)) }
}

/** Runs fn inside a transaction on a dedicated client. */
export async function withTransaction<T>(fn: (q: Exec) => Promise<T>): Promise<T> {
  await initSchema()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn((text, params) => client.query(text, params as unknown[]))
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function closePool() { await pool.end() }

/**
 * " AND <condition>" limiting `column` to the current caller's visible workspaces (empty when the
 * caller sees everything), plus its parameters numbered from `firstParam`.
 */
async function workspaceScope(column: string, firstParam: number): Promise<{ and: string; params: unknown[] }> {
  const c = workspaceClause(await currentWorkspaceAccess(), column, firstParam)
  return { and: c.sql ? ` AND ${c.sql}` : '', params: c.params }
}

/* ─── Organizations & users ─────────────────────────── */

export interface User {
  id: string
  email: string
  name: string
  passwordHash: string
  plan: 'free' | 'pro' | 'enterprise'
  createdAt: string
  orgId: string
  role: string
  disabledAt: string | null
  failedLogins: number
  lockedUntil: string | null
  mfaSecret: string | null
  mfaEnabledAt: string | null
  mfaLastStep: number | null
  mfaRecovery: string[]
  emailVerifiedAt: string | null
  /** Private beta: when the account got access (null = none), when it was revoked, and how it got it */
  betaAccessAt: string | null
  betaRevokedAt: string | null
  betaAccessVia: string | null
}

function rowToUser(row: Record<string, unknown>): User {
  const ts = (v: unknown) => v ? new Date(v as string).toISOString() : null
  return {
    id: row.id as string, email: row.email as string, name: row.name as string, passwordHash: row.password_hash as string,
    plan: row.plan as User['plan'], createdAt: new Date(row.created_at as string).toISOString(), orgId: row.org_id as string,
    role: (row.role as string) || 'viewer', disabledAt: ts(row.disabled_at), failedLogins: Number(row.failed_logins || 0), lockedUntil: ts(row.locked_until),
    mfaSecret: (row.mfa_secret as string) || null, mfaEnabledAt: ts(row.mfa_enabled_at),
    mfaLastStep: row.mfa_last_step != null ? Number(row.mfa_last_step) : null, mfaRecovery: (row.mfa_recovery as string[]) || [],
    emailVerifiedAt: ts(row.email_verified_at),
    betaAccessAt: ts(row.beta_access_at), betaRevokedAt: ts(row.beta_revoked_at), betaAccessVia: (row.beta_access_via as string) || null,
  }
}

export async function getUserByEmail(email: string): Promise<User | undefined> {
  await initSchema()
  const res = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email])
  return res.rows[0] ? rowToUser(res.rows[0]) : undefined
}

export async function getUserById(id: string): Promise<User | undefined> {
  await initSchema()
  const res = await query('SELECT * FROM users WHERE id = $1', [id])
  return res.rows[0] ? rowToUser(res.rows[0]) : undefined
}

/** Creates the user and, unless joining an existing org (invitation), a new private organization for their firm. */
/**
 * Creates an account (and, without orgId, a new organization it owns). `betaAccess` records how the
 * account got private-beta access (see signup-policy.ts); without it the account can't sign in
 * while the instance is invite-only.
 */
export async function createUser(user: Pick<User, 'id' | 'email' | 'name' | 'passwordHash' | 'plan' | 'createdAt'> & { orgId?: string; orgName?: string; role?: string; betaAccess?: string }): Promise<User> {
  await initSchema()
  const orgId = user.orgId || `org_${user.id}`
  const role = user.orgId ? (user.role || 'viewer') : 'owner'
  return withTransaction(async q => {
    if (!user.orgId) {
      const { defaultPlan } = await import('@/lib/server/entitlements')
      await q('INSERT INTO organizations (id, name, plan) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING', [orgId, user.orgName || user.name, defaultPlan()])
    }
    const res = await q(`INSERT INTO users (id, email, name, password_hash, plan, created_at, org_id, role, password_changed_at, beta_access_at, beta_access_via)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(), CASE WHEN $9::text IS NULL THEN NULL ELSE NOW() END, $9::text) RETURNING *`,
      [user.id, user.email, user.name, user.passwordHash, user.plan, user.createdAt, orgId, role, user.betaAccess ?? null])
    return rowToUser(res.rows[0])
  })
}

export async function getOrganization(id: string): Promise<{ id: string; name: string; settings: Record<string, unknown>; createdAt: string; plan: string; sso: Record<string, unknown> } | undefined> {
  await initSchema()
  const res = await query('SELECT id, name, settings, created_at, plan, sso FROM organizations WHERE id=$1', [id])
  const r = res.rows[0]
  return r ? { id: r.id, name: r.name, settings: r.settings || {}, createdAt: new Date(r.created_at).toISOString(), plan: r.plan || 'free', sso: r.sso || {} } : undefined
}

export async function listMembers(orgId: string): Promise<User[]> {
  await initSchema()
  const res = await query('SELECT * FROM users WHERE org_id=$1 ORDER BY created_at', [orgId])
  return res.rows.map(rowToUser)
}

export async function updateUser(id: string, updates: Partial<User>): Promise<User | undefined> {
  await initSchema()
  const sets: string[] = []
  const vals: unknown[] = []
  let i = 1
  if (updates.name) { sets.push(`name=$${i++}`); vals.push(updates.name) }
  if (updates.plan) { sets.push(`plan=$${i++}`); vals.push(updates.plan) }
  if (!sets.length) return getUserById(id)
  vals.push(id)
  await query(`UPDATE users SET ${sets.join(',')} WHERE id=$${i}`, vals)
  return getUserById(id)
}

/* ─── Schedules ─────────────────────────────────────── */

export type SourceType = 'p6_xer' | 'p6_xml' | 'ms_xml' | 'pdf' | 'excel' | 'csv' | 'word' | 'powerpoint' | 'generated'

export interface Schedule {
  id: string; userId: string; orgId: string; name: string; version: string
  sourceType: SourceType; fileName: string; uploadedAt: string
  activityCount: number; relationshipCount: number; projectStart: string | null
  projectFinish: string | null; dataDate: string | null; varianceDays: number | null
  criticalCount: number; percentComplete: number
  calendars: WorkCalendar[]; defaultCalendarId: string | null; warnings: string[]
  planId: string | null; projectType: string | null; region: string | null; grossSqft: number | null
  /** RunF9's analysis of the schedule (src/lib/analysis/schedule-analysis.ts); null for older uploads until re-read */
  analysis?: ScheduleAnalysis | null
  /** Groups uploads of the same project into an update series */
  projectKey?: string | null
  /** Whether this schedule's actuals calibrate firm history */
  inHistory?: boolean
  /** Contract/finish milestone the scheduler designated (activity id or activity code); null = automatic */
  finishMilestoneId?: string | null
  /** Required date of the contract milestone entered in RunF9 (YYYY-MM-DD); null = the file's own */
  requiredFinish?: string | null
  /** Security classification set on this upload (same values as plans); null = not set */
  classification?: 'unclassified' | 'cui' | 'classified' | null
  /** The firm's own project or a third-party schedule it reviews; null = not stated */
  uploadOrigin?: 'own' | 'third_party' | null
  /** Included in firm history although not as-built (explicit override) */
  historyOverride?: boolean
  /** The file is a re-imported RunF9 export */
  runf9Export?: boolean
  /** Matter / engagement workspace; null = organization-wide */
  workspaceId?: string | null
  /** Earlier upload of the series designated as this upload's baseline; null = the upload labelled Baseline */
  baselineScheduleId?: string | null
  /** Embedded P6 baseline and the assessment of the file's own target dates (src/lib/analysis/baseline.ts) */
  baselineMeta?: BaselineMeta | null
  /** The P6 Project ID beside the title; null when the title is all the file gave, or the ID itself (projectIdOf) */
  projectCode?: string | null
  /** The version label was typed by a person (false: RunF9 chose it; null: uploaded before this was recorded) */
  versionTyped?: boolean | null
  /** The data date was entered in RunF9 because the file has none */
  dataDateEntered?: boolean
  /** What the importer saw but did not map, converted or defaulted (src/lib/parsers/exceptions.ts); null for older uploads */
  importExceptions?: ExceptionReport | null
  /** How the schedule is calculated (time unit, lag calendar, critical definition, exact data date); null = whole days, as before */
  options?: ScheduleOptions | null
}

function rowToSchedule(row: Record<string, unknown>): Schedule {
  return {
    id: row.id as string, userId: row.user_id as string, orgId: row.org_id as string, name: row.name as string, version: row.version as string,
    sourceType: row.source_type as SourceType, fileName: row.file_name as string, uploadedAt: row.uploaded_at as string,
    activityCount: Number(row.activity_count), relationshipCount: Number(row.relationship_count),
    projectStart: row.project_start as string | null, projectFinish: row.project_finish as string | null, dataDate: row.data_date as string | null,
    varianceDays: row.variance_days != null ? Number(row.variance_days) : null, criticalCount: Number(row.critical_count), percentComplete: Number(row.percent_complete),
    calendars: (row.calendars as WorkCalendar[]) || [], defaultCalendarId: (row.default_calendar_id as string) || null, warnings: (row.warnings as string[]) || [],
    planId: (row.plan_id as string) || null, projectType: (row.project_type as string) || null, region: (row.region as string) || null,
    grossSqft: row.gross_sqft != null ? Number(row.gross_sqft) : null,
    analysis: upgradeLegacyData((row.analysis as ScheduleAnalysis) ?? null), projectKey: (row.project_key as string) ?? null,
    inHistory: row.in_history == null ? true : Boolean(row.in_history),
    finishMilestoneId: (row.finish_milestone_id as string) ?? null,
    requiredFinish: (row.required_finish as string) ?? null,
    classification: row.classification === 'cui' || row.classification === 'classified' || row.classification === 'unclassified' ? row.classification : null,
    uploadOrigin: row.upload_origin === 'own' || row.upload_origin === 'third_party' ? row.upload_origin : null,
    historyOverride: row.history_override === true,
    runf9Export: row.planora_export === true,
    workspaceId: (row.workspace_id as string) ?? null,
    baselineScheduleId: (row.baseline_schedule_id as string) ?? null,
    baselineMeta: (row.baseline_meta as BaselineMeta) ?? null, projectCode: (row.baseline_meta as BaselineMeta)?.projectCode ?? null,
    versionTyped: typeof row.version_typed === 'boolean' ? row.version_typed : null,
    dataDateEntered: row.data_date_entered === true,
    importExceptions: asExceptionReport(row.import_exceptions),
    options: scheduleOptionsFrom(row.schedule_options),
  }
}

/**
 * A short text that changes whenever anything loadScheduleData reads changes: the schedule, its edits, its activities'
 * categories, the other uploads of its project and the plan it was built from. Undefined when the caller may not see it.
 */
export async function scheduleReadState(id: string, orgId: string): Promise<string | undefined> {
  await initSchema()
  const ws = await workspaceScope('s.workspace_id', 3)
  const res = await query(`SELECT concat_ws('/', s.xmin,
      (SELECT concat_ws(':', COUNT(*), MAX(e.created_at), MAX(e.reverted_at)) FROM schedule_edits e WHERE e.schedule_id=s.id AND e.org_id=s.org_id),
      (SELECT concat_ws(':', COUNT(*), MAX(a.xmin::text::bigint)) FROM activities a WHERE a.schedule_id=s.id),
      (SELECT string_agg(concat_ws(':', o.id, o.xmin), ',' ORDER BY o.id) FROM schedules o WHERE o.org_id=s.org_id AND o.project_key=s.project_key),
      (SELECT p.xmin::text FROM plans p WHERE p.id=s.plan_id AND p.org_id=s.org_id)) AS state
    FROM schedules s WHERE s.id=$1 AND s.org_id=$2${ws.and}`, [id, orgId, ...ws.params])
  return res.rows[0]?.state as string | undefined
}

/** The organization's schedules the caller may see (organization and workspace scoped). */
export async function getSchedules(orgId: string): Promise<Schedule[]> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 2)
  const res = await query(`SELECT * FROM schedules WHERE org_id=$1${ws.and} ORDER BY uploaded_at DESC`, [orgId, ...ws.params])
  return res.rows.map(rowToSchedule)
}

/**
 * Uploaded (not generated) schedules in the whole organization, for plan limits only — not workspace scoped.
 * RunF9's own sample does not use up an organization's uploads. With `adding`, the count once an upload with that
 * project key is stored.
 */
export async function countUploadedSchedules(orgId: string, adding?: { projectKey: string | null }): Promise<number> {
  await initSchema()
  const res = await query(`SELECT COUNT(*) FILTER (WHERE project_key IS DISTINCT FROM $2)::int AS own, COUNT(*) FILTER (WHERE project_key = $2)::int AS sample
    FROM schedules WHERE org_id=$1 AND source_type <> 'generated'`, [orgId, DC_SAMPLE_KEY])
  const own = Number(res.rows[0]?.own ?? 0), sample = Number(res.rows[0]?.sample ?? 0), one = adding ? 1 : 0
  return uploadsUsed(adding && isSampleKey(adding.projectKey) ? { own, sample: sample + 1 } : { own: own + one, sample })
}

/** Always scoped to the caller's organization and workspaces — a schedule id alone never grants access. */
export async function getScheduleById(id: string, orgId: string): Promise<Schedule | undefined> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 3)
  const res = await query(`SELECT * FROM schedules WHERE id=$1 AND org_id=$2${ws.and}`, [id, orgId, ...ws.params])
  return res.rows[0] ? rowToSchedule(res.rows[0]) : undefined
}

/** The helpers that take `q` run inside the caller's transaction when given one (its schema is ready by then). */
export async function createSchedule(s: Schedule, q?: Exec): Promise<Schedule> {
  if (!q) await initSchema()
  await (q ?? query)(`INSERT INTO schedules (id,user_id,org_id,name,version,source_type,file_name,uploaded_at,activity_count,relationship_count,project_start,project_finish,data_date,variance_days,critical_count,percent_complete,calendars,default_calendar_id,warnings,plan_id,project_type,region,gross_sqft,analysis,project_key,in_history,workspace_id,version_typed,data_date_entered,schedule_options,classification)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31)`,
    [s.id, s.userId, s.orgId, s.name, s.version, s.sourceType, s.fileName, s.uploadedAt, s.activityCount, s.relationshipCount, s.projectStart, s.projectFinish, s.dataDate, s.varianceDays, s.criticalCount, s.percentComplete,
      JSON.stringify(s.calendars), s.defaultCalendarId, JSON.stringify(s.warnings), s.planId, s.projectType, s.region, s.grossSqft,
      s.analysis ? JSON.stringify(s.analysis) : null, s.projectKey ?? null, s.inHistory ?? true, s.workspaceId ?? null, s.versionTyped ?? null, s.dataDateEntered ?? false, s.options ? JSON.stringify(s.options) : null, s.classification ?? null])
  return s
}

/**
 * Store RunF9's analysis (and the numbers lists show) after a recalculation. `read`: the schedule it was calculated from;
 * when its file was read again or its data date or progress mode changed meanwhile, nothing is stored.
 */
export async function updateScheduleAnalysis(id: string, orgId: string, a: { analysis: ScheduleAnalysis; projectFinish: string | null; varianceDays: number | null; criticalCount: number }, read?: Pick<Schedule, 'analysis' | 'dataDate'>, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)(`UPDATE schedules SET analysis=$3, project_finish=$4, variance_days=$5, critical_count=$6 WHERE id=$1 AND org_id=$2
    ${read ? `AND data_date IS NOT DISTINCT FROM $7 AND concat_ws('/', COALESCE(analysis->>'engine', ''), COALESCE(analysis->'reread'->>'at', ''), COALESCE(analysis->>'progressMode', '')) = $8` : ''}`,
  [id, orgId, JSON.stringify(a.analysis), a.projectFinish, a.varianceDays, a.criticalCount,
    ...(read ? [read.dataDate, [read.analysis?.engine ?? '', read.analysis?.reread?.at ?? '', read.analysis?.progressMode ?? ''].join('/')] : [])])
}

/** Designate (or clear, with null) the earlier upload this schedule's variance, BEI and reports measure against. */
export async function setScheduleBaseline(id: string, orgId: string, baselineScheduleId: string | null, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)('UPDATE schedules SET baseline_schedule_id=$3 WHERE id=$1 AND org_id=$2', [id, orgId, baselineScheduleId])
}

/** Baseline facts captured at import (embedded P6 baseline, file target assessment). */
export async function setScheduleBaselineMeta(id: string, orgId: string, meta: BaselineMeta | null, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  // Read again, a file still belongs to the project it was filed under: the Project ID stays unless a new one is given.
  await (q ?? query)(`UPDATE schedules SET baseline_meta=CASE WHEN baseline_meta->>'projectCode' IS NULL THEN $3::jsonb ELSE jsonb_build_object('projectCode', baseline_meta->'projectCode') || COALESCE($3::jsonb, '{}'::jsonb) END WHERE id=$1 AND org_id=$2`, [id, orgId, meta ? JSON.stringify(meta) : null])
}

/** The import exception report captured when the file was parsed. */
export async function setScheduleImportExceptions(id: string, orgId: string, report: ExceptionReport | null, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)('UPDATE schedules SET import_exceptions=$3 WHERE id=$1 AND org_id=$2', [id, orgId, report ? JSON.stringify(report) : null])
}

/** Designate (or clear, with null) the schedule's contract/finish milestone. */
export async function setScheduleFinishMilestone(id: string, orgId: string, finishMilestoneId: string | null, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)('UPDATE schedules SET finish_milestone_id=$3 WHERE id=$1 AND org_id=$2', [id, orgId, finishMilestoneId])
}

/** Set (or clear, with null) the required date of the contract milestone entered in RunF9. */
export async function setScheduleRequiredFinish(id: string, orgId: string, requiredFinish: string | null, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)('UPDATE schedules SET required_finish=$3 WHERE id=$1 AND org_id=$2', [id, orgId, requiredFinish])
}

export async function setScheduleInHistory(id: string, orgId: string, inHistory: boolean, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)('UPDATE schedules SET in_history=$3 WHERE id=$1 AND org_id=$2', [id, orgId, inHistory])
}

/** Upload metadata set after the row is created (origin, classification, RunF9 re-import, history override). */
export async function updateScheduleMeta(id: string, orgId: string, m: { classification?: Schedule['classification']; uploadOrigin?: Schedule['uploadOrigin']; runf9Export?: boolean; historyOverride?: boolean }, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  const sets: string[] = []
  const vals: unknown[] = [id, orgId]
  const add = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`) }
  if (m.classification !== undefined) add('classification', m.classification)
  if (m.uploadOrigin !== undefined) add('upload_origin', m.uploadOrigin)
  if (m.runf9Export !== undefined) add('planora_export', m.runf9Export)
  if (m.historyOverride !== undefined) add('history_override', m.historyOverride)
  if (!sets.length) return
  await (q ?? query)(`UPDATE schedules SET ${sets.join(', ')} WHERE id=$1 AND org_id=$2`, vals)
}

/** Set (or clear, with null) the data date of an upload whose file has none. Its stored dates are out of date until it is calculated again (engine 0, see reread.ts). */
export async function setScheduleDataDate(id: string, orgId: string, dataDate: string | null, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)(`UPDATE schedules SET data_date=$3, data_date_entered=TRUE,
    analysis=CASE WHEN (analysis->>'engine')::int > 1 THEN jsonb_set(analysis, '{engine}', '0') ELSE analysis END WHERE id=$1 AND org_id=$2`, [id, orgId, dataDate])
}

/** Relabel an upload (its version label, e.g. "Update 3" or "Baseline"). */
export async function setScheduleVersion(id: string, orgId: string, version: string, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)('UPDATE schedules SET version=$3, version_typed=TRUE WHERE id=$1 AND org_id=$2', [id, orgId, version])
}

/** Say that nobody chose this upload's label (RunF9 gave it): a P6 baseline embedded in a file then comes before it. */
export async function setScheduleVersionAutomatic(id: string, orgId: string, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)('UPDATE schedules SET version_typed=FALSE WHERE id=$1 AND org_id=$2', [id, orgId])
}

/**
 * True when a file with this SHA-256 was exported by RunF9 for this organization (the export audit
 * records carry the SHA-256 of what was downloaded): an upload of it is a re-import of RunF9 output.
 */
export async function isRunF9ExportSha(orgId: string, sha256: string): Promise<boolean> {
  await initSchema()
  const res = await query(`SELECT 1 FROM audit_events WHERE org_id=$1 AND action IN ('schedule.export', 'plan.export') AND detail->>'sha256' = $2 LIMIT 1`, [orgId, sha256])
  return res.rows.length > 0
}

/** Every upload in the same update series, oldest data date first. */
/**
 * `workspaceId` (a workspace id, or null for organization-wide) keeps the series inside one workspace:
 * two walled matters can hold a project with the same P6 name, and one's updates are not the other's.
 * Pass the schedule's own workspace whenever the series is "this project's updates".
 */
export async function getScheduleSeries(orgId: string, projectKey: string, workspaceId?: string | null): Promise<Schedule[]> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 3)
  const same = workspaceId === undefined ? '' : ` AND workspace_id IS NOT DISTINCT FROM $${3 + ws.params.length}`
  const res = await query(`SELECT * FROM schedules WHERE org_id=$1 AND project_key=$2 AND source_type <> 'generated'${ws.and}${same}
    ORDER BY data_date NULLS FIRST, uploaded_at`, [orgId, projectKey, ...ws.params, ...(workspaceId === undefined ? [] : [workspaceId])])
  return res.rows.map(rowToSchedule)
}

/** The Project ID part of project_key, without the endings of a project kept separate (baseProjectKey in upload-keys.ts). */
export const BASE_KEY_SQL = `left(regexp_replace(project_key, '(#[0-9a-f]{12}(-[0-9]+)?)+$', ''), 100)`
/** The visible uploads of every project filed under one Project ID, those kept separate included; same order as a series. */
export async function getScheduleFamily(orgId: string, baseKey: string): Promise<Schedule[]> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 3)
  const res = await query(`SELECT * FROM schedules WHERE org_id=$1 AND ${BASE_KEY_SQL} = $2 AND source_type <> 'generated'${ws.and}
    ORDER BY data_date NULLS FIRST, uploaded_at`, [orgId, baseKey, ...ws.params])
  return res.rows.map(rowToSchedule)
}

export async function saveScheduleFile(f: { scheduleId: string; orgId: string; fileName: string; sha256: string; content: Buffer; kept?: { connectionId: string; objectKey: string } | null; from?: { connectionId: string; key: string } | null }, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  // Kept in the firm's own storage: RunF9 records only where it is (content left empty).
  await (q ?? query)(`INSERT INTO schedule_files (schedule_id, org_id, file_name, sha256, size_bytes, content, storage_connection_id, object_key, source_connection_id, source_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (schedule_id) DO NOTHING`,
  [f.scheduleId, f.orgId, f.fileName, f.sha256, f.content.length, f.kept ? Buffer.alloc(0) : f.content, f.kept?.connectionId ?? null, f.kept?.objectKey ?? null, f.from?.connectionId ?? null, f.from?.key ?? null])
}

/** Uploads among `scheduleIds` whose stored original file has this SHA-256 (identical bytes). */
export async function findScheduleFilesBySha(orgId: string, sha256: string, scheduleIds: string[], q?: Exec): Promise<string[]> {
  if (!scheduleIds.length) return []
  if (!q) await initSchema()
  const res = await (q ?? query)('SELECT schedule_id FROM schedule_files WHERE org_id=$1 AND sha256=$2 AND schedule_id = ANY($3::text[])', [orgId, sha256, scheduleIds])
  return res.rows.map(r => String(r.schedule_id))
}

/**
 * The visible uploads whose original file has this SHA-256, newest first. `unnamed` keeps only uploads that belong to
 * no update series (their file names no project).
 */
export async function findSchedulesBySha(orgId: string, sha256: string, opts: { unnamed?: boolean } = {}): Promise<Schedule[]> {
  await initSchema()
  const ws = await workspaceScope('s.workspace_id', 3)
  const res = await query(`SELECT s.* FROM schedules s JOIN schedule_files f ON f.schedule_id = s.id AND f.org_id = s.org_id
    WHERE s.org_id=$1 AND f.sha256=$2${opts.unnamed ? ' AND s.project_key IS NULL' : ''}${ws.and} ORDER BY s.uploaded_at DESC LIMIT 20`, [orgId, sha256, ...ws.params])
  return res.rows.map(rowToSchedule)
}

export async function getScheduleFile(scheduleId: string, orgId: string): Promise<{ fileName: string; sha256: string; content: Buffer; createdAt: string } | undefined> {
  await initSchema()
  const ws = await workspaceScope('s.workspace_id', 3)
  const res = await query(`SELECT f.file_name, f.sha256, f.content, f.created_at, f.size_bytes, f.storage_connection_id, f.object_key FROM schedule_files f JOIN schedules s ON s.id = f.schedule_id AND s.org_id = f.org_id
    WHERE f.schedule_id=$1 AND f.org_id=$2${ws.and}`, [scheduleId, orgId, ...ws.params])
  const r = res.rows[0]
  if (!r) return undefined
  let content = r.content as Buffer
  if (r.storage_connection_id && r.object_key && content.length === 0) {
    // Kept in the firm's own cloud storage: read it back and make sure it is the file that was uploaded.
    const { fetchKeptOriginal } = await import('@/lib/storage/kept')
    content = await fetchKeptOriginal(orgId, String(r.storage_connection_id), String(r.object_key), String(r.sha256), Number(r.size_bytes))
  }
  return { fileName: r.file_name, sha256: r.sha256, content, createdAt: String(r.created_at) }
}

/** File name and SHA-256 of the stored original (no content), for provenance headers. */
export async function getScheduleFileMeta(scheduleId: string, orgId: string): Promise<{ fileName: string; sha256: string } | undefined> {
  await initSchema()
  const res = await query('SELECT file_name, sha256 FROM schedule_files WHERE schedule_id=$1 AND org_id=$2', [scheduleId, orgId])
  const r = res.rows[0]
  return r ? { fileName: String(r.file_name), sha256: String(r.sha256) } : undefined
}

export async function updateScheduleProfile(id: string, orgId: string, p: { projectType?: string | null; region?: string | null; grossSqft?: number | null }, q?: Exec): Promise<void> {
  if (!q) await initSchema()
  // A key that is present is written, null included (that clears the tag); a key that is absent is left alone.
  await (q ?? query)('UPDATE schedules SET project_type=CASE WHEN $6 THEN $3 ELSE project_type END, region=CASE WHEN $7 THEN $4 ELSE region END, gross_sqft=CASE WHEN $8 THEN $5 ELSE gross_sqft END WHERE id=$1 AND org_id=$2',
    [id, orgId, p.projectType ?? null, p.region ?? null, p.grossSqft ?? null, p.projectType !== undefined, p.region !== undefined, p.grossSqft !== undefined])
}

export async function deleteSchedule(id: string, orgId: string, q: Exec = query): Promise<boolean> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 3)
  const res = await q(`DELETE FROM schedules WHERE id=$1 AND org_id=$2${ws.and}`, [id, orgId, ...ws.params])
  if (!(res.rowCount ?? 0)) return false
  await purgeOrphanSiteData(orgId, q)
  // A deleted upload is no longer the project's baseline or comparison schedule.
  await q('UPDATE project_schedule_roles SET baseline_schedule_id=NULL WHERE org_id=$1 AND baseline_schedule_id=$2', [orgId, id])
  await q('UPDATE project_schedule_roles SET comparison_schedule_id=NULL WHERE org_id=$1 AND comparison_schedule_id=$2', [orgId, id])
  return true
}

/**
 * Site captures are filed under the project (see registerKey), not under one upload. When the project's last
 * upload is gone nothing could list or delete them any more, so they go with it: their photos and voice notes too.
 */
export async function purgeOrphanSiteData(orgId: string, q: Exec = query): Promise<number> {
  const gone = `NOT EXISTS (
    SELECT 1 FROM schedules s WHERE s.org_id=$1 AND c.project_key =
      CASE WHEN s.project_key IS NULL OR s.project_key = '' THEN 'schedule:' || s.id
           WHEN s.workspace_id IS NOT NULL THEN 'ws:' || s.workspace_id || '|' || s.project_key
           ELSE s.project_key END)`
  const res = await q(`DELETE FROM site_captures c WHERE c.org_id=$1 AND ${gone}`, [orgId])
  // The drawings of the project's levels are filed the same way and go the same way.
  await q(`DELETE FROM site_plans c WHERE c.org_id=$1 AND ${gone}`, [orgId])
  return res.rowCount ?? 0
}

/* ─── Activities & relationships ────────────────────── */

export interface Activity {
  id: string; scheduleId: string; activityId: string; name: string; wbs: string
  duration: number; remainingDuration: number; percentComplete: number
  earlyStart: string | null; earlyFinish: string | null; lateStart: string | null; lateFinish: string | null
  actualStart: string | null; actualFinish: string | null; baselineStart: string | null; baselineFinish: string | null
  totalFloat: number; freeFloat: number; isCritical: boolean
  status: 'not_started' | 'in_progress' | 'complete'; activityType: 'task' | 'milestone' | 'loe' | 'summary'
  /** Milestones: P6 start (TT_Mile) or finish (TT_FinMile) milestone; null when the source does not say */
  milestoneKind?: 'start' | 'finish' | null
  /** Source calendar id (as referenced in the schedule's calendars list) */
  calendarId?: string | null
  constraintType?: string | null; constraintDate?: string | null
  /** Canonical category from semantic normalization (src/lib/semantic/taxonomy.ts) */
  category?: string | null
  /** Source-system id (P6 task_id, MSP UID) used to resolve relationships */
  sourceId?: string | null
  /** Exact values the file gives in hours or minutes (working minutes on the activity's calendar); null = use the days */
  durationMinutes?: number | null; remainingMinutes?: number | null
  /** The dates above with their time of day (yyyy-mm-ddTHH:MM); they count only while they fall on the same day */
  actualStartAt?: string | null; actualFinishAt?: string | null; constraintAt?: string | null
  /** P6 secondary constraint */
  constraint2Type?: string | null; constraint2Date?: string | null; constraint2At?: string | null
  /** Suspended work: when it stopped and when the remaining duration resumes (may carry a time) */
  suspendDate?: string | null; resumeDate?: string | null
  /** Dates given by other projects: P6 external early start / external late finish (may carry a time) */
  externalEarlyStart?: string | null; externalLateFinish?: string | null
  /** Node of the file's WBS (getScheduleWbs) */
  wbsId?: string | null
}

const numOrNull = (v: unknown) => (v == null ? null : Number(v))
/** Minutes are stored whole. */
const wholeOrNull = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Math.round(v))

function rowToActivity(row: Record<string, unknown>): Activity {
  return {
    id: row.id as string, scheduleId: row.schedule_id as string, activityId: row.activity_id as string, name: row.name as string, wbs: row.wbs as string,
    duration: Number(row.duration), remainingDuration: Number(row.remaining_duration), percentComplete: Number(row.percent_complete),
    earlyStart: row.early_start as string | null, earlyFinish: row.early_finish as string | null, lateStart: row.late_start as string | null, lateFinish: row.late_finish as string | null,
    actualStart: row.actual_start as string | null, actualFinish: row.actual_finish as string | null, baselineStart: row.baseline_start as string | null, baselineFinish: row.baseline_finish as string | null,
    totalFloat: Number(row.total_float), freeFloat: Number(row.free_float), isCritical: Boolean(row.is_critical),
    status: row.status as Activity['status'], activityType: row.activity_type as Activity['activityType'],
    milestoneKind: row.milestone_kind === 'start' || row.milestone_kind === 'finish' ? row.milestone_kind : null,
    calendarId: (row.calendar_id as string) ?? null, constraintType: (row.constraint_type as string) ?? null, constraintDate: (row.constraint_date as string) ?? null,
    category: (row.category as string) ?? null, sourceId: (row.source_id as string) ?? null,
    durationMinutes: numOrNull(row.duration_minutes), remainingMinutes: numOrNull(row.remaining_minutes),
    actualStartAt: (row.actual_start_at as string) ?? null, actualFinishAt: (row.actual_finish_at as string) ?? null, constraintAt: (row.constraint_at as string) ?? null,
    constraint2Type: (row.constraint2_type as string) ?? null, constraint2Date: (row.constraint2_date as string) ?? null, constraint2At: (row.constraint2_at as string) ?? null,
    suspendDate: (row.suspend_date as string) ?? null, resumeDate: (row.resume_date as string) ?? null,
    externalEarlyStart: (row.external_early_start as string) ?? null, externalLateFinish: (row.external_late_finish as string) ?? null, wbsId: (row.wbs_id as string) ?? null,
  }
}

export async function getActivities(scheduleId: string): Promise<Activity[]> {
  await initSchema()
  const res = await query('SELECT * FROM activities WHERE schedule_id=$1 ORDER BY early_start NULLS LAST, activity_id', [scheduleId])
  return res.rows.map(rowToActivity)
}

/** Values sent per statement. Postgres accepts 65,535; stay well under. */
const BULK_PARAMS = 20_000
async function bulkInsert(table: string, columns: string[], rows: unknown[][], q: Exec = query, onConflict = 'DO NOTHING') {
  const chunk = Math.max(1, Math.floor(BULK_PARAMS / columns.length))
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk)
    const params: unknown[] = []
    const values = slice.map(r => `(${r.map(v => { params.push(v); return `$${params.length}` }).join(',')})`)
    await q(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${values.join(',')} ON CONFLICT (id) ${onConflict}`, params)
  }
}

/**
 * Correct the category of one activity on an uploaded schedule (firm-scoped through the schedule).
 * Returns the activity's name and previous category, or undefined when it is not in this firm's schedule.
 */
export async function setActivityCategory(orgId: string, scheduleId: string, activityId: string, category: string): Promise<{ name: string; previous: string | null } | undefined> {
  await initSchema()
  const cur = await query('SELECT a.name, a.category FROM activities a JOIN schedules s ON s.id = a.schedule_id WHERE s.org_id=$1 AND a.schedule_id=$2 AND a.id=$3', [orgId, scheduleId, activityId])
  const r = cur.rows[0]
  if (!r) return undefined
  await query('UPDATE activities a SET category=$4 FROM schedules s WHERE s.id = a.schedule_id AND s.org_id=$1 AND a.schedule_id=$2 AND a.id=$3', [orgId, scheduleId, activityId, category])
  return { name: String(r.name ?? ''), previous: (r.category as string) ?? null }
}

const ACTIVITY_COLUMNS = ['id', 'schedule_id', 'activity_id', 'name', 'wbs', 'duration', 'remaining_duration', 'percent_complete', 'early_start', 'early_finish', 'late_start', 'late_finish', 'actual_start', 'actual_finish', 'baseline_start', 'baseline_finish', 'total_float', 'free_float', 'is_critical', 'status', 'activity_type', 'calendar_id', 'constraint_type', 'constraint_date', 'category', 'source_id', 'milestone_kind',
  'duration_minutes', 'remaining_minutes', 'actual_start_at', 'actual_finish_at', 'constraint_at', 'constraint2_type', 'constraint2_date', 'constraint2_at', 'suspend_date', 'resume_date', 'external_early_start', 'external_late_finish', 'wbs_id']
export async function createActivities(activities: Activity[], q?: Exec, onConflict?: string): Promise<void> {
  if (!q) await initSchema()
  await bulkInsert('activities', ACTIVITY_COLUMNS,
    activities.map(a => [a.id, a.scheduleId, a.activityId, a.name, a.wbs, a.duration, a.remainingDuration, a.percentComplete, a.earlyStart, a.earlyFinish, a.lateStart, a.lateFinish, a.actualStart, a.actualFinish, a.baselineStart, a.baselineFinish, a.totalFloat, a.freeFloat, a.isCritical, a.status, a.activityType, a.calendarId ?? null, a.constraintType ?? null, a.constraintDate ?? null, a.category ?? null, a.sourceId ?? null, a.milestoneKind ?? null,
      wholeOrNull(a.durationMinutes), wholeOrNull(a.remainingMinutes), a.actualStartAt ?? null, a.actualFinishAt ?? null, a.constraintAt ?? null, a.constraint2Type ?? null, a.constraint2Date ?? null, a.constraint2At ?? null, a.suspendDate ?? null, a.resumeDate ?? null, a.externalEarlyStart ?? null, a.externalLateFinish ?? null, a.wbsId ?? null]), q, onConflict)
}

/** The activities of an upload that was read again: rows with a known id are updated, new ones added, the others removed. */
export async function replaceActivities(scheduleId: string, orgId: string, activities: Activity[], q: Exec): Promise<void> {
  await q('DELETE FROM activities a USING schedules s WHERE s.id=a.schedule_id AND s.org_id=$3 AND a.schedule_id=$1 AND NOT (a.id = ANY($2::text[]))', [scheduleId, activities.map(a => a.id), orgId])
  await createActivities(activities, q, `DO UPDATE SET ${ACTIVITY_COLUMNS.slice(2).map(c => `${c}=EXCLUDED.${c}`).join(', ')} WHERE activities.schedule_id=EXCLUDED.schedule_id`)
}

/** Stores the calculated dates and float of activities (what the master schedule and a series' baseline read) after their inputs changed. */
export async function writeActivityDates(scheduleId: string, orgId: string, activities: Activity[], q: Exec): Promise<void> {
  const col = <T,>(f: (a: Activity) => T) => activities.map(f)
  await q(`UPDATE activities a SET early_start=n.es, early_finish=n.ef, late_start=n.ls, late_finish=n.lf, total_float=n.tf, free_float=n.ff, is_critical=n.c
    FROM schedules s, unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::numeric[], $8::numeric[], $9::boolean[]) AS n(id, es, ef, ls, lf, tf, ff, c)
    WHERE s.id=a.schedule_id AND s.org_id=$10 AND a.schedule_id=$1 AND a.id=n.id`,
  [scheduleId, col(a => a.id), col(a => a.earlyStart), col(a => a.earlyFinish), col(a => a.lateStart), col(a => a.lateFinish), col(a => a.totalFloat), col(a => a.freeFloat), col(a => a.isCritical), orgId])
}

export interface Relationship {
  id: string; scheduleId: string; predecessorId: string; successorId: string; type: 'FS' | 'SS' | 'FF' | 'SF'; lag: number
  /** The exact lag in minutes of the calendar lags are counted on; null = use the days */
  lagMinutes?: number | null
  /** This relationship's own lag calendar, over the schedule's option */
  lagCalendar?: LagCalendar | null
}

export async function getRelationships(scheduleId: string): Promise<Relationship[]> {
  await initSchema()
  const res = await query('SELECT * FROM relationships WHERE schedule_id=$1', [scheduleId])
  return res.rows.map(row => ({ id: row.id, scheduleId: row.schedule_id, predecessorId: row.predecessor_id, successorId: row.successor_id, type: row.type, lag: Number(row.lag), lagMinutes: numOrNull(row.lag_minutes), lagCalendar: (row.lag_calendar as LagCalendar) ?? null }))
}

export async function createRelationships(rels: Relationship[], q?: Exec): Promise<void> {
  if (!q) await initSchema()
  await bulkInsert('relationships', ['id', 'schedule_id', 'predecessor_id', 'successor_id', 'type', 'lag', 'lag_minutes', 'lag_calendar'],
    rels.map(r => [r.id, r.scheduleId, r.predecessorId, r.successorId, r.type, r.lag, wholeOrNull(r.lagMinutes), r.lagCalendar ?? null]), q)
}

/** The project itself is kept as one more entry of the stored list, under an id no file uses. */
const PROJECT_NODE = 'runf9:project'
/** The file's work breakdown structure, kept beside the schedule (lists do not load it). */
export async function saveScheduleWbs(scheduleId: string, orgId: string, nodes: WbsNode[], q?: Exec, project?: SourceWbs['project']): Promise<void> {
  if (!q) await initSchema()
  await (q ?? query)(`INSERT INTO schedule_wbs (schedule_id, org_id, nodes) VALUES ($1,$2,$3)
    ON CONFLICT (schedule_id) DO UPDATE SET nodes=EXCLUDED.nodes WHERE schedule_wbs.org_id=EXCLUDED.org_id`, [scheduleId, orgId, JSON.stringify([...(project ? [{ id: PROJECT_NODE, parentId: null, ...project, seq: -1 }] : []), ...nodes])])
}
export async function getScheduleWbs(scheduleId: string, orgId: string): Promise<WbsNode[]> {
  await initSchema()
  const res = await query('SELECT nodes FROM schedule_wbs WHERE schedule_id=$1 AND org_id=$2', [scheduleId, orgId])
  return ((res.rows[0]?.nodes as WbsNode[]) ?? []).filter(n => n.id !== PROJECT_NODE)
}
/** The same nodes with the project they sit under (null for files that name none and older uploads). */
export async function getScheduleWbsTree(scheduleId: string, orgId: string): Promise<SourceWbs> {
  await initSchema()
  const res = await query('SELECT nodes FROM schedule_wbs WHERE schedule_id=$1 AND org_id=$2', [scheduleId, orgId])
  const all = (res.rows[0]?.nodes as WbsNode[]) ?? [], project = all.find(n => n.id === PROJECT_NODE)
  return { project: project ? { code: project.code, name: project.name } : null, nodes: all.filter(n => n.id !== PROJECT_NODE) }
}

/* ─── Edits to uploaded schedules (override layer) and risk inputs ── */

export interface StoredScheduleEdit extends ScheduleEdit {
  revertedAt: string | null; revertedBy: string | null; revertReason: string | null
}

function rowToEdit(r: Record<string, unknown>): StoredScheduleEdit {
  return {
    id: String(r.id), change: r.change as ScheduleEditChange, reason: String(r.reason), by: String(r.user_id ?? ''), byName: (r.user_name as string) ?? null,
    at: new Date(String(r.created_at)).toISOString(), source: r.source === 'recovery' || r.source === 'leveling' || r.source === 'instruction' ? r.source : 'manual', optionId: (r.option_id as string) ?? null,
    revertedAt: r.reverted_at ? new Date(String(r.reverted_at)).toISOString() : null, revertedBy: (r.reverted_by as string) ?? null, revertReason: (r.revert_reason as string) ?? null,
  }
}

/** All edits of one firm's schedule, oldest first (reverted ones included, flagged). */
export async function getScheduleEdits(scheduleId: string, orgId: string): Promise<StoredScheduleEdit[]> {
  await initSchema()
  const res = await query('SELECT * FROM schedule_edits WHERE schedule_id=$1 AND org_id=$2 ORDER BY created_at, id', [scheduleId, orgId])
  return res.rows.map(rowToEdit)
}

/** Store edits atomically (a recovery option may be several edits). */
export async function addScheduleEdits(scheduleId: string, orgId: string, edits: ScheduleEdit[]): Promise<void> {
  await initSchema()
  await withTransaction(async q => {
    for (const e of edits) {
      await q(`INSERT INTO schedule_edits (id, schedule_id, org_id, kind, change, reason, source, option_id, user_id, user_name, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [e.id, scheduleId, orgId, e.change.kind, JSON.stringify(e.change), e.reason, e.source ?? 'manual', e.optionId ?? null, e.by, e.byName ?? null, e.at])
    }
  })
}

/** Revert (not delete) an edit; returns false when there is no active edit with that id in this firm's schedule. */
export async function revertScheduleEdit(scheduleId: string, orgId: string, editId: string, by: string, reason: string): Promise<boolean> {
  await initSchema()
  const res = await query('UPDATE schedule_edits SET reverted_at=NOW(), reverted_by=$4, revert_reason=$5 WHERE id=$3 AND schedule_id=$1 AND org_id=$2 AND reverted_at IS NULL', [scheduleId, orgId, editId, by, reason])
  return (res.rowCount ?? 0) > 0
}

export interface ScheduleRiskInputs { ranges: SraRange[]; events: SraRiskEvent[]; commitments: SraCommitment[]; updatedBy: string | null; updatedAt: string | null }

export async function getScheduleRiskInputs(scheduleId: string, orgId: string): Promise<ScheduleRiskInputs> {
  await initSchema()
  const res = await query('SELECT * FROM schedule_risk_inputs WHERE schedule_id=$1 AND org_id=$2', [scheduleId, orgId])
  const r = res.rows[0]
  return r ? { ranges: (r.ranges as SraRange[]) || [], events: (r.events as SraRiskEvent[]) || [], commitments: (r.commitments as SraCommitment[] | undefined) || [], updatedBy: r.updated_by ?? null, updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : null }
    : { ranges: [], events: [], commitments: [], updatedBy: null, updatedAt: null }
}

export async function saveScheduleRiskInputs(scheduleId: string, orgId: string, inputs: { ranges: SraRange[]; events: SraRiskEvent[]; commitments?: SraCommitment[] }, by: string): Promise<void> {
  await initSchema()
  await query(`INSERT INTO schedule_risk_inputs (schedule_id, org_id, ranges, events, commitments, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,NOW())
    ON CONFLICT (schedule_id) DO UPDATE SET ranges=EXCLUDED.ranges, events=EXCLUDED.events, commitments=EXCLUDED.commitments, updated_by=EXCLUDED.updated_by, updated_at=NOW()
    WHERE schedule_risk_inputs.org_id=EXCLUDED.org_id`, [scheduleId, orgId, JSON.stringify(inputs.ranges), JSON.stringify(inputs.events), JSON.stringify(inputs.commitments ?? []), by])
}

/* ─── Firm history (private to one org) ─────────────── */

export interface HistoryRow {
  scheduleId: string
  projectType: string | null
  region: string | null
  grossSqft: number | null
  category: string
  name: string
  calendarId: string | null
  duration: number
  baselineStart: string | null
  baselineFinish: string | null
  actualStart: string | null
  actualFinish: string | null
}

/**
 * Activities from the firm's OWN past schedules, used to ground durations.
 * The org_id filter is the privacy boundary: competitors' data is never read.
 * Only uploads selectHistorySchedules accepts count (as-built, one per project, no RunF9 re-imports,
 * no third-party schedules), and none when the organization turned firm history off for its uploads.
 * Workspace walls apply too: a member never gets durations from a matter they are walled off from.
 */
/** The uploads firm history may learn from (see getOrgHistory), for the org and the caller's workspace walls. */
async function orgHistorySelection(orgId: string, excludeScheduleId?: string): Promise<HistorySelection> {
  await initSchema()
  const ws = await workspaceScope('s.workspace_id', 3)
  const org = await query('SELECT settings FROM organizations WHERE id=$1', [orgId])
  const orgOptOut = (org.rows[0]?.settings as Record<string, unknown> | null)?.historyExcludeUploads === true
  const cand = await query(`
    SELECT s.id, s.name, s.version, s.project_key, s.data_date, s.uploaded_at, s.in_history, s.history_override, s.planora_export, s.upload_origin,
           COUNT(a.id) FILTER (WHERE a.activity_type NOT IN ('loe', 'summary')) AS work_count,
           COUNT(a.id) FILTER (WHERE a.activity_type NOT IN ('loe', 'summary') AND a.actual_finish IS NULL) AS open_count
    FROM schedules s LEFT JOIN activities a ON a.schedule_id = s.id
    WHERE s.org_id = $1 AND ($2::text IS NULL OR s.id <> $2) AND s.source_type <> 'generated'${ws.and}
    GROUP BY s.id`, [orgId, excludeScheduleId ?? null, ...ws.params])
  // The sample project is invented: it never teaches firm history, whatever its settings say.
  const selection = selectHistorySchedules(cand.rows.filter(r => !isSampleKey(r.project_key)).map(r => ({
    id: r.id, name: r.name, version: r.version, projectKey: r.project_key ?? null, dataDate: r.data_date ?? null, uploadedAt: String(r.uploaded_at),
    inHistory: r.in_history !== false, historyOverride: r.history_override === true, runf9Export: r.planora_export === true,
    uploadOrigin: r.upload_origin === 'own' || r.upload_origin === 'third_party' ? r.upload_origin : null,
    workCount: Number(r.work_count), openCount: Number(r.open_count),
  })), { orgOptOut })
  return selection
}

export async function getOrgHistory(orgId: string, excludeScheduleId?: string): Promise<{ rows: HistoryRow[]; calendars: Record<string, WorkCalendar[]>; selection: HistorySelection }> {
  const selection = await orgHistorySelection(orgId, excludeScheduleId)
  if (!selection.included.length) return { rows: [], calendars: {}, selection }
  const res = await query(`
    SELECT a.schedule_id, s.project_type, s.region, s.gross_sqft, a.category, a.name, a.calendar_id, a.duration,
           a.baseline_start, a.baseline_finish, a.actual_start, a.actual_finish
    FROM activities a JOIN schedules s ON s.id = a.schedule_id
    WHERE s.org_id = $1 AND s.id = ANY($2::text[])
      AND a.category IS NOT NULL AND a.category <> 'other' AND a.activity_type = 'task' ORDER BY a.schedule_id, a.id`, [orgId, selection.included])
  const cal = await query(`SELECT id, calendars FROM schedules WHERE org_id=$1 AND id = ANY($2::text[])`, [orgId, selection.included])
  return {
    rows: res.rows.map(r => ({
      scheduleId: r.schedule_id, projectType: r.project_type, region: r.region, grossSqft: r.gross_sqft != null ? Number(r.gross_sqft) : null,
      category: r.category, name: r.name, calendarId: r.calendar_id, duration: Number(r.duration),
      baselineStart: r.baseline_start, baselineFinish: r.baseline_finish, actualStart: r.actual_start, actualFinish: r.actual_finish,
    })),
    calendars: Object.fromEntries(cal.rows.map(r => [r.id, r.calendars as WorkCalendar[]])),
    selection,
  }
}

/**
 * The logic of the firm's OWN past schedules (the same uploads firm history learns from, same org and
 * workspace boundaries), for learning its sequencing style: activities (id, code, name, WBS, type) and
 * relationships per schedule.
 */
export async function getOrgHistoryLogic(orgId: string, excludeScheduleId?: string): Promise<{ scheduleId: string; activities: Pick<Activity, 'id' | 'activityId' | 'name' | 'wbs' | 'activityType'>[]; links: Pick<Relationship, 'predecessorId' | 'successorId' | 'type' | 'lag'>[] }[]> {
  const selection = await orgHistorySelection(orgId, excludeScheduleId)
  if (!selection.included.length) return []
  const [acts, rels] = await Promise.all([
    query(`SELECT a.id, a.schedule_id, a.activity_id, a.name, a.wbs, a.activity_type FROM activities a JOIN schedules s ON s.id = a.schedule_id
      WHERE s.org_id = $1 AND s.id = ANY($2::text[])`, [orgId, selection.included]),
    query(`SELECT r.schedule_id, r.predecessor_id, r.successor_id, r.type, r.lag FROM relationships r JOIN schedules s ON s.id = r.schedule_id
      WHERE s.org_id = $1 AND s.id = ANY($2::text[])`, [orgId, selection.included]),
  ])
  const out = new Map(selection.included.map(id => [id, { scheduleId: id, activities: [] as Pick<Activity, 'id' | 'activityId' | 'name' | 'wbs' | 'activityType'>[], links: [] as Pick<Relationship, 'predecessorId' | 'successorId' | 'type' | 'lag'>[] }]))
  for (const r of acts.rows) out.get(r.schedule_id)?.activities.push({ id: r.id, activityId: r.activity_id, name: r.name, wbs: r.wbs ?? null, activityType: r.activity_type })
  for (const r of rels.rows) out.get(r.schedule_id)?.links.push({ predecessorId: r.predecessor_id, successorId: r.successor_id, type: r.type ?? 'FS', lag: Number(r.lag) || 0 })
  return [...out.values()]
}

/* ─── Chat ──────────────────────────────────────────── */

export interface ChatMessage {
  id: string; scheduleId: string; userId: string; role: 'user' | 'assistant'; content: string; createdAt: string
  /** Project documents an answer quoted (redacted when one of them is deleted) */
  documentIds?: string[]
}

export async function getChatMessages(scheduleId: string, userId: string): Promise<ChatMessage[]> {
  await initSchema()
  const res = await query('SELECT * FROM chat_messages WHERE schedule_id=$1 AND user_id=$2 ORDER BY created_at ASC', [scheduleId, userId])
  return res.rows.map(row => ({ id: row.id, scheduleId: row.schedule_id, userId: row.user_id, role: row.role, content: row.content, createdAt: row.created_at }))
}

export async function createChatMessage(msg: ChatMessage): Promise<void> {
  await initSchema()
  if (msg.documentIds?.length) {
    await query('INSERT INTO chat_messages (id,schedule_id,user_id,role,content,created_at,document_ids) VALUES ($1,$2,$3,$4,$5,$6,$7)', [msg.id, msg.scheduleId, msg.userId, msg.role, msg.content, msg.createdAt, msg.documentIds])
    return
  }
  await query('INSERT INTO chat_messages (id,schedule_id,user_id,role,content,created_at) VALUES ($1,$2,$3,$4,$5,$6)', [msg.id, msg.scheduleId, msg.userId, msg.role, msg.content, msg.createdAt])
}

/* ─── Plans (interview → generated schedule) ────────── */

export interface ExpertReview {
  id: string
  reviewer: string
  verdict: 'approve' | 'approve_with_comments' | 'reject'
  comment: string
  /** Optional per-activity notes: activity id -> note */
  activityNotes?: Record<string, string>
  at: string
  /** Account that recorded the review (for separation-of-duties checks) */
  reviewerUserId?: string
  /** Schedule generation the review applies to (an approval goes stale when the schedule is regenerated) */
  generatedAt?: string
}

export interface PlanDecision { decision: 'accept' | 'fix'; note: string; by: string; at: string }

export interface AuditEntry { at: string; by: string; action: string; detail?: string; /** User id of who did it, on entries that change the schedule (for independent review) */ byId?: string }

export interface Plan {
  id: string; orgId: string; userId: string; name: string
  answers: Record<string, Answer>
  /** Follow-up questions proposed by the model (validated), asked alongside the rule-based ones */
  extraQuestions: Question[]
  generated: GeneratedSchedule | null
  reviews: ExpertReview[]
  audit: AuditEntry[]
  /** Scheduler decisions on quality findings, e.g. { "dcma:6": { decision: 'accept', note, by, at } } */
  decisions: Record<string, PlanDecision>
  scheduleId: string | null
  /** Matter / engagement workspace; null = organization-wide */
  workspaceId?: string | null
  createdAt: string; updatedAt: string
  /** Optimistic-locking version; incremented on every save. */
  version: number
}

/** Audit entries already persisted when the plan was loaded (new ones are appended to the audit log on save). */
const loadedAuditLength = new WeakMap<Plan, number>()

const isoTs = (v: unknown) => { const d = v instanceof Date ? v : new Date(String(v)); return isNaN(d.getTime()) ? String(v) : d.toISOString() }

function rowToPlan(r: Record<string, unknown>): Plan {
  return {
    id: r.id as string, orgId: r.org_id as string, userId: r.user_id as string, name: r.name as string,
    answers: (r.answers as Record<string, Answer>) || {}, extraQuestions: (r.extra_questions as Question[]) || [], generated: (r.generated as GeneratedSchedule) || null,
    reviews: (r.reviews as ExpertReview[]) || [], decisions: (r.decisions as Record<string, PlanDecision>) || {}, audit: (r.audit as AuditEntry[]) || [], scheduleId: (r.schedule_id as string) || null,
    workspaceId: (r.workspace_id as string) ?? null,
    createdAt: isoTs(r.created_at), updatedAt: isoTs(r.updated_at), version: Number(r.version ?? 1),
  }
}

function trackPlan(p: Plan): Plan {
  loadedAuditLength.set(p, p.audit.length)
  return p
}

/** The organization's plans the caller may see (organization and workspace scoped). */
export async function listPlans(orgId: string): Promise<Plan[]> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 2)
  const res = await query(`SELECT * FROM plans WHERE org_id=$1${ws.and} ORDER BY updated_at DESC`, [orgId, ...ws.params])
  return res.rows.map(r => trackPlan(rowToPlan(r)))
}

/** Organization and workspace scoped: another firm's or another walled matter's plan is "not found". */
export async function getPlan(id: string, orgId: string): Promise<Plan | undefined> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 3)
  const res = await query(`SELECT * FROM plans WHERE id=$1 AND org_id=$2${ws.and}`, [id, orgId, ...ws.params])
  return res.rows[0] ? trackPlan(rowToPlan(res.rows[0])) : undefined
}

export async function createPlan(p: Pick<Plan, 'id' | 'orgId' | 'userId' | 'name'> & { workspaceId?: string | null }): Promise<Plan> {
  await initSchema()
  const res = await query('INSERT INTO plans (id, org_id, user_id, name, workspace_id) VALUES ($1,$2,$3,$4,$5) RETURNING *', [p.id, p.orgId, p.userId, p.name, p.workspaceId ?? null])
  return trackPlan(rowToPlan(res.rows[0]))
}

export class StalePlanError extends Error {
  constructor() { super('Plan was modified concurrently') }
}

/**
 * Saves a plan with optimistic locking (the row must still be at the version that was loaded) and
 * appends any new plan audit entries to the tamper-evident audit log in the same request. The
 * plan's own audit list is a display copy; audit_events is the complete record.
 */
export async function savePlan(p: Plan): Promise<Plan> {
  await initSchema()
  const res = await query(`UPDATE plans SET name=$3, answers=$4, generated=$5, reviews=$6, audit=$7, schedule_id=$8, extra_questions=$9, decisions=$10, updated_at=NOW(), version=version+1
    WHERE id=$1 AND org_id=$2 AND version=$11 RETURNING *`,
    [p.id, p.orgId, p.name, JSON.stringify(p.answers), p.generated ? JSON.stringify(p.generated) : null, JSON.stringify(p.reviews), JSON.stringify(p.audit.slice(-500)), p.scheduleId, JSON.stringify(p.extraQuestions), JSON.stringify(p.decisions || {}), p.version])
  if (!res.rows[0]) {
    const exists = await query('SELECT 1 FROM plans WHERE id=$1 AND org_id=$2', [p.id, p.orgId])
    if (exists.rows[0]) throw new StalePlanError()
    throw new Error('Plan not found')
  }
  const from = loadedAuditLength.get(p) ?? p.audit.length
  const fresh = p.audit.slice(from)
  if (fresh.length) {
    const { appendAudit } = await import('@/lib/server/audit')
    await appendAudit(fresh.map(e => ({
      orgId: p.orgId, action: `plan.${e.action}`, targetType: 'plan', targetId: p.id,
      detail: { plan: p.name, by: e.by, ...(e.detail ? { detail: e.detail } : {}), version: Number(res.rows[0].version) },
    })))
  }
  return trackPlan(rowToPlan(res.rows[0]))
}

export async function deletePlan(id: string, orgId: string, q: Exec = query): Promise<boolean> {
  await initSchema()
  const ws = await workspaceScope('workspace_id', 3)
  const res = await q(`DELETE FROM plans WHERE id=$1 AND org_id=$2${ws.and}`, [id, orgId, ...ws.params])
  return (res.rowCount ?? 0) > 0
}

/* ─── Responses to the tool's questions about uploaded data ── */

export interface DataQuestionResponse { questionId: string; response: 'intentional' | 'will_fix' | 'not_an_issue'; note: string | null; userId: string; createdAt: string }

export async function getDataQuestionResponses(scheduleId: string): Promise<DataQuestionResponse[]> {
  await initSchema()
  const res = await query('SELECT * FROM data_question_responses WHERE schedule_id=$1', [scheduleId])
  return res.rows.map(r => ({ questionId: r.question_id, response: r.response, note: r.note, userId: r.user_id, createdAt: String(r.created_at) }))
}

export async function saveDataQuestionResponse(scheduleId: string, r: Omit<DataQuestionResponse, 'createdAt'>): Promise<void> {
  await initSchema()
  await query(`INSERT INTO data_question_responses (schedule_id, question_id, response, note, user_id) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (schedule_id, question_id) DO UPDATE SET response=EXCLUDED.response, note=EXCLUDED.note, user_id=EXCLUDED.user_id, created_at=NOW()`,
    [scheduleId, r.questionId, r.response, r.note, r.userId])
}

/* ─── Reviewer dispositions on uploaded submissions ─── */


/** Dispositions recorded on one upload (org-scoped), with the reviewer's name. */
export async function getReviewState(scheduleId: string, orgId: string): Promise<ReviewState> {
  await initSchema()
  const [items, sub] = await Promise.all([
    query(`SELECT d.item_id, d.disposition, d.justification, d.user_id, d.created_at, u.name AS reviewer FROM review_dispositions d
      LEFT JOIN users u ON u.id = d.user_id WHERE d.schedule_id=$1 AND d.org_id=$2 ORDER BY d.item_id`, [scheduleId, orgId]),
    query(`SELECT s.disposition, s.comments, s.user_id, s.created_at, u.name AS reviewer FROM submission_reviews s
      LEFT JOIN users u ON u.id = s.user_id WHERE s.schedule_id=$1 AND s.org_id=$2`, [scheduleId, orgId]),
  ])
  const ts = (v: unknown) => new Date(v as string).toISOString()
  const r = sub.rows[0]
  return {
    items: items.rows.map(x => ({ itemId: String(x.item_id), disposition: x.disposition, justification: x.justification ?? null, userId: x.user_id ?? null, reviewer: x.reviewer ?? null, createdAt: ts(x.created_at) })),
    submission: r ? { disposition: r.disposition, comments: r.comments ?? null, userId: r.user_id ?? null, reviewer: r.reviewer ?? null, createdAt: ts(r.created_at) } : null,
  }
}

export async function saveReviewDisposition(scheduleId: string, orgId: string, d: { itemId: string; disposition: FindingDisposition; justification: string | null; userId: string }): Promise<void> {
  await initSchema()
  await query(`INSERT INTO review_dispositions (schedule_id, org_id, item_id, disposition, justification, user_id) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (schedule_id, item_id) DO UPDATE SET disposition=EXCLUDED.disposition, justification=EXCLUDED.justification, user_id=EXCLUDED.user_id, created_at=NOW()`,
  [scheduleId, orgId, d.itemId, d.disposition, d.justification, d.userId])
}

export async function saveSubmissionReview(scheduleId: string, orgId: string, d: { disposition: SubmissionDisposition; comments: string | null; userId: string }): Promise<void> {
  await initSchema()
  await query(`INSERT INTO submission_reviews (schedule_id, org_id, disposition, comments, user_id) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (schedule_id) DO UPDATE SET disposition=EXCLUDED.disposition, comments=EXCLUDED.comments, user_id=EXCLUDED.user_id, created_at=NOW()`,
  [scheduleId, orgId, d.disposition, d.comments, d.userId])
}

/* ─── Privacy: export and deletion ──────────────────── */

export async function getChatMessagesForUser(userId: string): Promise<ChatMessage[]> {
  await initSchema()
  const res = await query('SELECT * FROM chat_messages WHERE user_id=$1 ORDER BY created_at', [userId])
  return res.rows.map(row => ({ id: row.id, scheduleId: row.schedule_id, userId: row.user_id, role: row.role, content: row.content, createdAt: row.created_at }))
}

/** The organization row for an export file, without the stored sign-in secret (even encrypted, it does not belong in a file). */
function exportableOrg<T>(org: T): T {
  const o = org as unknown as { sso?: Record<string, unknown> | null } | null | undefined
  if (!o?.sso || typeof o.sso !== 'object') return org
  const { clientSecretEnc: _omit, ...sso } = o.sso
  void _omit
  return { ...(o as object), sso } as unknown as T
}

/**
 * Everything the organization has stored in RunF9, as one JSON document (data portability). Left out on purpose: secrets
 * and their hashes, and the bytes of files (each is listed with its SHA-256 and downloaded from its own page).
 */
export async function exportOrganization(orgId: string) {
  await initSchema()
  const org = await getOrganization(orgId)
  const members = (await listMembers(orgId)).map(u => ({ id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.createdAt, disabledAt: u.disabledAt, twoStepVerification: !!u.mfaEnabledAt }))
  const plans = await listPlans(orgId)
  const schedules = await getSchedules(orgId)
  const scheduleData = []
  for (const s of schedules) {
    const [activities, relationships, wbsNodes, responses, chats, edits, riskInputs, review, originalFile] = await Promise.all([
      getActivities(s.id), getRelationships(s.id), getScheduleWbs(s.id, orgId), getDataQuestionResponses(s.id),
      query('SELECT * FROM chat_messages WHERE schedule_id=$1 ORDER BY created_at', [s.id]).then(r => r.rows.map(m => ({ id: m.id, userId: m.user_id, role: m.role, content: m.content, createdAt: m.created_at }))),
      getScheduleEdits(s.id, orgId), getScheduleRiskInputs(s.id, orgId), getReviewState(s.id, orgId),
      query('SELECT file_name, sha256, size_bytes, created_at FROM schedule_files WHERE schedule_id=$1 AND org_id=$2', [s.id, orgId]).then(r => r.rows[0] ?? null),
    ])
    const timeImpact = await import('./tia-db').then(m => m.exportTimeImpact(s.id, orgId))
    scheduleData.push({ ...s, activities, relationships, wbsNodes, originalFile, dataQuestionResponses: responses, askAiMessages: chats, editsInRunF9: edits, riskInputs, reviewDispositions: review.items, submissionReview: review.submission, timeImpact })
  }
  const audit = (await query('SELECT * FROM audit_events WHERE org_id=$1 ORDER BY seq', [orgId])).rows
  const standardsRuns = (await query('SELECT * FROM standards_runs WHERE org_id=$1 ORDER BY created_at', [orgId])).rows
  // Project documents (extracted text and passages; original files are never stored) and the retrieval log (ids and query hashes only).
  const { exportDocuments } = await import('@/lib/rag/store')
  const projectDocuments = await exportDocuments(orgId)
  const retrievalLog = (await query('SELECT id, user_id, schedule_id, purpose, backend, query_sha256, include_unreviewed, delivery, document_ids, chunk_ids, flagged_chunk_ids, invalid_citations, created_at FROM retrieval_log WHERE org_id=$1 ORDER BY created_at', [orgId])).rows
  // The project register (risks, issues, change items).
  const projectRegister = (await query('SELECT * FROM project_items WHERE org_id=$1 ORDER BY created_at', [orgId])).rows
  // Site captures: who, when, where, what was said and which activities; each photo and voice note is listed with its
  // size and SHA-256 (the files themselves are downloaded from the project's Site page, not put inside this JSON).
  const { exportCaptures } = await import('@/lib/server/site-captures')
  const siteCaptures = await exportCaptures(orgId)
  const { exportPlans } = await import('@/lib/server/site-plans')
  const sitePlans = await exportPlans(orgId)
  // Program master schedules: the programs, their projects (milestone mapping and owner forecasts) and what other parties owe.
  const { exportPrograms } = await import('@/lib/server/programs')
  const programs = await exportPrograms(orgId)
  // Feedback members sent to the RunF9 team.
  const { exportFeedback } = await import('@/lib/server/feedback')
  const feedback = await exportFeedback(orgId)
  // How the organization is set up: who may see what, chosen baselines, and what is connected (never a secret or its hash).
  const rows = async (sql: string) => (await query(sql, [orgId])).rows
  const setup = {
    workspaces: await rows('SELECT id, name, walled, created_by, created_at FROM workspaces WHERE org_id=$1 ORDER BY created_at'),
    workspaceMembers: await rows('SELECT workspace_id, user_id, added_by, added_at FROM workspace_members WHERE org_id=$1 ORDER BY added_at'),
    projectBaselines: await rows('SELECT project_key, baseline_schedule_id, comparison_schedule_id, updated_by, updated_at FROM project_schedule_roles WHERE org_id=$1 ORDER BY project_key'),
    briefSubscriptions: await rows('SELECT user_id, project_key, schedule_id, audience, created_at, last_sent_on FROM brief_subscriptions WHERE org_id=$1 ORDER BY created_at'),
    invitations: await rows('SELECT id, email, role, invited_by, created_at, expires_at, accepted_at, revoked_at FROM invitations WHERE org_id=$1 ORDER BY created_at'),
    apiKeys: await rows('SELECT id, name, prefix, role, created_by, created_at, expires_at, last_used_at, revoked_at FROM api_keys WHERE org_id=$1 ORDER BY created_at'),
    scimTokens: await rows('SELECT id, name, prefix, created_by, created_at, last_used_at, revoked_at FROM scim_tokens WHERE org_id=$1 ORDER BY created_at'),
    webhooks: await rows('SELECT id, url, events, created_by, created_at, disabled_at, last_delivery_at, last_status FROM webhooks WHERE org_id=$1 ORDER BY created_at'),
    projectInboxes: await rows('SELECT id, project_key, schedule_id, name, prefix, created_by, created_at, last_used_at, received_count, revoked_at FROM project_inboxes WHERE org_id=$1 ORDER BY created_at'),
    projectMailboxes: await rows('SELECT id, project_key, schedule_id, provider, address, folder_name, created_by, created_at, last_sync_at, last_status, received_count, revoked_at FROM project_mailboxes WHERE org_id=$1 ORDER BY created_at'),
    storageConnections: await rows('SELECT id, provider, name, config, can_read, can_write, created_by, created_at, deleted_at FROM storage_connections WHERE org_id=$1 ORDER BY created_at'),
  }
  return { format: 'runf9-org-export', formatVersion: 1, exportedAt: new Date().toISOString(), organization: exportableOrg(org), members, plans, schedules: scheduleData, standardsRuns, projectDocuments, projectRegister, siteCaptures, sitePlans, programs, feedback, retrievalLog, ...setup, auditEvents: audit }
}

/**
 * Deletes an organization and all of its data, including its audit log (the customer's data). A
 * tombstone with the purged chain's final hash is appended to the system audit chain as evidence.
 */
export async function deleteOrganization(orgId: string, actor: { id: string; email: string }): Promise<{ auditEventsPurged: number }> {
  await initSchema()
  const summary = await withTransaction(async q => {
    const counts = (await q(`SELECT (SELECT COUNT(*) FROM plans WHERE org_id=$1)::int AS plans, (SELECT COUNT(*) FROM schedules WHERE org_id=$1)::int AS schedules,
      (SELECT COUNT(*) FROM users WHERE org_id=$1)::int AS members, (SELECT COUNT(*) FROM audit_events WHERE org_id=$1)::int AS audit,
      (SELECT hash FROM audit_events WHERE org_id=$1 ORDER BY seq DESC LIMIT 1) AS last_hash`, [orgId])).rows[0]
    await q(`SELECT set_config('planora.audit_purge', 'on', true)`)
    await q('DELETE FROM audit_events WHERE org_id=$1', [orgId])
    // Project documents: passage vectors, passages, requirement reviews, documents (incl. tombstones) and the retrieval log.
    await q('DELETE FROM chunk_embeddings WHERE org_id=$1', [orgId])
    await q('DELETE FROM document_chunks WHERE org_id=$1', [orgId])
    await q('DELETE FROM document_requirement_reviews WHERE org_id=$1', [orgId])
    await q('DELETE FROM project_documents WHERE org_id=$1', [orgId])
    await q('DELETE FROM project_items WHERE org_id=$1', [orgId])
    // Site captures: the photos and voice notes first, then the captures (tombstones included).
    await q('DELETE FROM site_capture_media WHERE org_id=$1', [orgId])
    await q('DELETE FROM site_captures WHERE org_id=$1', [orgId])
    await q('DELETE FROM site_plans WHERE org_id=$1', [orgId])
    await q('DELETE FROM project_schedule_roles WHERE org_id=$1', [orgId])
    await q('DELETE FROM program_items WHERE org_id=$1', [orgId])
    await q('DELETE FROM program_projects WHERE org_id=$1', [orgId])
    await q('DELETE FROM programs WHERE org_id=$1', [orgId])
    await q('DELETE FROM brief_subscriptions WHERE org_id=$1', [orgId])
    await q('DELETE FROM feedback WHERE org_id=$1', [orgId])
    await q('DELETE FROM retrieval_log WHERE org_id=$1', [orgId])
    await q('DELETE FROM schedules WHERE org_id=$1', [orgId])
    await q('DELETE FROM plans WHERE org_id=$1', [orgId])
    await q('DELETE FROM invitations WHERE org_id=$1', [orgId])
    await q(`DELETE FROM rate_limits WHERE key LIKE $1`, [`%:org:${orgId}%`])
    await q('DELETE FROM users WHERE org_id=$1', [orgId])
    await q('DELETE FROM organizations WHERE id=$1', [orgId])
    return counts
  })
  const { audit, SYSTEM_ORG } = await import('@/lib/server/audit')
  await audit({ orgId: SYSTEM_ORG, action: 'privacy.organization_deleted', targetType: 'organization', targetId: orgId, actor,
    detail: { plans: summary.plans, schedules: summary.schedules, members: summary.members, auditEventsPurged: summary.audit, purgedChainLastHash: summary.last_hash } })
  return { auditEventsPurged: Number(summary.audit) }
}

/**
 * Erases one person's account. If they are the last member, the whole organization is deleted.
 * Otherwise their projects are reassigned to an owner (the firm keeps its work) and their
 * personal data (account, sessions, Ask AI history) is deleted.
 */
export async function deleteAccountData(userId: string, orgId: string): Promise<{ orgDeleted: boolean; reassignedTo?: string }> {
  await initSchema()
  const members = await listMembers(orgId)
  const me = members.find(m => m.id === userId)
  if (!me) throw new Error('Account not found')
  const others = members.filter(m => m.id !== userId && !m.disabledAt)
  if (!others.length) {
    await deleteOrganization(orgId, { id: userId, email: me.email })
    return { orgDeleted: true }
  }
  const owners = others.filter(m => m.role === 'owner')
  if (me.role === 'owner' && !owners.length) {
    const { ApiError } = await import('@/lib/server/api')
    throw new ApiError(400, 'You are the only owner. Transfer ownership to another member first (Organization → Members).')
  }
  const heir = (owners[0] || others.find(m => m.role === 'admin') || others[0]).id
  await withTransaction(async q => {
    await q('UPDATE plans SET user_id=$2 WHERE user_id=$1', [userId, heir])
    await q('UPDATE schedules SET user_id=$2 WHERE user_id=$1', [userId, heir])
    await q('UPDATE data_question_responses SET user_id=$2 WHERE user_id=$1', [userId, heir])
    await q("UPDATE schedule_edits SET user_id=$2, user_name='Former member' WHERE user_id=$1", [userId, heir])
    await q('UPDATE delay_events SET created_by=$2 WHERE created_by=$1', [userId, heir])
    await q('UPDATE delay_events SET updated_by=$2 WHERE updated_by=$1', [userId, heir])
    await q('UPDATE project_documents SET uploaded_by=$2 WHERE uploaded_by=$1 AND org_id=$3', [userId, heir, orgId])
    await q("UPDATE project_items SET created_by=$2, created_by_name='Former member' WHERE created_by=$1 AND org_id=$3", [userId, heir, orgId])
    await q("UPDATE site_captures SET created_by=$2, created_by_name='Former member' WHERE created_by=$1 AND org_id=$3", [userId, heir, orgId])
    await q("UPDATE site_plans SET created_by=$2, created_by_name='Former member' WHERE created_by=$1 AND org_id=$3", [userId, heir, orgId])
    await q("UPDATE programs SET created_by=$2, created_by_name='Former member' WHERE created_by=$1 AND org_id=$3", [userId, heir, orgId])
    await q("UPDATE program_items SET created_by=$2, created_by_name='Former member' WHERE created_by=$1 AND org_id=$3", [userId, heir, orgId])
    await q('DELETE FROM brief_subscriptions WHERE user_id=$1 AND org_id=$2', [userId, orgId])
    await q("UPDATE feedback SET user_id=NULL, user_name='Former member', user_email=NULL WHERE user_id=$1 AND org_id=$2", [userId, orgId])
    await q('UPDATE project_documents SET reviewed_by=$2 WHERE reviewed_by=$1 AND org_id=$3', [userId, heir, orgId])
    await q('UPDATE document_requirement_reviews SET user_id=$2 WHERE user_id=$1 AND org_id=$3', [userId, heir, orgId])
    await q('UPDATE retrieval_log SET user_id=NULL WHERE user_id=$1 AND org_id=$2', [userId, orgId])
    await q('DELETE FROM chat_messages WHERE user_id=$1', [userId])
    await q('DELETE FROM users WHERE id=$1', [userId])
  })
  return { orgDeleted: false, reassignedTo: heir }
}
