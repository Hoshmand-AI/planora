// The words of the question "which project is this file an update of?" (asked by the upload dialog; decided in
// src/lib/server/upload-series.ts). Every share is said of what it was measured on.

import type { SeriesChoice, SeriesQuestion } from '@/lib/server/upload-series'
import { nameWithId } from './project-id'

const pct = (share: number) => `${share > 0 && share < 0.01 ? 'under 1' : share < 1 ? Math.min(99, Math.round(share * 100)) : 100}%`

export function seriesQuestionText(q: Pick<SeriesQuestion, 'reason' | 'fileProject' | 'choices'>, target?: { name: string; projectCode?: string | null } | null): string {
  const named = target ?? (q.reason === 'low_match' ? q.choices[0] : undefined)
  const id = q.fileProject ? `Project ID, ${q.fileProject},` : 'Project ID'
  switch (q.reason) {
    case 'suggested': return 'Its activities match a project RunF9 already has.'
    case 'low_match': return `Little of it matches ${named ? nameWithId(named) : 'that project'}, so comparing them would show little.`
    case 'other_project': return `The file’s ${id} belongs to another project, not to ${named ? nameWithId(named) : 'the one you chose'}.`
    case 'id_in_use': return `The file’s ${id} is already in use.`
    case 'same_id': return `The file’s ${id} is already in use, but its activities do not settle which project it updates.`
  }
}

/** What a choice has in common with the file, e.g. "95% of the file's activity IDs are in Update 2, 90% with the same name". */
export function choiceNote(c: SeriesChoice): string {
  const grew = c.covered > c.codes + 0.1
  const ids = grew ? `The file holds ${pct(c.covered)} of the activity IDs in ${c.version}` : `${pct(c.codes)} of the file’s activity IDs are in ${c.version}`
  return `${ids}${Math.max(c.codes, c.covered) > 0 && c.names < 0.5 ? '; most names differ' : ''}.${c.sameId ? ' Same Project ID.' : ''}`
}
