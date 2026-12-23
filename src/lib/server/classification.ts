// Which security classification the project data in a request carries, so the model provider can
// refuse to send CUI or classified content to a cloud model (see src/lib/llm/provider.ts and
// docs/security/CUI-HANDLING.md). The interview records it as answers['security.classification'].

import { query } from '@/lib/db'
import type { WorkspaceAccess } from './context'
import { canSeeWorkspace } from './workspace-scope'

export type DataClassification = 'unclassified' | 'cui' | 'classified'
/** How a marking is written in a sentence. */
export const MARK_NAME: Record<string, string> = { unclassified: 'unclassified', cui: 'CUI', classified: 'classified' }

/** Classification from a stored interview answer. A withheld answer is treated as classified (as the interview does). */
export function classificationFromAnswer(a: unknown): DataClassification | null {
  if (!a || typeof a !== 'object') return null
  const { status, value } = a as { status?: string; value?: unknown }
  if (status === 'withheld') return 'classified'
  if (status === 'known' && (value === 'cui' || value === 'classified' || value === 'unclassified')) return value
  return null
}

/** CUI and classified information must not leave an accredited (on-prem / air-gapped) environment. */
export const isRestrictedClassification = (c: string | null | undefined) => c === 'cui' || c === 'classified'

/** Returned with 409 when the commercial cloud service is asked to hold a classified schedule or plan. */
export const CLASSIFIED_CLOUD_REFUSAL = 'This is the commercial cloud service, which is not accredited for classified information, so it does not accept or process schedules or plans marked classified. Use the on-premises / air-gapped RunF9 package (container image and Docker Compose bundle; see docs/operations/ON-PREM-INSTALL.md) inside your accredited enclave. If this item was marked classified by mistake, mark it unclassified or CUI instead; if it is classified, delete it here and report it to your security officer.'
export const CLASSIFIED_CLOUD_CODE = 'classified_on_commercial_cloud'

/**
 * The refusal message when `classification` is 'classified' on the commercial cloud deployment, else
 * null. On-prem and air-gapped deployments accept classified data. Pure: the deployment is passed in.
 */
export function classifiedCloudRefusal(classification: string | null | undefined, deployment: 'commercial_cloud' | 'on_prem' | 'airgapped'): string | null {
  return classification === 'classified' && deployment === 'commercial_cloud' ? CLASSIFIED_CLOUD_REFUSAL : null
}

/** The interview answer that marks a plan classified (an explicit answer; a withheld one is not a marking). */
export const planMarkedClassified = (answers: Record<string, unknown> | null | undefined) => {
  const a = answers?.['security.classification'] as { status?: string; value?: unknown } | null | undefined
  return !!a && a.status === 'known' && a.value === 'classified'
}

/** A plan: its interview answer and the marking set on any schedule published from it (the same content). */
async function ofPlan(planId: string, orgId: string): Promise<DataClassification | null> {
  const res = await query(`SELECT DISTINCT s.classification AS own, p.answers->'security.classification' AS c FROM plans p
    LEFT JOIN schedules s ON s.plan_id = p.id AND s.org_id = p.org_id WHERE p.id=$1 AND p.org_id=$2`, [planId, orgId])
  return ofRows(res.rows)
}

const RANK: Record<DataClassification, number> = { unclassified: 0, cui: 1, classified: 2 }
const isClassification = (c: unknown): c is DataClassification => c === 'unclassified' || c === 'cui' || c === 'classified'

/** True when `next` is a lower marking than the stored one (CUI → unclassified, classified → CUI). Unmarked counts as the lowest. */
export const isLessRestrictive = (next: string | null | undefined, stored: string | null | undefined): boolean =>
  (isClassification(stored) ? RANK[stored] : 0) > (isClassification(next) ? RANK[next] : 0)

/**
 * Banner and portion markings that say a document is controlled or classified (as printed: upper case).
 * A hit means the text is handled as CUI at least, whatever the project's setting says.
 */
const MARKINGS = /\bCUI\b|CONTROLLED UNCLASSIFIED INFORMATION|\bFOUO\b|FOR OFFICIAL USE ONLY|\bNOFORN\b|\bTOP SECRET\b|\bSECRET\/\/|\bCONFIDENTIAL\/\/|\(U\/\/FOUO\)|\bITAR[- ]CONTROLLED\b|EXPORT CONTROLLED/
export const hasControlMarkings = (text: string): boolean => MARKINGS.test(text)

/** The most restrictive of several classifications (null when none is set). */
export function mostRestrictive(...cs: (string | null | undefined)[]): DataClassification | null {
  let out: DataClassification | null = null
  for (const c of cs) if (isClassification(c) && (out === null || RANK[c] > RANK[out])) out = c
  return out
}

interface MarkRow { own?: unknown; c?: unknown; workspace_id?: unknown }
/** The marking of rows that carry an upload's own setting (own) and a plan's stored answer (c). */
const ofRows = (rows: MarkRow[]) => mostRestrictive(...rows.flatMap(r => [r.own as string | null, classificationFromAnswer(r.c)]))
/** The marking of a group of projects, and of those among them the reader may see: only the second may be told. */
export interface GroupMarking { marking: DataClassification | null; visible: DataClassification | null }
const ofGroup = (rows: MarkRow[], access: WorkspaceAccess): GroupMarking =>
  ({ marking: ofRows(rows), visible: ofRows(rows.filter(r => canSeeWorkspace(access, r.workspace_id as string | null))) })

/**
 * One upload's own setting and, when built in RunF9, its plan's. Only for an export that holds nothing but this
 * upload's data; everything else follows the project (projectClassification).
 */
