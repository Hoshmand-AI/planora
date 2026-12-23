// "Help and feedback": what members tell the RunF9 team. Stored with the member's organization (org-scoped,
// exported and deleted with it) and read by platform operators on the Beta access page. It is emailed to the
// support address only where that is allowed (feedbackDelivery): never from an air-gapped install, from a
// self-hosted one only when its operator set RUNF9_SUPPORT_EMAIL, and for a project marked CUI or classified
// the email says only that there is something to read. The audit log records that feedback was sent, not its text.
//
// listFeedback and setFeedbackStatus span organizations on purpose: they are the operators' view, reachable
// only through /api/platform/feedback, which returns 404 to everyone else.

import { randomUUID } from 'crypto'
import { getPlan, getScheduleById, initSchema, query } from '@/lib/db'
import { deploymentKind } from '@/lib/llm/provider'
import type { AuthContext } from '@/lib/auth'
import { ApiError } from './api'
import { isProjectPath } from '@/lib/help-state'
import { hasControlMarkings, isRestrictedClassification, lookupProjectClassification, organizationClassification, planClassification, programClassification, type GroupMarking } from './classification'
import { currentWorkspaceAccess } from './workspace-scope'
import { emailConfigured, sendEmail, supportAddress } from './email'
import { feedbackEmail } from './emails'

export const FEEDBACK_KINDS = ['problem', 'idea', 'question'] as const
export type FeedbackKind = typeof FEEDBACK_KINDS[number]
export const FEEDBACK_LABEL: Record<FeedbackKind, string> = { problem: 'Problem', idea: 'Idea', question: 'Question' }
export const FEEDBACK_MAX = 4000

export interface Feedback {
  id: string; orgId: string; orgName?: string; userName: string | null; userEmail: string | null
  kind: FeedbackKind; message: string; page: string | null; scheduleId: string | null; scheduleName: string | null
  restricted: boolean; emailed: boolean; status: 'open' | 'closed'; createdAt: string; closedAt: string | null
}

type Env = Record<string, string | undefined>

/** Whether this installation may email feedback at all. */
export function feedbackEmailAllowed(env: Env = process.env): boolean {
  const kind = deploymentKind(env)
  return kind === 'commercial_cloud' || (kind === 'on_prem' && !!env.RUNF9_SUPPORT_EMAIL?.trim())
}
/** What may leave by email: everything the member wrote, a notice without any of it, or nothing. */
export function feedbackDelivery(restricted: boolean, env: Env = process.env): 'full' | 'notice' | 'none' {
  if (!feedbackEmailAllowed(env)) return 'none'
  return restricted ? 'notice' : 'full'
}

/** Where a message is written, as far as its security marking goes. */
export interface FeedbackPlace {
  /** The RunF9 page, path only */
  page: string | null
  /** The master schedule named in the page's address */
  programId: string | null
  /** The plan or master schedule opened before this page, when this page is about no project (the guide, Account…) */
  from: { page: string | null; programId: string | null } | null
  /** The open schedule, or the last one opened. Named and kept only when the page is one of its own. */
  scheduleId: string | null
}
export interface FeedbackInput extends FeedbackPlace { kind: FeedbackKind; message: string; include: boolean }

// Control characters other than tab and newline: text copied from a PDF or a log can hold them, and Postgres refuses NUL.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/g
const idOf = (v: unknown) => (typeof v === 'string' ? v.replace(CONTROL, '').trim().slice(0, 100) || null : null)
const pageOf = (v: unknown): { page: string | null; programId: string | null } => {
  const [path, search = ''] = typeof v === 'string' ? v.split('#')[0].split('?') : ['']
  const page = path.length <= 200 && /^\/dashboard(\/[\w./-]*)?$/.test(path) ? path : null
  return { page, programId: page?.startsWith('/dashboard/programs') ? idOf(new URLSearchParams(search).get('program')) : null }
}
export function parsePlace(b: Record<string, unknown>): FeedbackPlace {
  const from = pageOf(b.from)
  return { ...pageOf(b.page), from: from.page ? from : null, scheduleId: idOf(b.scheduleId) }
}

