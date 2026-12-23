import type { AuthContext } from '@/lib/auth'
import { ApiError, ConflictError } from '@/lib/server/api'
import { getOrganization, getPlan, getScheduleById, type Plan } from '@/lib/db'
import { normalizeSettings } from '@/lib/server/settings'
import { elicit, questionBank, HISTORY_USE_QUESTION, type ElicitationContext } from '@/lib/planning/elicitation'
import { evaluatePlan } from '@/lib/planning/evaluation'
import { recoveryPlan } from '@/lib/planning/recovery'
import { adaptiveInterview } from '@/lib/planning/adaptive'
import { guidanceFor } from '@/lib/analysis/dcma-guidance'
import { loadFirmHistory } from '@/lib/planning/service'
import { planFinish } from '@/lib/planning/published'
import { historyForPlan } from '@/lib/planning/history'
import { deploymentKind, llmStatus } from '@/lib/llm/provider'
import { classifiedCloudRefusal, CLASSIFIED_CLOUD_CODE, planMarkedClassified } from '@/lib/server/classification'
import type { ProjectType } from '@/lib/planning/types'
import { fmtAmount } from '@/lib/format'

/**
 * Loads a plan in the caller's organization. Another firm's plan id returns 404, not 403, so ids
 * don't leak. Writes may send the version they were based on (x-plan-version); a stale write is
 * rejected with 409 instead of silently overwriting someone else's change.
 */
export async function loadPlanContext(req: Request, id: string, ctx: AuthContext): Promise<{ ctx: AuthContext; plan: Plan }> {
  const plan = await getPlan(id, ctx.orgId)
  if (!plan) throw new ApiError(404, 'Plan not found')
  const expected = req.headers.get('x-plan-version')
  if (req.method !== 'GET' && expected && Number(expected) !== plan.version) throw new ConflictError()
  // The commercial cloud does not process a plan marked classified (it can still be deleted).
  if (req.method !== 'DELETE' && planMarkedClassified(plan.answers)) {
    const refusal = classifiedCloudRefusal('classified', deploymentKind())
    if (refusal) throw new ApiError(409, refusal, CLASSIFIED_CLOUD_CODE)
  }
  return { ctx, plan }
}

/** Everything the interview needs to decide which questions exist for this plan. */
export async function elicitationContext(plan: Plan, orgId: string) {
  const projectType = plan.answers['project.type']?.value as ProjectType | undefined
  const history = await loadFirmHistory(orgId, projectType)
  const llm = llmStatus()
  const ectx: ElicitationContext = {
    history: history ? { projectCount: history.projectCount, similarCount: history.similarCount } : undefined,
    aiMode: llm.mode,
    extraQuestions: plan.extraQuestions,
  }
  return { history, llm, ectx }
}

export async function planView(plan: Plan, orgId: string) {
  const { history, llm, ectx } = await elicitationContext(plan, orgId)
  const elicitation = elicit({ answers: plan.answers }, ectx)
  // The interview probes every answer, including history.use itself, so it gets the firm history;
  // the generator ignores it whenever history.use is No.
  const adaptive = adaptiveInterview(plan.answers, elicitation, { history })
  // One finish date everywhere: once a schedule exists, the brief shows its current CPM finish
  // (including scheduler edits), the same date as the plan header.
  if (plan.generated?.cpm?.projectFinish) adaptive.baselineFinish = plan.generated.cpm.projectFinish
  // The milestone, required date and days late, as the Overview of the published schedule gives them.
  const finish = planFinish(plan.generated, plan.generated && plan.scheduleId ? await getScheduleById(plan.scheduleId, orgId) : null)
  // Firm history only shapes forecasts and recovery when the team didn't opt out (history.use).
  const planHistory = historyForPlan(history, plan.answers)
  const bank = new Map(questionBank({ answers: plan.answers }, ectx).all.map(q => [q.id, q]))
  const answered = Object.entries(plan.answers).map(([id, a]) => {
    const q = bank.get(id) ?? (id === 'history.use' ? HISTORY_USE_QUESTION : undefined)
    const label = a.status !== 'known' ? (a.status === 'withheld' ? 'Withheld' : "Don't know")
      : q?.options?.find(o => o.value === a.value)?.label ?? (typeof a.value === 'boolean' ? (a.value ? 'Yes' : 'No')
        : typeof a.value === 'number' || q?.kind === 'number' ? fmtAmount(a.value, q?.unit) : `${a.value}${q?.unit ? ' ' + q.unit : ''}`)
    return { id, prompt: q?.prompt ?? id, section: q?.section ?? 'project', label, status: a.status, value: a.value ?? null, note: a.note ?? null, custom: !!a.custom }
  })
  const rules = normalizeSettings((await getOrganization(orgId))?.settings).quality
  const evaluation = plan.generated ? evaluatePlan(plan.generated, plan.answers, planHistory, plan.reviews, rules) : null
  const recovery = plan.generated ? recoveryPlan(plan.generated, plan.answers, planHistory) : null
  const offCal = new Set((plan.generated?.activities || []).filter(a => a.calendarId === 'cal-7d' || a.phase === 'design').map(a => a.code))
  const guidance = evaluation ? evaluation.dcma.checks.filter(c => c.result === 'fail' || c.result === 'warn').map(c => ({
    ...guidanceFor(c, {
      generated: true, hasRecovery: !!recovery, hasOpenQuestions: elicitation.questions.length > 0, hasTargets: !!plan.generated?.milestoneTargets?.length,
      offCalendarShare: c.offenders.length ? c.offenders.filter(o => offCal.has(o)).length / c.offenders.length : 0,
    }),
    decision: plan.decisions?.[`dcma:${c.id}`] ?? null,
  })) : []
  // The undo snapshot stays on the server; the page only needs what the undo would revert.
  const undo = plan.generated?.undo ? { at: plan.generated.undo.at, by: plan.generated.undo.by, summary: plan.generated.undo.summary } : null
  const shown = plan.generated?.undo ? { ...plan, generated: { ...plan.generated, undo: undefined } } : plan
  return {
    plan: shown,
    finish,
    undo,
    elicitation,
    adaptive,
    evaluation,
    recovery,
    guidance,
    answered,
    llm,
    history: history ? { projectCount: history.projectCount, similarCount: history.similarCount, categories: Object.keys(history.byCategory).length } : null,
  }
}