export async function scheduleClassification(scheduleId: string, orgId: string): Promise<DataClassification | null> {
  const res = await query(`SELECT s.classification AS own, p.answers->'security.classification' AS c FROM schedules s
    LEFT JOIN plans p ON p.id = s.plan_id AND p.org_id = s.org_id
    WHERE s.id=$1 AND s.org_id=$2`, [scheduleId, orgId])
  return ofRows(res.rows)
}

/**
 * The most restrictive marking among the projects of a master schedule (any upload of each), or of every master
 * schedule in the organization when none is named. Projects are filed under their register key (register.ts).
 */
export async function programClassification(programId: string | null, orgId: string, access: WorkspaceAccess): Promise<GroupMarking> {
  const res = await query(`SELECT DISTINCT s.classification AS own, p.answers->'security.classification' AS c, s.workspace_id FROM program_projects pp
    JOIN schedules s ON s.org_id = pp.org_id AND pp.project_key = CASE WHEN COALESCE(s.project_key, '') = '' THEN 'schedule:' || s.id
      WHEN s.workspace_id IS NULL THEN s.project_key ELSE 'ws:' || s.workspace_id || '|' || s.project_key END
    LEFT JOIN plans p ON p.id = s.plan_id AND p.org_id = s.org_id
    WHERE pp.org_id=$1 AND ($2::text IS NULL OR pp.program_id=$2)`, [orgId, programId])
  return ofGroup(res.rows, access)
}

/** The most restrictive marking among everything the organization has: every upload and every plan. */
export async function organizationClassification(orgId: string, access: WorkspaceAccess): Promise<GroupMarking> {
  const res = await query(`SELECT DISTINCT classification AS own, NULL::jsonb AS c, workspace_id FROM schedules WHERE org_id=$1
    UNION SELECT NULL, answers->'security.classification', workspace_id FROM plans WHERE org_id=$1`, [orgId])
  return ofGroup(res.rows, access)
}

/**
 * The most restrictive marking among every upload of the project a schedule belongs to (same project_key and
 * workspace, the rule programClassification uses) and their plans. A marking set on the baseline covers the updates
 * after it, which may be stored without one. A schedule filed under no project answers for itself; the versions
 * published from one plan answer together. Throws when the database cannot be asked.
 */
export async function lookupProjectClassification(scheduleId: string, orgId: string): Promise<DataClassification | null> {
  const res = await query(`SELECT DISTINCT u.classification AS own, p.answers->'security.classification' AS c FROM schedules s
    JOIN schedules u ON u.org_id = s.org_id AND (u.id = s.id OR u.plan_id = s.plan_id
      OR (COALESCE(s.project_key, '') <> '' AND u.project_key = s.project_key AND COALESCE(u.workspace_id, '') = COALESCE(s.workspace_id, '')))
    LEFT JOIN plans p ON p.id = u.plan_id AND p.org_id = u.org_id
    WHERE s.id=$1 AND s.org_id=$2`, [scheduleId, orgId])
  return ofRows(res.rows)
}
/**
 * The project's live marking, for everything that may leave RunF9 or draws on more than one upload: model calls,
 * emails, webhooks, reports, comparisons. A failed lookup counts as classified.
 */
export async function projectClassification(scheduleId: string, orgId: string): Promise<DataClassification | null> {
  try { return await lookupProjectClassification(scheduleId, orgId) } catch { return 'classified' }
}

export const planClassification = ofPlan

/**
 * What a schedule published from the plan is stored with: the answer given and the marking of the versions published
 * before it. A withheld answer is no marking: it is read from the plan while the plan is there (marking-carry.ts after).
 */
export async function publishedMarking(planId: string, orgId: string, answer: unknown): Promise<DataClassification | null> {
  const own = (await query('SELECT DISTINCT classification AS own FROM schedules WHERE plan_id=$1 AND org_id=$2', [planId, orgId])).rows.map(r => r.own as string | null)
  const m = mostRestrictive(...own, (answer as { status?: string } | undefined)?.status === 'withheld' ? null : classificationFromAnswer(answer))
  return isRestrictedClassification(m) ? m : null
}

/** Routes whose JSON body names the schedule the model will be asked about. */
const BODY_SCHEDULE_ROUTES = new Set(['/api/ask', '/api/reports'])

/**
 * Builds the (lazy, memoized) classification lookup for a request. Only project-scoped routes get
 * one; the lookup runs only if the request actually tries to call a model. A failed lookup is
 * treated as classified, so an error never lets restricted content through.
 */
export function classificationResolver(req: Request, rawPath: string, orgId: string): (() => Promise<string | null>) | undefined {
  // The router decodes the path before matching (/api/%61sk is /api/ask); so does the guard. A path that
  // cannot be decoded is treated as classified (fail closed).
  let path: string
  try { path = decodeURIComponent(rawPath) } catch { return async () => 'classified' }
  const plan = /^\/api\/plans\/([^/]+)/.exec(path)?.[1]
  const schedule = /^\/api\/schedules\/([^/]+)/.exec(path)?.[1]
  // Clone before the handler consumes the body.
  const bodyCopy = !plan && !schedule && req.method === 'POST' && BODY_SCHEDULE_ROUTES.has(path) ? req.clone() : null
  if (!plan && !schedule && !bodyCopy) return undefined
  let memo: Promise<string | null> | null = null
  const resolve = async (): Promise<string | null> => {
    try {
      if (plan) return await ofPlan(decodeURIComponent(plan), orgId)
      if (schedule) return await lookupProjectClassification(decodeURIComponent(schedule), orgId)
      const b = await bodyCopy!.json().catch(() => ({})) as { scheduleId?: unknown }
      return typeof b.scheduleId === 'string' ? await lookupProjectClassification(b.scheduleId, orgId) : null
    } catch {
      return 'classified'
    }
  }
  return () => (memo ??= resolve())
}
