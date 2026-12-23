// Finding the header row of a schedule table and what each column means. Real exports label columns
// inconsistently, so titles go through a synonym table; a title split over two rows ("Baseline" above
// "Start") is put back together first.

import { cellText, type Cell } from './field-values'

/* ─── header synonyms ───────────────────────────────────── */

export type Field =
  | 'code' | 'name' | 'duration' | 'remaining' | 'start' | 'finish' | 'lateStart' | 'lateFinish'
  | 'actualStart' | 'actualFinish' | 'baselineStart' | 'baselineFinish' | 'totalFloat' | 'freeFloat'
  | 'pct' | 'wbs' | 'calendar' | 'preds' | 'succs' | 'type' | 'constraint' | 'constraintDate'
  | 'critical' | 'status' | 'milestone' | 'category' | 'resource' | 'resourceUnits' | 'deleteFlag'
  | 'baselineDuration' | 'outlineLevel' | 'active' | 'summary' | 'predDetails' | 'succDetails' | 'dataDate'

const SYNONYMS: Record<Field, string[]> = {
  code: ['activityid', 'taskid', 'id', 'actid', 'code', 'activitycode', 'taskcode', 'actcode', 'activitynumber', 'activityno', 'tasknumber'],
  name: ['activityname', 'taskname', 'name', 'description', 'activitydescription', 'taskdescription', 'activity', 'task', 'actname'],
  duration: ['originalduration', 'duration', 'od', 'dur', 'durationdays', 'origdur', 'origduration', 'plannedduration', 'originaldur', 'targetdrtnhrcnt'],
  remaining: ['remainingduration', 'rd', 'remdur', 'remainingdur', 'remduration', 'remaindrtnhrcnt'],
  start: ['start', 'earlystart', 'es', 'plannedstart', 'startdate', 'scheduledstart', 'begin'],
  finish: ['finish', 'earlyfinish', 'ef', 'finishdate', 'plannedfinish', 'end', 'enddate', 'scheduledfinish'],
  lateStart: ['latestart', 'ls'],
  lateFinish: ['latefinish', 'lf'],
  actualStart: ['actualstart', 'as', 'actstart', 'actstartdate'],
  actualFinish: ['actualfinish', 'af', 'actfinish', 'actenddate'],
  baselineStart: ['baselinestart', 'blstart', 'bl1start', 'baseline1start', 'blprojectstart', 'targetstart'],
  baselineFinish: ['baselinefinish', 'blfinish', 'bl1finish', 'baseline1finish', 'blprojectfinish', 'targetfinish'],
  totalFloat: ['totalfloat', 'tf', 'totalslack', 'float', 'totalfloathrcnt'],
  freeFloat: ['freefloat', 'ff', 'freeslack', 'freefloathrcnt'],
  pct: ['pctcomplete', 'percentcomplete', 'physicalpctcomplete', 'activitypctcomplete', 'durationpctcomplete', 'pct', 'complete', 'progress', 'physicalpercentcomplete', 'physcompletepct', 'completepct'],
  wbs: ['wbs', 'wbscode', 'wbspath', 'wbsname', 'outlinenumber', 'wbsid'],
  calendar: ['calendar', 'calendarname', 'cal', 'taskcalendar', 'activitycalendar', 'clndrid'],
  preds: ['predecessors', 'preds', 'predecessor', 'pred', 'predecessorlist'],
  succs: ['successors', 'succs', 'successor', 'succ', 'successorlist'],
  type: ['activitytype', 'type', 'tasktype', 'acttype'],
  constraint: ['constraint', 'primaryconstraint', 'constrainttype', 'primaryconstrainttype', 'cstrtype'],
  constraintDate: ['constraintdate', 'primaryconstraintdate', 'cstrdate'],
  critical: ['critical', 'iscritical', 'criticalpath'],
  status: ['activitystatus', 'status', 'taskstatus', 'statuscode'],
  milestone: ['milestone', 'ismilestone'],
  category: ['category'],
  resource: ['resource', 'resources', 'resourcename', 'resourcenames', 'resourceid', 'resourceids', 'crew', 'crewname'],
  resourceUnits: ['budgetedunits', 'budgetedlaborunits', 'resourceunits', 'laborhours', 'labourhours', 'manhours', 'budgetedhours', 'plannedunits', 'work', 'workhours'],
  // P6 Excel import/export: rows marked here are deleted on import into P6
  deleteFlag: ['deletethisrow', 'deleterecordflag'],
  // Used as the duration only when the sheet has no other duration column
  baselineDuration: ['baselineduration', 'blduration', 'baseline1duration', 'bl1duration', 'blprojectduration', 'baselinedur'],
  // MS Project "Export to Excel" columns that say which rows are summaries or not scheduled
  // ("WBS Level" and "Task Level" are not among them: in a P6 or hand-made sheet that is the level of the activity's WBS)
  outlineLevel: ['outlinelevel', 'outlinelvl'],
  active: ['active', 'isactive'],
  summary: ['summary', 'issummary', 'summarytask'],
  // P6 "Predecessor Details" ("A1010: FS 5") carries the type and lag the plain column leaves out
  predDetails: ['predecessordetails', 'predecessorsdetails', 'preddetails'],
  succDetails: ['successordetails', 'successorsdetails', 'succdetails'],
  dataDate: ['datadate', 'statusdate'],
}

