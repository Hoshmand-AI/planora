// Which activity is the contract completion? Shared by the headline analysis (variance, status,
// required-finish check) and DCMA #13 (CPLI), so both measure the same milestone. Pure.
//
// Order of preference:
//   1. the milestone the scheduler designated (activity id or activity code)
//   2. a completion-named milestone (Substantial / Project / Contract Completion; Final Completion,
//      turnover, occupancy...), even when it has successors (SC -> punch list -> Final Completion),
//      preferring one that carries a finish constraint, then Substantial over Final
//   3. other activities with no successors: milestones (P6 finish milestones over start milestones),
//      finish-constrained first
// On a job in parts, the project's own Substantial Completion comes before any part's (Tower A, Phase 1), whatever
// constraint or open end that part carries: see partsOf. The parts' own dates are interim milestones.
// Interim milestones (dry-in, topping out, enclosure, mobilization, NTP...) are never preferred over a
// completion milestone, whatever constraint they carry. Ties (Tower A, Tower B and Project Substantial Completion score
// the same) go to the milestone the logic puts after the others (not one named for a part when another is named for the
// whole project), then to one named for the whole project, then to one
// whose second constraint limits its finish, then to the latest forecast. The latest date alone would tie the project's
// milestone with its latest tower and change towers from one update to the next. A second constraint decides nothing
// else: on ordinary P6 tasks they are common, and so are open ends, so an open-ended task with one must not replace the
// finish milestone.

export interface FinishCandidate {
  id: string
  code: string
  name: string
  isMilestone: boolean
  /** P6 milestone type: TT_FinMile -> 'finish', TT_Mile -> 'start'; null when the source has no such type */
  milestoneKind?: 'start' | 'finish' | null
  constraintType?: string | null
  /** The secondary constraint: often the one that limits the finish (an MS Project Deadline, a P6 Finish On or Before) */
  constraint2Type?: string | null
  hasSuccessor: boolean
  /** Forecast (or actual) finish, ISO */
  finish: string | null
}

export interface FinishLink { from: string; to: string }

export const FINISH_CONSTRAINTS = new Set(['MFO', 'FO', 'FNLT'])
/** Contract completion: the date the contract usually measures (and liquidated damages run from) */
const SUBSTANTIAL = /substantial(ly)?\s+complet|project\s+complet|contract\s+complet|contract\s+finish|project\s+finish/i
/** Other completion milestones: valid finish milestones but second to substantial completion */
const COMPLETION = /final\s+(complet|accept)|turn\s*over|hand\s*over|occupan|\bc\s*of\s*o\b|certificate\s+of\s+(substantial\s+)?(complet|occupan)|close\s*out|project\s+end|\bcompletion\b/i
/** Interim (non-contract-completion) milestones */
const INTERIM = /dry[\s-]*in|dried[\s-]*in|top(ping|ped)?[\s-]*out|enclos|weather[\s-]*tight|water[\s-]*tight|mobiliz|mobilis|\bntp\b|notice\s+to\s+proceed|\bstart\b|\bbegin|\baward|foundations?\s+complet|structure\s+complet|steel\s+complet|roof(ing)?\s+complet|permanent\s+power|energiz|rough[\s-]*in|slab\s+complet|\bpermit/i

const normalizeConstraint = (t: string | null | undefined) => {
  const u = (t || '').toUpperCase().replace(/^CS_/, '')
  if (u === 'MANDFIN' || u === 'MANDFINISH') return 'MFO'
  if (u === 'MEO') return 'FO'
  if (u === 'MEOB') return 'FNLT'
  return u
}

export function isInterimName(name: string): boolean {
  return INTERIM.test(name) && !SUBSTANTIAL.test(name)
}

/** Score used to rank candidates (exported for tests). Null = not eligible. */
export function finishScore(c: FinishCandidate): number | null {
  const interim = isInterimName(c.name)
  const substantial = !interim && SUBSTANTIAL.test(c.name)
  const completion = !interim && (substantial || COMPLETION.test(c.name))
  // An activity with successors only qualifies as the finish when its name says it is a completion.
  if (c.hasSuccessor && !completion) return null
  const constrained = FINISH_CONSTRAINTS.has(normalizeConstraint(c.constraintType))
  return (interim ? -100 : 0)
    + (completion ? 40 : 0)
    + (constrained ? 20 : 0)
    + (substantial ? 10 : 0)
    + (c.isMilestone ? 8 : 0)
    + (c.milestoneKind === 'finish' ? 4 : c.milestoneKind === 'start' ? -8 : 0)
    + (c.hasSuccessor ? 0 : 2)
}

