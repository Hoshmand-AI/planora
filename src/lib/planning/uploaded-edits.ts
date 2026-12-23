// Edits a scheduler makes to an uploaded schedule inside RunF9, each with a reason.
//
// The imported activities and relationships are never changed: edits are stored as an override layer
// (table schedule_edits, migration 7) and applied in order on every read, before RunF9's CPM
// recalculation. So the original file stays the record of what the contractor submitted, every edit
// can be listed, exported and reverted, and the audit log holds who changed what and why.
//
// Edit kinds (P6 terms):
//   duration     — remaining duration of an open activity (not started: original = remaining)
//   link_set     — add a relationship, or change the type/lag of an existing one (same pred/succ)
//   link_remove  — delete a relationship
//   constraint   — set an activity's primary constraint (its second one stays, unless the new one is of the same
//                  type and so replaces it), or clear both
//   progress     — actual start (and actual finish) reported in RunF9 between uploads
// Pure: no database access, so it is unit tested with the CPM.

import type { Activity, Relationship } from '@/lib/db'
import { CONSTRAINT_TYPES, type ConstraintType, type LinkType } from './types'
import { scheduledRemaining, wholeDays } from './cpm-input'

export type ScheduleEditChange =
  | { kind: 'duration'; activityId: string; remaining: number }
  /** `fromType`: the type of the relationship to change, when the two activities are tied more than once (P6 allows SS + FF) */
  | { kind: 'link_set'; predecessorId: string; successorId: string; type: LinkType; lag: number; fromType?: LinkType }
  /** `type`: the type of the relationship to remove, when the two activities are tied more than once */
  | { kind: 'link_remove'; predecessorId: string; successorId: string; type?: LinkType }
  | { kind: 'constraint'; activityId: string; constraint: { type: ConstraintType; date: string } | null }
  /** Progress reported in RunF9 between uploads: the activity started, or started and finished */
  | { kind: 'progress'; activityId: string; actualStart: string; actualFinish: string | null }

export type ScheduleEditKind = ScheduleEditChange['kind']
export const EDIT_KINDS: readonly ScheduleEditKind[] = ['duration', 'link_set', 'link_remove', 'constraint', 'progress']

export interface ScheduleEdit {
  id: string
  change: ScheduleEditChange
  reason: string
  /** User id and display name of who made the edit */
  by: string
  byName?: string | null
  at: string
  /** 'recovery' when the edit came from a what-if / recovery option; 'leveling' from a resource leveling run (the leveled scenario); 'instruction' from a plain-English edit */
  source?: 'manual' | 'recovery' | 'leveling' | 'instruction'
  optionId?: string | null
}

export interface AppliedEdit extends ScheduleEdit {
  /** What changed, in words: "A1030 Spread Footings: remaining duration" */
  label: string
  before: string
  after: string
  status: 'applied' | 'skipped'
  /** Why an edit could not be applied (e.g. the activity is complete) */
  note?: string
}

export const REASON_MIN = 5
const LINK_TYPES: readonly LinkType[] = ['FS', 'SS', 'FF', 'SF']
const CSTR = new Set<string>(CONSTRAINT_TYPES)
const isWork = (a: Activity) => a.activityType !== 'summary' && a.activityType !== 'loe'
const isoDay = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))
const linkText = (type: string, lag: number) => `${type}${lag ? ` ${lag > 0 ? '+' : ''}${lag}d` : ''}`
type Constrained = Pick<Activity, 'constraintType' | 'constraintDate' | 'constraint2Type' | 'constraint2Date'>
/** An activity's constraints in words, both when it has two: "SNET 2026-01-06 and FNLT 2026-01-08"; null without any. */
export function constraintText(a: Constrained): string | null {
  const one = (t?: string | null, d?: string | null) => (t && d ? `${t} ${d}` : null)
  const first = one(a.constraintType, a.constraintDate), second = one(a.constraint2Type, a.constraint2Date)
  if (first && second) return `${first} and ${second}${a.constraintType === 'MSO' || a.constraintType === 'MFO' ? ' (not used beside a mandatory constraint)' : ''}`
  return first ?? second
}

