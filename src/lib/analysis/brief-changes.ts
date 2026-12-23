// The words of the brief's "What changed" card. The previous update comes first: a finish that moved 12 days is the
// news, whether or not anyone edited anything in RunF9. Pure.

import type { DailyBrief } from './daily-brief'

type Changed = DailyBrief['changed']
type Since = NonNullable<Changed['sinceLastUpdate']>
const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`

const counts = (s: Since) => [
  s.added ? `${n(s.added, 'activity', 'activities')} added` : '',
  s.deleted ? `${n(s.deleted, 'activity', 'activities')} deleted` : '',
  s.logicChanges ? n(s.logicChanges, 'logic change') : '',
  s.durationChanges ? `${n(s.durationChanges, 'duration')} changed` : '',
  s.actualsRewritten ? `${n(s.actualsRewritten, 'actual date')} rewritten` : '',
].filter(Boolean)

/** The answer on the folded row: the finish movement, else what changed, then the edits made in RunF9. */
export function changedMeta(c: Pick<Changed, 'edits' | 'sinceLastUpdate'>): string {
  const s = c.sinceLastUpdate
  const edits = c.edits.length ? `${n(c.edits.length, 'edit')} in RunF9` : ''
  const since = !s ? '' : s.finishMovedDays ? `Finish ${n(Math.abs(s.finishMovedDays), 'day')} ${s.finishMovedDays > 0 ? 'later' : 'earlier'}` : counts(s).slice(0, 2).join(', ')
  return [since, edits].filter(Boolean).join(' · ') || (s ? (s.finishMovedDays == null ? 'Finish not comparable' : 'None') : 'No earlier update')
}

/** The sentence inside the card: the finish, then every count that is not zero. */
export function sinceText(s: Since): string {
  const on = s.finishOf ? `${s.finishOf}` : 'the finish'
  const finish = s.finishMovedDays == null ? 'the finish cannot be compared (no date in one of the updates)'
    : s.finishMovedDays === 0 ? `${on} did not move` : `${on} moved ${n(Math.abs(s.finishMovedDays), 'day')} ${s.finishMovedDays > 0 ? 'later' : 'earlier'}`
  const rest = counts(s)
  return `${finish}; ${rest.length ? rest.join(', ') : 'no activity, logic or duration changed'}`
}
