// The project, plan or master schedule last opened in this browser tab. "Help and feedback" can be opened from
// pages that are about none of them (the guide, Account); the server then checks the security marking of what the
// person came from. Only ids are kept, for this tab only.

export interface LastPlace { scheduleId?: string; /** a plan or master schedule opened since that project */ from?: string }

const KEY = 'runf9.lastPlace'
let kept: LastPlace = {}

export function lastPlace(): LastPlace {
  try { const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null'); if (v && typeof v === 'object') return v as LastPlace } catch { /* storage blocked: this page's memory */ }
  return kept
}
/** A project replaces what was open; a plan or master schedule is remembered beside the last project. */
export function rememberPlace(p: { scheduleId: string } | { from: string }): void {
  kept = 'from' in p ? { ...lastPlace(), from: p.from } : { scheduleId: p.scheduleId }
  try { sessionStorage.setItem(KEY, JSON.stringify(kept)) } catch { /* storage blocked */ }
}
