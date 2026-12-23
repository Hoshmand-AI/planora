// A security marking may sit on one upload, or on the plan a schedule was published from, and count for the whole
// project (classification.ts). Deleting that row must not unmark what stays, so the marking is written to it first.

import type { Exec } from '@/lib/db'
import { classificationFromAnswer, isLessRestrictive, isRestrictedClassification, MARK_NAME, mostRestrictive, type DataClassification } from './classification'

interface Row { id: string; plan_id: string | null; project_key: string | null; workspace_id: string | null; own: string | null }
export interface CarriedMarking { marking: DataClassification | null; schedules: string[]; plans: string[] }

/** Every part of a project the deleted rows belong to goes by the same rule as lookupProjectClassification. */
const sameProject = (a: Row, b: Row) => a.id === b.id || (!!a.plan_id && a.plan_id === b.plan_id)
  || (!!a.project_key && a.project_key === b.project_key && (a.workspace_id ?? '') === (b.workspace_id ?? ''))

/**
 * Before the named plans and schedules are deleted, in the same transaction: where their project would be left with a
 * lower marking, its present one is written to every upload that stays below it (to the plan when no published version
 * stays). Returns what was marked. A withheld answer keeps counting as classified; `cloud` stores it as CUI, because
 * the commercial cloud opens nothing marked classified and a withheld answer never closed a schedule there.
 */
export async function keepMarking(q: Exec, orgId: string, gone: { plans?: string[]; schedules?: string[] }, cloud: boolean): Promise<CarriedMarking> {
  const gonePlans = new Set(gone.plans ?? []), goneSchedules = new Set(gone.schedules ?? [])
  const out: CarriedMarking = { marking: null, schedules: [], plans: [] }
  // Locked, so a marking set at this moment is either seen here or lands on a row that stays.
  const answers = new Map((await q(`SELECT id, answers->'security.classification' AS c FROM plans WHERE org_id=$1
    AND (id = ANY($2::text[]) OR id IN (SELECT plan_id FROM schedules WHERE org_id=$1 AND id = ANY($3::text[]))) ORDER BY id FOR UPDATE`, [orgId, [...gonePlans], [...goneSchedules]])).rows.map(r => [r.id as string, r.c as unknown]))
  const rows = (await q(`SELECT s.id, s.plan_id, s.project_key, s.workspace_id, s.classification AS own FROM schedules s WHERE s.org_id=$1
    AND (s.plan_id = ANY($2::text[]) OR s.id = ANY($3::text[]) OR EXISTS (SELECT 1 FROM schedules d WHERE d.org_id=$1 AND d.id = ANY($3::text[])
      AND (d.plan_id = s.plan_id OR (COALESCE(d.project_key, '') <> '' AND d.project_key = s.project_key AND COALESCE(d.workspace_id, '') = COALESCE(s.workspace_id, '')))))
    ORDER BY s.id FOR UPDATE`, [orgId, [...gonePlans], [...goneSchedules]])).rows as Row[]
  const groups = [
    ...[...gonePlans].map(id => ({ planIds: [id], members: rows.filter(r => r.plan_id === id) })),
    ...rows.filter(r => goneSchedules.has(r.id)).map(d => { const members = rows.filter(r => sameProject(d, r)); return { planIds: [...new Set(members.flatMap(m => m.plan_id ?? []))], members } }),
  ]
  const marks = (g: typeof groups[number], left: boolean) => [...g.members.filter(m => !left || !goneSchedules.has(m.id)).map(m => m.own),
    ...g.planIds.filter(p => !left || !gonePlans.has(p)).map(p => classificationFromAnswer(answers.get(p)))]
  for (const g of groups) {
    const before = mostRestrictive(...marks(g, false))
    if (!isRestrictedClassification(before) || !isLessRestrictive(mostRestrictive(...marks(g, true)), before)) continue
    const withheldOnly = !g.members.some(m => m.own === 'classified') && !g.planIds.some(p => (answers.get(p) as { status?: string } | null)?.status === 'known' && classificationFromAnswer(answers.get(p)) === 'classified')
    const marking = before === 'classified' && withheldOnly && cloud ? 'cui' : before
    const stay = g.members.filter(m => !goneSchedules.has(m.id)), raise = stay.filter(m => isLessRestrictive(m.own, marking)), plans = stay.length ? [] : g.planIds.filter(p => !gonePlans.has(p) && answers.has(p))
    if (raise.length) await q('UPDATE schedules SET classification=$3 WHERE org_id=$1 AND id = ANY($2::text[])', [orgId, raise.map(m => m.id), marking])
    for (const m of raise) { m.own = marking; if (!out.schedules.includes(m.id)) out.schedules.push(m.id) }
    for (const p of plans) {
      const a = { status: 'known', value: marking, answeredAt: new Date().toISOString(), source: 'user' }
      // The version moves on, so a page that still shows the old answer cannot save it back.
      await q(`UPDATE plans SET answers = jsonb_set(COALESCE(answers, '{}'::jsonb), '{security.classification}', $3::jsonb), version=version+1 WHERE org_id=$1 AND id=$2`, [orgId, p, JSON.stringify(a)])
      answers.set(p, a); out.plans.push(p)
    }
    if (raise.length || plans.length) out.marking = mostRestrictive(out.marking, marking)
  }
  return out
}

/** Where a marking is changed: on an upload, and on a schedule published from a plan. */
export const WHERE_TO_MARK = { upload: 'in Analysis tools, under How RunF9 schedules this file', published: 'under Security marking in the menu of the schedule' }

/** What the person who deleted it is told. Null when nothing had to be marked. */
export function carriedMarkingNote(c: CarriedMarking, deleted: 'plan' | 'version' | 'upload'): string | null {
  if (!c.marking) return null
  const name = MARK_NAME[c.marking], n = c.schedules.length
  const kept = n ? `The ${n === 1 ? (deleted === 'upload' ? 'upload' : 'schedule') : `${n} ${deleted === 'upload' ? 'uploads' : 'schedules'}`} of this project that ${n === 1 ? 'stays is' : 'stay are'} now marked ${name}` : `The plan it was published from is now marked ${name}`
  return `${kept}, because the ${deleted === 'version' ? 'schedule' : deleted} you deleted carried that marking. Only an organization admin can lower it${n ? ` ${WHERE_TO_MARK[deleted === 'upload' ? 'upload' : 'published']}` : ' in its interview'}.`
}