/** A milestone held by its second constraint. Beside a mandatory one the second does not count (finishLimitOf, contract-target.ts). */
const heldBySecond = (c: FinishCandidate) => {
  const first = normalizeConstraint(c.constraintType)
  return c.isMilestone && !FINISH_CONSTRAINTS.has(first) && !['MSO', 'MANDSTART'].includes(first) && FINISH_CONSTRAINTS.has(normalizeConstraint(c.constraint2Type))
}

const WHOLE = /\b(project|contract|overall|entire)\b/i
const PART = /\b(tower|building|bldg|block|wing|area|zone|sector|phase|stage|section|segment|level|floor|unit|parcel|lot|package)\b/i
/** Named for the whole project, not for one tower, phase or area of it. */
const wholeProject = (name: string) => WHOLE.test(name) && !PART.test(name)

/** Of these tied candidates, the ones the logic puts after another of them and before none. */
function downstreamOf(tied: FinishCandidate[], links: FinishLink[]): Set<string> {
  const ids = new Set(tied.map(c => c.id))
  const reached = (from: 'from' | 'to', to: 'from' | 'to') => {
    const next = new Map<string, string[]>()
    for (const l of links) { const x = next.get(l[from]); if (x) x.push(l[to]); else next.set(l[from], [l[to]]) }
    const seen = new Set<string>(), stack = [...ids].flatMap(id => next.get(id) ?? [])
    while (stack.length) { const id = stack.pop()!; if (seen.has(id)) continue; seen.add(id); stack.push(...(next.get(id) ?? [])) }
    return seen
  }
  const after = reached('from', 'to'), before = reached('to', 'from')
  return new Set([...ids].filter(id => after.has(id) && !before.has(id)))
}

/** Everything the logic puts before `id`. */
function before(id: string, links: FinishLink[]): Set<string> {
  const preds = new Map<string, string[]>()
  for (const l of links) { const x = preds.get(l.to); if (x) x.push(l.from); else preds.set(l.to, [l.from]) }
  const seen = new Set<string>(), stack = [...(preds.get(id) ?? [])]
  while (stack.length) { const p = stack.pop()!; if (seen.has(p)) continue; seen.add(p); stack.push(...(preds.get(p) ?? [])) }
  return seen
}

/**
 * The completion milestones that are only a part of the job, and so cannot be its finish: those named for a tower, phase
 * or area, when another substantial completion is named for the whole project or comes after all the others. "Project
 * Completion" may be the end of closeout, so beside a single part ("Building Substantial Completion") it does not count.
 */
function partsOf(cands: FinishCandidate[], links: FinishLink[]): Set<string> {
  const parts = cands.filter(c => PART.test(c.name) && !isInterimName(c.name) && (SUBSTANTIAL.test(c.name) || COMPLETION.test(c.name)))
  const none = new Set<string>()
  if (!parts.length) return none
  const counts = (c: FinishCandidate) => /substantial/i.test(c.name) || parts.filter(p => p.id !== c.id && SUBSTANTIAL.test(p.name)).length > 1
  const subs = cands.filter(c => c.isMilestone && SUBSTANTIAL.test(c.name))
  if (subs.some(c => wholeProject(c.name) && counts(c))) return new Set(parts.map(c => c.id))
  const end = subs.length > 1 && links.length ? subs.find(c => { if (!counts(c)) return false; const b = before(c.id, links); return subs.every(o => o === c || b.has(o.id)) }) : undefined
  return end ? new Set(parts.filter(c => c !== end).map(c => c.id)) : none
}

/** `links` (predecessor -> successor, by candidate id) decide between milestones that are otherwise alike. */
export function pickFinishCandidate<T extends FinishCandidate>(cands: T[], designated?: string | null, links: FinishLink[] = []): { pick: T; designated: boolean } | null {
  if (designated) {
    const d = designated.trim()
    const hit = cands.find(c => c.id === d) ?? cands.find(c => c.code === d) ?? cands.find(c => c.code.toLowerCase() === d.toLowerCase())
    if (hit) return { pick: hit, designated: true }
  }
  const parts = partsOf(cands, links)
  const scored = cands.filter(c => !parts.has(c.id)).map(c => ({ c, s: finishScore(c) })).filter((x): x is { c: T; s: number } => x.s !== null)
  if (!scored.length) return null
  const best = scored.reduce((m, x) => Math.max(m, x.s), -Infinity)
  const tied = scored.filter(x => x.s === best).map(x => x.c)
  const last = tied.length > 1 && links.length ? downstreamOf(tied, links) : new Set<string>()
  if (tied.some(c => wholeProject(c.name))) for (const c of tied) if (PART.test(c.name)) last.delete(c.id)
  tied.sort((x, y) => Number(last.has(y.id)) - Number(last.has(x.id)) || Number(wholeProject(y.name)) - Number(wholeProject(x.name))
    || Number(heldBySecond(y)) - Number(heldBySecond(x)) || (y.finish || '').localeCompare(x.finish || ''))
  return { pick: tied[0], designated: false }
}