/** The same limits in another order are not a change; beside a mandatory constraint only the first one counts. */
export const sameConstraints = (a: Constrained, b: Constrained): boolean => {
  const key = (x: Constrained) => { const t = constraintText(x) ?? ''; return /^M[SF]O /.test(t) ? t : t.split(' and ').sort().join(' and ') }
  return key(a) === key(b)
}

/** Why a new relationship is left out when it would close a loop (see revertLoopError). */
const LOOP_NOTE = 'This relationship would create a logic loop, so it is not applied.'

/**
 * The relationship between two activities that a link edit acts on. A pair can be tied more than once
 * (SS + FF is common in P6): the relationship of the stated current type, else the one that already has
 * the new type (a lag change), else the first. The XER export replays edits on the file's rows with it too.
 */
export function linkIndex(rels: Pick<Relationship, 'predecessorId' | 'successorId' | 'type'>[], predecessorId: string, successorId: string, type?: LinkType, fromType?: LinkType): number {
  const pair = (r: (typeof rels)[number]) => r.predecessorId === predecessorId && r.successorId === successorId
  let i = fromType ? rels.findIndex(r => pair(r) && r.type === fromType) : -1
  if (i < 0 && type) i = rels.findIndex(r => pair(r) && r.type === type)
  return i >= 0 ? i : rels.findIndex(pair)
}

/** Remaining work days the CPM uses for an activity. */
export const remainingOf = (a: Activity) => scheduledRemaining(a) ?? (a.durationMinutes != null ? Math.max(0, a.duration) : wholeDays(a.duration))

/** A schedule that carries minutes takes part-day durations and lags (0.5 d); any other works in whole days. */
const daysOf = (activities: Activity[]) => {
  const precise = activities.some(a => a.durationMinutes != null || a.remainingMinutes != null)
  return (v: number) => (precise ? Math.round(v * 100) / 100 : Math.round(v))
}