const SYN_LOOKUP = new Map<string, Field>()
for (const [f, list] of Object.entries(SYNONYMS) as [Field, string[]][]) for (const s of list) SYN_LOOKUP.set(s, f)

export function normHeader(h: string): string {
  return h.toLowerCase().replace(/%/g, 'pct').replace(/#/g, 'num').replace(/[^a-z0-9]/g, '')
}

/** Fields whose title may carry a unit in words ("Duration weeks", "Total Float in hours"). */
const TIME_FIELDS = new Set<Field>(['duration', 'remaining', 'totalFloat', 'freeFloat', 'baselineDuration'])
const UNIT_WORDS = '(?:work(?:ing)?[ -]?|cal(?:endar)?[ -]?)?(?:days?|weeks?|wks?|hours?|hrs?|months?|mos|minutes?|mins?|wd|cd)'
const TRAILING_UNIT = new RegExp(`[\\s,/_-]+(?:in\\s+)?(${UNIT_WORDS})\\.?\\s*$`, 'i')

export function matchHeader(raw: string): Field | null {
  if (!raw.trim() || raw.length > 120) return null
  const a = SYN_LOOKUP.get(normHeader(raw))
  if (a) return a
  const noParen = raw.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
  const b = SYN_LOOKUP.get(normHeader(noParen))
  if (b) return b
  const c = SYN_LOOKUP.get(normHeader(noParen.replace(TRAILING_UNIT, '')))
  return c && TIME_FIELDS.has(c) ? c : null
}

/* ─── units of duration columns ─────────────────────────── */

export type ColumnUnit = 'd' | 'h' | 'w' | 'mo' | 'min' | 'cd'
/** Work days in one of the unit (hours are divided by the calendar's own hours per day instead). */
export const UNIT_DAYS: Record<Exclude<ColumnUnit, 'h' | 'cd'>, number> = { d: 1, w: 5, mo: 20, min: 1 / 480 }
export const UNIT_NAME: Record<ColumnUnit, string> = { d: 'work days', h: 'hours', w: 'weeks', mo: 'months', min: 'minutes', cd: 'calendar days' }

function unitWord(t: string): ColumnUnit | null {
  const s = t.toLowerCase().replace(/[^a-z]/g, '')
  if (/^(cd|cds|cal(endar)?days?|ed|edays?|elapseddays?)$/.test(s)) return 'cd'
  if (/^(work(ing)?)?(d|days?|wd|wds)$/.test(s)) return 'd'
  if (/^(work(ing)?)?(h|hrs?|hours?)$/.test(s)) return 'h'
  if (/^(work(ing)?)?(w|wks?|weeks?)$/.test(s)) return 'w'
  if (/^(mo|mos|mths?|mons?|months?)$/.test(s)) return 'mo'
  if (/^(mins?|minutes?)$/.test(s)) return 'min'
  return null
}

/**
 * Unit of a duration/lag column: a title such as "Original Duration(d)", "Lag (h)" or "Duration (weeks)" on the
 * header row or the row next to it (P6 puts field names and titles on two rows; others put a row of units under the
 * titles) wins; else words in the title itself ("Duration weeks"); else a P6 field name ending in _hr_cnt means
 * hours. `unknown` is a bracketed word in the title that is no unit RunF9 knows, and not the field's own abbreviation
 * ("Original Duration (OD)").
 */
export function unitNear(grid: Cell[][], row: number, col: number): { unit: ColumnUnit | null; unknown?: string } {
  const texts = [row, row + 1, row - 1].map(r => (r >= 0 && grid[r] ? cellText(grid[r][col] ?? null).slice(0, 200) : ''))
  let unknown: string | undefined
  for (const [i, t] of texts.entries()) {
    if (i > 0 && !/^\s*[([]/.test(t) && !matchHeader(t)) continue // a data cell, not a title
    for (const m of t.matchAll(/[([]([^)\]]*)[)\]]/g)) {
      const u = unitWord(m[1])
      if (u) return { unit: u }
      if (i === 0 && m[1].trim() && !SYN_LOOKUP.has(normHeader(m[1])) && !/^(bl\d*|ad|cd|pct|at completion|planned|original|remaining|total|free|baseline)$/i.test(m[1].trim())) unknown ??= m[1].trim()
    }
  }
  const words = TRAILING_UNIT.exec(texts[0])
  const inTitle = words && SYN_LOOKUP.get(normHeader(texts[0])) !== 'resourceUnits' ? unitWord(words[1]) : null
  if (inTitle) return { unit: inTitle }
  const below = /^[a-z .]+$/i.test(texts[1]) ? unitWord(texts[1]) : null
  if (below) return { unit: below }
  return { unit: /hrcnt$/.test(normHeader(texts[0])) ? 'h' : null, ...(unknown ? { unknown } : {}) }
}

/* ─── the header row ────────────────────────────────────── */

export interface HeaderInfo {
  /** Last row of the header (the data starts below it) */
  row: number
  /** First row of the header: the row of group titles when the titles are on two rows, else `row` */
  top: number
  fields: Map<Field, number>
  unrecognized: string[]
  duplicates: string[]
  ignoredCols: { label: string; col: number; duplicate: boolean; note?: string }[]
  /** Titles put together from two rows, e.g. "Baseline Start" */
  combined: string[]
  /** The only duration column is the baseline's, so it was used as the duration */
  baselineAsDuration?: boolean
  /** Groups of Start/Finish columns that could equally be the current dates: the one used and the ones left out */
  ties?: { used: string; ignored: string[] }[]
}

const HEADER_ROWS = 15

function mapTitles(titles: { label: string; field: Field | null; rank: number }[], row: number, top: number, combined: string[]): HeaderInfo {
  const fields = new Map<Field, number>()
  const unrecognized: string[] = [], duplicates: string[] = []
  const ignoredCols: HeaderInfo['ignoredCols'] = []
  // The best-ranked column supplies a field (the live dates before the plan); on a tie, the leftmost.
  const best = new Map<Field, number>()
  titles.forEach((t, i) => { if (t.field && (!best.has(t.field) || t.rank < titles[best.get(t.field)!].rank)) best.set(t.field, i) })
  titles.forEach((t, i) => {
    if (!t.label) return
    if (!t.field) { unrecognized.push(t.label); ignoredCols.push({ label: t.label, col: i, duplicate: false }) }
    else if (best.get(t.field) !== i) { duplicates.push(t.label); ignoredCols.push({ label: t.label, col: i, duplicate: true }) }
    else fields.set(t.field, i)
  })
  return { row, top, fields, unrecognized, duplicates, ignoredCols, combined }
}

/** Titles that appear under a group title such as "Baseline" or "Current". */
const SUB_FIELDS = new Set<Field>(['start', 'finish', 'duration', 'remaining', 'pct', 'totalFloat', 'freeFloat'])
/** The titles of an earlier issue of the schedule: their dates are used only when nothing else gives any. */
const EARLIER = /\b(previous|prev|prior|last|old|superseded)\b/i
type GroupKind = 'baseline' | 'actual' | 'late' | 'current' | 'plan'
function groupKind(t: string): GroupKind | null {
  if (/\b(baselines?|bl\d*|target|original|contract)\b/i.test(t)) return 'baseline'
  if (/\bactuals?\b/i.test(t)) return 'actual'
  if (/\blate(st dates)?\b/i.test(t)) return 'late'
  if (EARLIER.test(t)) return 'plan'
  if (/\b(current|new|now|forecast(ed)?|revised|latest|updated?|projected|expected|this (month|update|period|week|submission|submittal|report|revision|issue|schedule))\b/i.test(t)) return 'current'
  if (/\b(plan(ned)?|scheduled?|early|dates)\b/i.test(t)) return 'plan'
  return null
}

/**
 * A header on two rows: group titles ("Baseline", "Current") above their own Start/Finish titles. Excel repeats a
 * merged title in every cell it covers; CSV and Word leave the covered cells blank, so the last title is carried
 * right over blank cells that have a title below. Null when the two rows are not such a pair: a sheet title
 * ("Riverside Tower - Baseline Schedule") above the table groups nothing, so the group titles must tell apart two
 * Start or two Finish columns, and a title that also stands over the ID or the name is not a group.
 */
function combineRows(grid: Cell[][], top: number): HeaderInfo | null {
  const a = grid[top], b = grid[top + 1]
  if (!a || !b) return null
  const width = Math.max(a.length, b.length)
  const titles: { label: string; field: Field | null; rank: number; group?: string }[] = []
  const combined: string[] = []
  const overKey = new Set(Array.from(b, (c, i) => { const f = matchHeader(cellText(c)); return f === 'code' || f === 'name' ? cellText(a[i]) : '' }))
  const under: Record<'start' | 'finish', Set<string>> = { start: new Set(), finish: new Set() }
  let group = '', groups = 0
  for (let c = 0; c < width; c++) {
    const t = cellText(a[c]), s = cellText(b[c])
    const sub = s ? matchHeader(s) : null
    if (t && t !== s) group = t.length <= 40 && !overKey.has(t) ? t : ''
    else if (t === s || !s) group = ''
    const isSub = !!group && !!sub && SUB_FIELDS.has(sub) && matchHeader(group) === null
    if (!isSub) {
      if (!t) group = ''
      // A title of its own on one of the rows (or merged down over both).
      const own = s && (sub || !t) ? s : t
      const field = own ? matchHeader(own) : null
      if (field === 'start' || field === 'finish') under[field].add('')
      titles.push({ label: own, field, rank: 1 })
      continue
    }
    if (sub === 'start' || sub === 'finish') under[sub].add(group.toLowerCase())
    const kind = groupKind(group)
    const label = `${group} ${s}`
    const direct = matchHeader(label)
    const field: Field | null = direct ?? (
      kind === 'baseline' ? (sub === 'start' ? 'baselineStart' : sub === 'finish' ? 'baselineFinish' : sub === 'duration' ? 'baselineDuration' : null)
        : kind === 'actual' ? (sub === 'start' ? 'actualStart' : sub === 'finish' ? 'actualFinish' : sub === 'pct' ? 'pct' : null)
          : kind === 'late' ? (sub === 'start' ? 'lateStart' : sub === 'finish' ? 'lateFinish' : null)
            : sub)
    titles.push({ label, field, group, rank: EARLIER.test(group) ? 4 : kind === 'current' ? 0 : kind === 'plan' ? 2 : kind ? 1 : 3 })
    if (field) { groups++; combined.push(label) }
  }
  if (groups < 2 || (under.start.size < 2 && under.finish.size < 2)) return null
  const header = mapTitles(titles, top + 1, top, combined)
  const ties = new Map<string, Set<string>>()
  for (const f of ['start', 'finish'] as const) {
    const used = header.fields.has(f) ? titles[header.fields.get(f)!] : undefined
    if (!used?.group) continue
    for (const t of titles) if (t.field === f && t.group && t.group !== used.group && t.rank === used.rank) (ties.get(used.group) ?? ties.set(used.group, new Set()).get(used.group)!).add(t.group)
  }
  if (ties.size) header.ties = [...ties].map(([used, ignored]) => ({ used, ignored: [...ignored] }))
  return header
}

export function detectHeader(grid: Cell[][]): HeaderInfo | null {
  let best: HeaderInfo | null = null
  let bestScore = 0
  const named = (h: HeaderInfo) => h.fields.has('name') || h.fields.has('code')
  for (let r = 0; r < Math.min(HEADER_ROWS, grid.length); r++) {
    const h = mapTitles(Array.from(grid[r], c => { const label = cellText(c); return { label, field: label ? matchHeader(label) : null, rank: 1 } }), r, r, [])
    const score = h.fields.size
    // P6 exports put field names (task_code, ...) in row 1 and column titles (Activity ID, ...) in
    // row 2: on a tie the title row directly below wins (its units, e.g. "Original Duration(d)", apply).
    const better = score > bestScore || (!!best && r === best.row + 1 && score === bestScore)
    if (better && score >= 2 && named(h)) { best = h; bestScore = score }
  }
  // The row found may be either half of a two-row header.
  const at = best?.row
  for (const top of at === undefined ? Array.from({ length: Math.min(HEADER_ROWS, grid.length) }, (_, i) => i) : [at, at - 1]) {
    const two = top >= 0 ? combineRows(grid, top) : null
    if (!two || !named(two) || two.fields.size < bestScore) continue
    // On a tie, two rows must not lose the live dates that one row gives.
    if (two.fields.size === bestScore && (['start', 'finish'] as Field[]).some(f => best?.fields.has(f) && !two.fields.has(f))) continue
    best = two
    break
  }
  if (best && !best.fields.has('duration') && best.fields.has('baselineDuration')) {
    best.fields.set('duration', best.fields.get('baselineDuration')!)
    best.fields.delete('baselineDuration')
    best.baselineAsDuration = true
  }
  return best
}

/** Columns only MS Project writes: its outline, its scheduling mode, its own IDs. */
const MSP_TITLES = new Set(['taskmode', 'outlinenumber', 'uniqueid', 'resourcenames', 'resourceinitials', 'indicators'])
/** MS Project's own cell formats: "5 days", "2 wks?", "3 ehrs" and "Mon 3/2/26". */
const MSP_DURATION = /^\d+([.,]\d+)?\s+e?(mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mons?|months?)\??$/i
const MSP_DATE = /^(mon|tue|wed|thu|fri|sat|sun)\s+\S/i
/** Its default table without the ID column: "Task Name", with durations and dates all as MS Project writes them. */
export const inMsProjectFormat = (titles: string[], durations: string[], dates: string[]): boolean =>
  titles.some(t => normHeader(t) === 'taskname') && durations.length > 0 && durations.every(d => MSP_DURATION.test(d)) && dates.length > 0 && dates.every(d => MSP_DATE.test(d))
/** The sheet shows another sign of MS Project than its Active column: one of its columns, or rows numbered instead of coded. */
export const fromMsProject = (titles: string[], fields: Map<Field, number>, codes: string[]): boolean =>
  fields.has('outlineLevel') || fields.has('summary') || titles.some(t => MSP_TITLES.has(normHeader(t))) || (codes.length > 0 && codes.every(c => /^\d+$/.test(c)))