/** Checks a request body. The page keeps its path only: an address's query can carry names and searches. */
export function parseFeedback(b: Record<string, unknown>): FeedbackInput {
  if (!(FEEDBACK_KINDS as readonly unknown[]).includes(b.kind)) throw new ApiError(400, 'Choose Problem, Idea or Question.', 'invalid_kind')
  const message = typeof b.message === 'string' ? b.message.replace(/\r\n?/g, '\n').replace(CONTROL, '').trim() : ''
  if (!message) throw new ApiError(400, 'Write a few words first.', 'empty_message')
  if (message.length > FEEDBACK_MAX) throw new ApiError(400, `Keep it under ${FEEDBACK_MAX.toLocaleString('en-US')} characters.`, 'message_too_long')
  return { kind: b.kind as FeedbackKind, message, include: b.include === true, ...parsePlace(b) }
}

const NAME: Record<string, string> = { cui: 'CUI', classified: 'classified' }
/** Pages that list or add up many projects: people write about any of them there, whichever was opened last. */
const MANY = /^\/dashboard(\/(plan|portfolio|today|history))?\/?$/
/**
 * Whether the place a message is written from is marked CUI or classified, and why, in words for the dialog.
 * A plan answers for itself and a project page for its project: a marking on any upload covers them all. Every other
 * page (the guide, Account, Firm insights, a master schedule) also counts what was open before it, because that is what
 * people write about; a page about many projects, or with nothing opened before it, counts all the organization has.
 * What cannot be looked up counts as marked: a failed lookup, and a project, plan or master schedule that was deleted.
 * The reason names only what this member can see. One behind a wall reads the same as one that was deleted.
 */
export async function placeMarking(i: FeedbackPlace, orgId: string): Promise<{ restricted: boolean; because: string | null }> {
  /** null: not marked. Otherwise why it counts as marked. */
  type Why = string | null
  const unknown = (what: string) => `RunF9 cannot check the marking of ${what}, so it counts as controlled.`
  const group = (m: GroupMarking, say: (marking: string) => string): Why =>
    isRestrictedClassification(m.visible) ? say(NAME[m.visible!]) : isRestrictedClassification(m.marking) ? 'This page may cover controlled projects.' : null
  try {
    await initSchema()
    const access = await currentWorkspaceAccess()
    /** The plan or master schedule a page is about; undefined when it is about neither. */
    const at = async (p: { page: string | null; programId: string | null } | null, last: boolean): Promise<Why | undefined> => {
      const plan = /^\/dashboard\/plan\/([^/]+)/.exec(p?.page ?? '')?.[1]
      if (plan) {
        if (!await getPlan(plan, orgId)) return unknown(last ? 'the plan you last opened' : 'this plan')
        const c = await planClassification(plan, orgId)
        return isRestrictedClassification(c) ? `${last ? 'The plan you last opened' : 'This plan'} is marked ${NAME[c!]}.` : null
      }
      if (!p?.page?.startsWith('/dashboard/programs')) return undefined
      const id = p.programId
      if (id && !(await query('SELECT 1 FROM programs WHERE id=$1 AND org_id=$2', [id, orgId])).rows.length) return unknown(last ? 'the master schedule you last opened' : 'this master schedule')
      return group(await programClassification(id, orgId, access), m => (id ? `${last ? 'The master schedule you last opened' : 'This master schedule'} holds a project marked ${m}.` : `A master schedule here holds a project marked ${m}.`))
    }
    const own = isProjectPath(i.page), aPlan = /^\/dashboard\/plan\/./.test(i.page ?? '')
    const found: (Why | undefined)[] = [await at(i, false)]
    if (!found[0] && !aPlan && i.scheduleId) {
      if (!await getScheduleById(i.scheduleId, orgId)) found.push(unknown(own ? 'this project' : 'the project you last opened'))
      else {
        const c = await lookupProjectClassification(i.scheduleId, orgId)
        found.push(isRestrictedClassification(c) ? `${own ? 'This project' : 'The project you last opened'} is marked ${NAME[c!]}.` : null)
      }
    }
    if (!found.some(Boolean) && !aPlan && !own) found.push(await at(i.from, true))
    if (!found.some(Boolean) && (MANY.test(i.page ?? '') || found.every(w => w === undefined))) {
      found.push(group(await organizationClassification(orgId, access), m => `Your organization has a project marked ${m}.`))
    }
    const because = found.find(Boolean) ?? null
    return { restricted: !!because, because }
  } catch { return { restricted: true, because: 'RunF9 could not check whether this project is marked CUI or classified.' } }
}