/** Apply edits in order to copies of the imported activities and relationships. */
export function applyScheduleEdits(activities: Activity[], relationships: Relationship[], edits: ScheduleEdit[]): {
  activities: Activity[]; relationships: Relationship[]; applied: AppliedEdit[]; editedActivityIds: string[]
} {
  const acts = activities.map(a => ({ ...a }))
  let rels = relationships.map(r => ({ ...r }))
  const byId = new Map(acts.map(a => [a.id, a]))
  const days = daysOf(activities)
  const name = (id: string) => { const a = byId.get(id); return a ? `${a.activityId} ${a.name}` : id }
  const edited = new Set<string>()
  const applied: AppliedEdit[] = []
  for (const e of edits) {
    const c = e.change
    const skip = (label: string, note: string) => applied.push({ ...e, label, before: '—', after: '—', status: 'skipped', note })
    if (c.kind === 'duration') {
      const a = byId.get(c.activityId)
      const label = `${name(c.activityId)}: remaining duration`
      if (!a || !isWork(a)) { skip(label, 'The activity is no longer in this schedule.'); continue }
      if (a.status === 'complete' || a.actualFinish) { skip(label, 'The activity is complete.'); continue }
      if (a.activityType === 'milestone') { skip(label, 'Milestones have no duration.'); continue }
      const before = remainingOf(a)
      const v = Math.max(0, days(c.remaining))
      // The edit is in days; the file's minutes no longer hold (the calculation then uses the days × hours per day).
      a.remainingDuration = v; a.remainingMinutes = null
      if (a.status !== 'in_progress') { a.duration = v; a.durationMinutes = null }
      edited.add(a.id)
      applied.push({ ...e, label, before: `${before}d`, after: `${v}d`, status: 'applied' })
    } else if (c.kind === 'link_set') {
      const label = `${name(c.predecessorId)} → ${name(c.successorId)}`
      const p = byId.get(c.predecessorId), s = byId.get(c.successorId)
      if (!p || !s || !isWork(p) || !isWork(s)) { skip(label, 'An activity of this relationship is no longer in this schedule.'); continue }
      const i = linkIndex(rels, c.predecessorId, c.successorId, c.type, c.fromType)
      // A new relationship that would close a loop is left out (it was valid when made; an earlier edit it relied on was reverted).
      if (i < 0 && reaches(rels, c.successorId, c.predecessorId)) { skip(label, LOOP_NOTE); continue }
      const before = i >= 0 ? linkText(rels[i].type, rels[i].lag) : 'no relationship'
      if (i >= 0) rels[i] = { ...rels[i], type: c.type, lag: c.lag, ...(c.lag === rels[i].lag ? {} : { lagMinutes: null }) }
      else rels.push({ id: `edit-${e.id}`, scheduleId: p.scheduleId, predecessorId: c.predecessorId, successorId: c.successorId, type: c.type, lag: c.lag })
      edited.add(p.id); edited.add(s.id)
      applied.push({ ...e, label, before, after: linkText(c.type, c.lag), status: 'applied' })
    } else if (c.kind === 'link_remove') {
      const label = `${name(c.predecessorId)} → ${name(c.successorId)}`
      const r = rels.find(x => x.predecessorId === c.predecessorId && x.successorId === c.successorId && (!c.type || x.type === c.type))
      if (!r) { skip(label, 'The relationship is not in the schedule.'); continue }
      rels = rels.filter(x => x !== r)
      edited.add(c.predecessorId); edited.add(c.successorId)
      applied.push({ ...e, label, before: linkText(r.type, r.lag), after: 'removed', status: 'applied' })
    } else if (c.kind === 'constraint') {
      const a = byId.get(c.activityId)
      const label = `${name(c.activityId)}: constraint`
      if (!a || !isWork(a)) { skip(label, 'The activity is no longer in this schedule.'); continue }
      const before = constraintText(a) ?? 'none'
      a.constraintType = c.constraint?.type ?? null
      a.constraintDate = c.constraint?.date ?? null
      a.constraintAt = null
      if (!c.constraint || c.constraint.type === a.constraint2Type) a.constraint2Type = a.constraint2Date = a.constraint2At = null
      edited.add(a.id)
      applied.push({ ...e, label, before, after: constraintText(a) ?? 'none', status: 'applied' })
    } else if (c.kind === 'progress') {
      const a = byId.get(c.activityId)
      const label = `${name(c.activityId)}: progress`
      if (!a || !isWork(a)) { skip(label, 'The activity is no longer in this schedule.'); continue }
      if (a.status === 'complete' || a.actualFinish) { skip(label, 'The activity is already complete in the uploaded schedule.'); continue }
      const before = a.actualStart ? `started ${a.actualStart.slice(0, 10)}` : 'not started'
      a.actualStart = a.actualStart ?? c.actualStart
      if (c.actualFinish) { a.actualFinish = c.actualFinish; a.status = 'complete'; a.remainingDuration = 0; a.remainingMinutes = a.remainingMinutes == null ? a.remainingMinutes : 0; a.percentComplete = 100 }
      else a.status = 'in_progress'
      edited.add(a.id)
      applied.push({ ...e, label, before, after: c.actualFinish ? `finished ${c.actualFinish}` : `started ${c.actualStart}`, status: 'applied' })
    }
  }
  return { activities: acts, relationships: rels, applied, editedActivityIds: [...edited] }
}

/** True when `to` already reaches `from` through relationships (adding from → to would close a loop). */
function reaches(rels: Relationship[], from: string, to: string): boolean {
  const out = new Map<string, string[]>()
  for (const r of rels) out.set(r.predecessorId, [...(out.get(r.predecessorId) || []), r.successorId])
  const seen = new Set<string>([from])
  const stack = [from]
  while (stack.length) {
    const n = stack.pop()!
    if (n === to) return true
    for (const m of out.get(n) || []) if (!seen.has(m)) { seen.add(m); stack.push(m) }
  }
  return false
}

