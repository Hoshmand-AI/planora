// Retention and housekeeping. Runs at most once an hour across all instances (claimed through
// maintenance_runs), triggered opportunistically by normal traffic so it needs no scheduler or
// extra secret. Each organization's retention settings decide what is deleted; deletions are
// recorded in that organization's audit log.

import { initSchema, purgeOrphanSiteData, query, withTransaction } from '@/lib/db'
import { deploymentKind } from '@/lib/llm/provider'
import { keepMarking, type CarriedMarking } from './marking-carry'
import { normalizeSettings } from './settings'
import { log, errorFields } from './log'
import { runWithRequest } from './context'
import { randomUUID } from 'crypto'

let lastLocalRun = 0

export interface PurgeSummary { orgId: string; chatMessages: number; plans: number; schedules: number; siteCaptures: number; sitePlans: number; /** Uploads and plans that took over the marking of something deleted */ markingsKept: number }

export async function runRetention(): Promise<{ housekeeping: Record<string, number>; orgs: PurgeSummary[] }> {
  await initSchema()
  const housekeeping: Record<string, number> = {}
  housekeeping.rateLimits = (await query(`DELETE FROM rate_limits WHERE window_start < NOW() - INTERVAL '2 days'`)).rowCount ?? 0
  housekeeping.sessions = (await query(`DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '30 days') OR expires_at < NOW() - INTERVAL '30 days'`)).rowCount ?? 0
  // Retrieval log (ids and query hashes only): kept 400 days for investigations, then purged.
  housekeeping.retrievalLog = (await query(`DELETE FROM retrieval_log WHERE created_at < NOW() - INTERVAL '400 days'`)).rowCount ?? 0
  housekeeping.invitations = (await query(`DELETE FROM invitations WHERE (accepted_at IS NULL) AND (expires_at < NOW() - INTERVAL '30 days' OR revoked_at < NOW() - INTERVAL '30 days')`)).rowCount ?? 0

  const orgs: PurgeSummary[] = []
  const { audit } = await import('./audit')
  const rows = (await query('SELECT id, settings FROM organizations')).rows
  for (const o of rows) {
    const s = normalizeSettings(o.settings)
    const sum: PurgeSummary = { orgId: o.id, chatMessages: 0, plans: 0, schedules: 0, siteCaptures: 0, sitePlans: 0, markingsKept: 0 }
    if (s.chatRetentionDays > 0) {
      sum.chatMessages = (await query(`DELETE FROM chat_messages c USING schedules s WHERE c.schedule_id=s.id AND s.org_id=$1 AND c.created_at < NOW() - make_interval(days => $2)`, [o.id, s.chatRetentionDays])).rowCount ?? 0
    }
    if (s.projectRetentionDays > 0) {
      // What stays of a project keeps the marking of what goes (marking-carry.ts), so an old baseline marked CUI does not
      // unmark the updates after it.
      const kept: CarriedMarking[] = []
      const purge = (table: 'plans' | 'schedules', due: string) => withTransaction(async q => {
        const ids = (await q(`SELECT id FROM ${table} WHERE org_id=$1 AND ${due}`, [o.id, s.projectRetentionDays])).rows.map(r => r.id as string)
        if (!ids.length) return 0
        kept.push(await keepMarking(q, o.id, { [table]: ids }, deploymentKind() === 'commercial_cloud'))
        // Asked again: someone may have worked on it in between.
        return (await q(`DELETE FROM ${table} WHERE org_id=$1 AND ${due} AND id = ANY($3::text[])`, [o.id, s.projectRetentionDays, ids])).rowCount ?? 0
      })
      sum.plans = await purge('plans', 'updated_at < NOW() - make_interval(days => $2)')
      sum.schedules = await purge('schedules', 'uploaded_at < NOW() - make_interval(days => $2) AND (plan_id IS NULL OR plan_id NOT IN (SELECT id FROM plans WHERE org_id=$1))')
      sum.markingsKept = kept.reduce((n, k) => n + k.schedules.length + k.plans.length, 0)
    }
    if (s.projectRetentionDays > 0) {
      // Site captures are filed under the project, not under one upload: they follow the same project retention
      // by the day RunF9 received them (never the phone's own clock), and go when their project's last upload has
      // gone. Their photos and voice notes go with them.
      sum.siteCaptures = (await query(`DELETE FROM site_captures WHERE org_id=$1 AND created_at < NOW() - make_interval(days => $2)`, [o.id, s.projectRetentionDays])).rowCount ?? 0
      sum.siteCaptures += await purgeOrphanSiteData(o.id)
      // A level's drawing goes when it has not been touched for that long and the project has no capture left.
      sum.sitePlans = (await query(`DELETE FROM site_plans p WHERE p.org_id=$1 AND p.updated_at < NOW() - make_interval(days => $2)
        AND NOT EXISTS (SELECT 1 FROM site_captures c WHERE c.org_id=$1 AND c.project_key=p.project_key AND c.deleted_at IS NULL)`, [o.id, s.projectRetentionDays])).rowCount ?? 0
    }
    if (sum.chatMessages || sum.plans || sum.schedules || sum.siteCaptures || sum.sitePlans) {
      orgs.push(sum)
      await audit({ orgId: o.id, action: 'retention.purge', actor: { id: null, email: 'system' }, detail: { ...sum, chatRetentionDays: s.chatRetentionDays, projectRetentionDays: s.projectRetentionDays } })
    }
  }
  return { housekeeping, orgs }
}

/** Claims the hourly slot and runs retention. Never throws. */
export async function maybeRunMaintenance(): Promise<void> {
  if (Date.now() - lastLocalRun < 10 * 60_000) return
  lastLocalRun = Date.now()
  try {
    await initSchema()
    const claim = await query(`INSERT INTO maintenance_runs (name, last_run_at) VALUES ('retention', NOW())
      ON CONFLICT (name) DO UPDATE SET last_run_at = NOW() WHERE maintenance_runs.last_run_at < NOW() - INTERVAL '1 hour'
      RETURNING last_run_at`)
    if (!claim.rowCount) return
    // The work runs as the system, after the response: the member whose request claimed the slot does not
    // wait for it (up to a few hundred emails), and its audit events do not carry their IP or request id.
    const work = () => runWithRequest({ requestId: randomUUID(), method: 'JOB', path: '/jobs/maintenance', ip: null, userAgent: null }, async () => {
      try {
        const result = await runRetention()
        // The day's Daily Brief emails, for installs without a scheduler (each subscription is sent once a day).
        await (await import('./brief-digest')).sendDueBriefs()
        log('info', 'retention run', result as unknown as Record<string, unknown>)
      } catch (err) {
        log('error', 'retention run failed', errorFields(err))
      }
    })
    let deferred = false
    try { (await import('next/server')).after(work); deferred = true } catch { /* not inside a request (a job, a test): run now */ }
    if (!deferred) await work()
  } catch (err) {
    log('error', 'retention run failed', errorFields(err))
  }
}