export async function sendFeedback(auth: Pick<AuthContext, 'orgId' | 'orgName' | 'userId' | 'name' | 'email'>, i: FeedbackInput, origin: string): Promise<{ id: string; emailed: boolean; restricted: boolean }> {
  await initSchema()
  const restricted = hasControlMarkings(i.message) || (await placeMarking(i, auth.orgId)).restricted
  // Only a schedule this member can see is named, only from one of its own pages, and never a controlled one.
  const schedule = i.include && i.scheduleId && isProjectPath(i.page) ? await getScheduleById(i.scheduleId, auth.orgId) : undefined
  const scheduleName = schedule && !restricted ? `${schedule.name} (${schedule.version})` : null
  const page = i.include ? i.page : null
  const id = randomUUID()
  await query(`INSERT INTO feedback (id, org_id, user_id, user_name, user_email, kind, message, page, schedule_id, schedule_name, restricted)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
  [id, auth.orgId, auth.userId, auth.name, auth.email, i.kind, i.message, page, schedule?.id ?? null, scheduleName, restricted])
  const delivery = feedbackDelivery(restricted)
  let emailed = false
  if (delivery !== 'none' && emailConfigured()) {
    const details = delivery === 'full' ? { message: i.message, from: `${auth.name} (${auth.email})`, org: auth.orgName, page, schedule: scheduleName } : null
    const sent = (await sendEmail({ to: supportAddress(), ...(details ? { replyTo: auth.email } : {}), ...feedbackEmail({ kind: FEEDBACK_LABEL[i.kind], details }, origin) })).sent
    // "Emailed" is about the message itself: a notice without its text does not count.
    emailed = sent && delivery === 'full'
    if (emailed) await query('UPDATE feedback SET emailed=TRUE WHERE id=$1 AND org_id=$2', [id, auth.orgId])
  }
  return { id, emailed, restricted }
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
const row = (r: Record<string, unknown>): Feedback => ({
  id: String(r.id), orgId: String(r.org_id), ...(r.org_name !== undefined ? { orgName: String(r.org_name) } : {}),
  userName: (r.user_name as string) ?? null, userEmail: (r.user_email as string) ?? null, kind: r.kind as FeedbackKind, message: String(r.message),
  page: (r.page as string) ?? null, scheduleId: (r.schedule_id as string) ?? null, scheduleName: (r.schedule_name as string) ?? null,
  restricted: r.restricted === true, emailed: r.emailed === true, status: r.status === 'closed' ? 'closed' : 'open', createdAt: iso(r.created_at)!, closedAt: iso(r.closed_at),
})

export async function exportFeedback(orgId: string): Promise<Feedback[]> {
  await initSchema()
  return (await query('SELECT * FROM feedback WHERE org_id=$1 ORDER BY created_at', [orgId])).rows.map(row)
}
/** One member's own messages (their personal data export). */
export async function feedbackOf(orgId: string, userId: string): Promise<Feedback[]> {
  await initSchema()
  return (await query('SELECT * FROM feedback WHERE org_id=$1 AND user_id=$2 ORDER BY created_at', [orgId, userId])).rows.map(row)
}
export async function hasSentFeedback(orgId: string, userId: string): Promise<boolean> {
  await initSchema()
  return ((await query('SELECT 1 FROM feedback WHERE org_id=$1 AND user_id=$2 LIMIT 1', [orgId, userId])).rowCount ?? 0) > 0
}

/** Platform operators only: every organization's feedback, open first, newest first. */
export async function listFeedback(limit = 300): Promise<Feedback[]> {
  await initSchema()
  const res = await query(`SELECT f.*, o.name AS org_name FROM feedback f JOIN organizations o ON o.id = f.org_id
    ORDER BY (f.status = 'open') DESC, f.created_at DESC LIMIT $1`, [limit])
  return res.rows.map(row)
}
/** Platform operators only. Returns the organization it belongs to, or null when there is no such message. */
export async function setFeedbackStatus(id: string, status: 'open' | 'closed', by: string): Promise<{ orgId: string } | null> {
  await initSchema()
  const res = await query(`UPDATE feedback SET status=$2, closed_by=CASE WHEN $2='closed' THEN $3 END, closed_at=CASE WHEN $2='closed' THEN NOW() END WHERE id=$1 RETURNING org_id`, [id, status, by])
  return res.rows[0] ? { orgId: String(res.rows[0].org_id) } : null
}