/**
 * Why these edits cannot be reverted, or null when they can. Reverting an edit brings back the logic it
 * changed; a relationship added later (valid at the time) can then close a logic loop. `activities` and
 * `relationships` are the imported ones, `edits` the active edits in order.
 */
export function revertLoopError(activities: Activity[], relationships: Relationship[], edits: ScheduleEdit[], revertIds: readonly string[]): string | null {
  const drop = new Set(revertIds)
  const looped = (list: ScheduleEdit[]) => applyScheduleEdits(activities, relationships, list).applied.filter(e => e.status === 'skipped' && e.note === LOOP_NOTE)
  const already = new Set(looped(edits).map(e => e.id))
  const hit = looped(edits.filter(e => !drop.has(e.id))).find(e => !already.has(e.id))
  if (!hit) return null
  return `This edit cannot be reverted on its own: a relationship added after it (${hit.label}) would then make a logic loop. Revert that relationship first, or revert both together.`
}

/**
 * Validate a requested change against the current (already edited) network. Activities may be given
 * by RunF9 id or by activity code. Returns the normalized change or a message for the scheduler.
 */
export function validateEditChange(raw: unknown, activities: Activity[], relationships: Relationship[]): { change: ScheduleEditChange } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'Each edit needs a kind: duration, link_set, link_remove or constraint.' }
  const b = raw as Record<string, unknown>
  const find = (v: unknown) => {
    if (typeof v !== 'string' || !v.trim()) return undefined
    const k = v.trim()
    return activities.find(a => a.id === k) ?? activities.find(a => a.activityId === k) ?? activities.find(a => a.activityId?.toLowerCase() === k.toLowerCase())
  }
  const work = (v: unknown, role: string): Activity | string => {
    const a = find(v)
    if (!a) return `No activity "${String(v ?? '')}" in this schedule (${role}).`
    if (!isWork(a)) return `${a.activityId} is a ${a.activityType === 'loe' ? 'level-of-effort' : 'summary'} activity; RunF9 does not schedule it.`
    return a
  }
  switch (b.kind) {
    case 'duration': {
      const a = work(b.activityId, 'activity')
      if (typeof a === 'string') return { error: a }
      if (a.status === 'complete' || a.actualFinish) return { error: `${a.activityId} is complete; its duration is history.` }
      if (a.activityType === 'milestone') return { error: `${a.activityId} is a milestone and has no duration.` }
      const v = Number(b.remaining)
      if (!Number.isFinite(v) || v < 0 || v > 5000) return { error: 'Remaining duration must be between 0 and 5000 work days.' }
      const days = daysOf(activities)
      if (days(v) === days(remainingOf(a))) return { error: `${a.activityId} already has ${remainingOf(a)} work days remaining.` }
      return { change: { kind: 'duration', activityId: a.id, remaining: days(v) } }
    }
    case 'link_set': {
      const p = work(b.predecessorId, 'predecessor'); if (typeof p === 'string') return { error: p }
      const s = work(b.successorId, 'successor'); if (typeof s === 'string') return { error: s }
      if (p.id === s.id) return { error: 'An activity cannot be its own predecessor.' }
      const type = String(b.type || 'FS').toUpperCase() as LinkType
      if (!LINK_TYPES.includes(type)) return { error: 'Relationship type must be FS, SS, FF or SF.' }
      const lag = Number(b.lag ?? 0)
      if (!Number.isFinite(lag) || Math.abs(lag) > 1000) return { error: 'Lag must be a number of work days between -1000 and 1000.' }
      // The relationship to change, when the request names its current type (a pair can be tied more than once).
      const fromType = b.fromType == null || b.fromType === '' ? undefined : String(b.fromType).toUpperCase() as LinkType
      if (fromType && !LINK_TYPES.includes(fromType)) return { error: 'Relationship type must be FS, SS, FF or SF.' }
      if (fromType && !relationships.some(r => r.predecessorId === p.id && r.successorId === s.id && r.type === fromType)) return { error: `There is no ${fromType} relationship ${p.activityId} → ${s.activityId}.` }
      const existing = relationships[linkIndex(relationships, p.id, s.id, type, fromType)]
      const lagDays = daysOf(activities)(lag)
      if (existing && existing.type === type && existing.lag === lagDays) return { error: `${p.activityId} → ${s.activityId} is already ${linkText(type, lagDays)}.` }
      if (!existing && reaches(relationships, s.id, p.id)) return { error: `${s.activityId} already leads to ${p.activityId}; this relationship would create a logic loop.` }
      return { change: { kind: 'link_set', predecessorId: p.id, successorId: s.id, type, lag: lagDays, ...(fromType ? { fromType } : {}) } }
    }
    case 'link_remove': {
      const p = find(b.predecessorId), s = find(b.successorId)
      if (!p || !s) return { error: 'Name the predecessor and successor of the relationship to remove.' }
      const type = b.type == null || b.type === '' ? undefined : String(b.type).toUpperCase() as LinkType
      if (type && !LINK_TYPES.includes(type)) return { error: 'Relationship type must be FS, SS, FF or SF.' }
      if (!relationships.some(r => r.predecessorId === p.id && r.successorId === s.id && (!type || r.type === type))) return { error: `There is no ${type ? `${type} ` : ''}relationship ${p.activityId} → ${s.activityId}.` }
      return { change: { kind: 'link_remove', predecessorId: p.id, successorId: s.id, ...(type ? { type } : {}) } }
    }
    case 'constraint': {
      const a = work(b.activityId, 'activity')
      if (typeof a === 'string') return { error: a }
      if (b.constraint === null || b.constraint === undefined || (typeof b.constraint === 'object' && !(b.constraint as Record<string, unknown>).type)) {
        if (!a.constraintType && !a.constraint2Type) return { error: `${a.activityId} has no constraint to clear.` }
        return { change: { kind: 'constraint', activityId: a.id, constraint: null } }
      }
      const c = b.constraint as Record<string, unknown>
      const type = String(c.type).toUpperCase()
      if (!CSTR.has(type)) return { error: `Constraint type must be one of ${CONSTRAINT_TYPES.join(', ')}.` }
      if (!isoDay(c.date)) return { error: 'Constraint date must be a date (YYYY-MM-DD).' }
      return { change: { kind: 'constraint', activityId: a.id, constraint: { type: type as ConstraintType, date: String(c.date) } } }
    }
    case 'progress': {
      const a = work(b.activityId, 'activity')
      if (typeof a === 'string') return { error: a }
      if (a.status === 'complete' || a.actualFinish) return { error: `${a.activityId} is already complete.` }
      // "Today" for the person reporting can be a day ahead of the server's UTC date (east of UTC).
      const today = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
      const start = a.actualStart ? a.actualStart.slice(0, 10) : b.actualStart
      const finish = b.actualFinish == null || b.actualFinish === '' ? null : b.actualFinish
      if (!isoDay(start)) return { error: 'Give the actual start date (YYYY-MM-DD).' }
      if (finish !== null && !isoDay(finish)) return { error: 'The actual finish must be a date (YYYY-MM-DD).' }
      if (String(start) > today || (finish && String(finish) > today)) return { error: 'Actual dates cannot be in the future.' }
      if (finish && String(finish) < String(start)) return { error: 'The actual finish cannot be before the actual start.' }
      if (a.actualStart && !finish) return { error: `${a.activityId} has already started; give its actual finish to complete it.` }
      return { change: { kind: 'progress', activityId: a.id, actualStart: String(start), actualFinish: finish ? String(finish) : null } }
    }
    default: return { error: 'Edit kind must be duration, link_set, link_remove, constraint or progress.' }
  }
}

/** Validate the reason that every edit must carry. */
export function reasonError(reason: unknown): string | null {
  return typeof reason === 'string' && reason.trim().length >= REASON_MIN ? null : `Give a reason for the edit (at least ${REASON_MIN} characters); it is kept with the edit, in exports and in the audit log.`
}

/** Short, stable fingerprint of active edits (cache keys). */
export function editsFingerprint(edits: { id: string }[]): string {
  return edits.map(e => e.id).join(',')
}
