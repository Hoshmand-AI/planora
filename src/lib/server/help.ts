// The signed-in person's help state (users.help_state) and the first-steps card on their first real project.

import { getActivities, getDataQuestionResponses, getRelationships, getScheduleById, getScheduleSeries, initSchema, query } from '@/lib/db'
import type { AuthContext } from '@/lib/auth'
import { checkInputs } from '@/lib/analysis/input-checks'
import { analyzableFromDb } from '@/lib/planning/service'
import { DC_SAMPLE_KEY, isSampleKey } from '@/lib/planning/sample-key'
import { exportStep, firstSteps, type HelpState, type Step } from '@/lib/help-state'
import { hasSentFeedback } from './feedback'

export async function loadHelpState(userId: string): Promise<{ state: HelpState; joinedAt: string | null }> {
  await initSchema()
  const r = (await query('SELECT help_state, created_at FROM users WHERE id=$1', [userId])).rows[0]
  return { state: (r?.help_state as HelpState) ?? {}, joinedAt: r?.created_at ? new Date(r.created_at as string).toISOString() : null }
}

export async function saveHelpState(userId: string, patch: HelpState): Promise<void> {
  await initSchema()
  await query('UPDATE users SET help_state = help_state || $2::jsonb WHERE id=$1', [userId, JSON.stringify(patch)])
}

/**
 * The five first steps for this schedule, each ticked from what RunF9 already holds; null when the card does not
 * belong here: the member put it away, everything is done, it is a sample or a plan built in RunF9, or it is not
 * the first project this member uploaded.
 */
export async function loadFirstSteps(auth: Pick<AuthContext, 'orgId' | 'userId'>, scheduleId: string): Promise<Step[] | null> {
  const { state } = await loadHelpState(auth.userId)
  if (state.stepsDismissed) return null
  const s = await getScheduleById(scheduleId, auth.orgId)
  if (!s || s.sourceType === 'generated' || isSampleKey(s.projectKey)) return null
  const first = (await query(`SELECT id, project_key, workspace_id FROM schedules WHERE org_id=$1 AND user_id=$2 AND source_type <> 'generated' AND project_key IS DISTINCT FROM $3
    ORDER BY uploaded_at, id LIMIT 1`, [auth.orgId, auth.userId, DC_SAMPLE_KEY])).rows[0]
  if (!first || (first.id !== s.id && !(s.projectKey && first.project_key === s.projectKey && (first.workspace_id ?? null) === (s.workspaceId ?? null)))) return null

  const series = s.projectKey ? await getScheduleSeries(auth.orgId, s.projectKey, s.workspaceId ?? null) : [s]
  const back = exportStep(s.sourceType)
  const [activities, links, answers, exported, feedback] = await Promise.all([
    getActivities(s.id), getRelationships(s.id), getDataQuestionResponses(s.id),
    query(`SELECT 1 FROM audit_events WHERE org_id=$1 AND actor_id=$2 AND action='schedule.export' AND target_id = ANY($3::text[]) AND ($4::text[] IS NULL OR detail->>'format' = ANY($4::text[])) LIMIT 1`, [auth.orgId, auth.userId, series.map(x => x.id), back.formats]),
    hasSentFeedback(auth.orgId, auth.userId),
  ])
  const answered = new Set(answers.map(a => a.questionId))
  const steps = firstSteps({
    exportTo: back.to,
    questionsLeft: checkInputs(analyzableFromDb(s, activities, links)).filter(q => !answered.has(q.id)).length,
    checksSeen: !!state.checksSeen || answers.some(a => a.questionId.startsWith('dcma:')),
    uploads: series.length, compared: !!state.compareSeen, exported: (exported.rowCount ?? 0) > 0, feedback,
  })
  return steps.every(x => x.done) ? null : steps
}
