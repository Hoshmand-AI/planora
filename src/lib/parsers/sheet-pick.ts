// Which worksheet of a workbook is the schedule. The sheet's size and activity IDs decide; its name only settles which
// of two copies of the same schedule is the current one.

export interface SheetWeight {
  name: string
  hidden: boolean
  /** Activity IDs (names when there is no ID column), in lower case */
  keys: Set<string>
  names: Set<string>
  /** Distinct activities times how many schedule columns the sheet has */
  score: number
}

/** "Schedule w BL", "Update 3 with baseline", "Current vs Baseline": the current dates with the baseline next to them. */
const WITH_BASELINE = /(?:\bw\/?|\bwith|\bvs\.?|\bversus|\band|&|\+|\bincl(?:\.|uding|udes)?|\bagainst)\s*(?:the\s+)?(?:bl\d*|baselines?)\b|\bbaselines?\s+(?:vs\.?|versus|comparison|variance)|\bbl\d*\s+(?:vs\.?|versus|comparison|variance)/i
/** "Backup" is an old copy on its own or before a copy's word or number, not in "Backup Power". */
const OLD = /\b(?:baselines?|bl\d*|old|previous|prev|prior|archived?|superseded|obsolete)\b|\b(?:backup|back-up)(?=\s*(?:$|[\d(]|of\b|cop(?:y|ies)\b|schedules?\b|files?\b|v\d))/i
const CURRENT = /\b(?:current|live|latest|updated?|working)\b/i
/** Names of tabs that repeat some of the schedule's rows. */
const EXTRACT = /\b(?:milestones?|look\s*-?\s*aheads?|critical|longest\s+path|near\s*-?\s*critical|summary|extract|filter(?:ed)?|key\s+dates)\b/i

const plain = (name: string) => name.replace(/_/g, ' ')
export const isOldCopyName = (name: string) => OLD.test(plain(name)) && !WITH_BASELINE.test(plain(name))
const isCurrentName = (name: string) => CURRENT.test(plain(name)) && !isOldCopyName(name) && !EXTRACT.test(plain(name))

const shared = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n }

/**
 * Every row of `c` is also in the larger sheet `o`: a list of milestones, the critical path, a look-ahead. An update
 * can also have lost some activities and added none, so a sheet of nearly the same size is not an extract, unless it is named as one.
 */
function isExtract(c: SheetWeight, o: SheetWeight): boolean {
  if (c === o || !c.keys.size || c.keys.size >= o.keys.size || c.score >= o.score || shared(c.keys, o.keys) < c.keys.size) return false
  return EXTRACT.test(plain(c.name)) || c.keys.size < o.keys.size * (isCurrentName(c.name) ? 0.5 : 0.8)
}

/** `c` could be the same whole schedule as `old`: of comparable size, and mostly the same activities (or named as the current one). */
function isSameSchedule(c: SheetWeight, old: SheetWeight): boolean {
  if (c.score < old.score * 0.5 || c.keys.size < old.keys.size * 0.5) return false
  const alike = (a: Set<string>, b: Set<string>) => shared(a, b) >= Math.min(a.size, b.size) * 0.5
  return isCurrentName(c.name) || alike(c.keys, old.keys) || alike(c.names, old.names)
}

/**
 * The sheet that is the schedule: the first one, unless it is plainly something else (an extract, an assignment table)
 * next to a much larger schedule. A longer sheet alone proves nothing: a baseline or an earlier update still lists the
 * activities deleted since. Hidden sheets are read only when no visible one has activities. A sheet named as a baseline
 * or an old copy gives way only to a sheet that could be the same schedule.
 */
export function pickSheet<T extends SheetWeight>(sheets: T[]): T | undefined {
  const open = sheets.filter(c => !c.hidden && c.score > 0)
  const pool = open.length ? open : sheets
  const whole = pool.filter(c => !pool.some(o => isExtract(c, o)))
  const most = Math.max(...whole.map(c => c.score))
  const first = whole.find(c => c.score >= most * 0.5)
  if (!first || !isOldCopyName(first.name)) return first
  return whole.find(c => !isOldCopyName(c.name) && isSameSchedule(c, first)) ?? first
}
