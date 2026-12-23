// Which rows of a schedule sheet are work, and which are headings above it. MS Project and P6 write their
// summary rows and WBS bands with rolled-up durations and dates, so they look like activities; imported as work
// they double-count durations and become the critical path. Inactive MS Project tasks are found here too.

import { cellText, parseDurationDays, type Cell } from './field-values'
import type { Field } from './sheet-header'

export interface SheetRow {
  row: Cell[]
  /** 1-based row of the worksheet */
  rowNum: number
  /** 1-based position in the table: the row number MS Project logic refers to when the sheet has no ID column */
  n: number
  code: string
  name: string
  kind: 'work' | 'summary' | 'inactive' | 'band'
  /** WBS taken from the summaries or bands above the row ('' when there are none) */
  group: string
  /** Summary rows above this one, outermost first (only with a trusted outline) */
  parents: SheetRow[]
  /** The WBS code leads the codes of other rows and the duration is blank, but nothing proves the row a heading */
  leads?: boolean
}

export interface RowReader {
  has(f: Field): boolean
  text(row: Cell[], f: Field): string
  date(row: Cell[], f: Field): string | null
  /** The cell holds something, readable as a date or not */
  filled(row: Cell[], f: Field): boolean
  raw(row: Cell[], f: Field): Cell
  /** The row's text is bold (Excel only) */
  bold(row: Cell[]): boolean
}

export interface RowArrangement {
  /** Outline levels are present but out of order: the sheet was sorted or filtered, so summaries cannot be told from them */
  outlineBroken: boolean
  /** Bands told apart only by their missing name or ID and their rolled-up values (a guess to report) */
  guessedBands: SheetRow[]
  /** Rows with deeper rows below them that were kept as work: no dates show a roll-up, and they have a duration and logic of their own */
  unprovenSummaries: SheetRow[]
}

const NO = /^(n|no|false|0|inactive)$/i
const YES = /^(y|yes|true|1|x)$/i
/** "A1050" → "A9999": activity IDs of one schedule share a few shapes, band titles do not. */
const shape = (s: string) => s.replace(/[a-z]/gi, 'A').replace(/\d/g, '9')
const indentOf = (v: Cell) => (typeof v === 'string' ? (/^[\s\u00a0]*/.exec(v)![0].replace(/\t/g, '    ').length) : 0)

/** Sets `kind`, `group` and `parents` on every row, in place. */
export function arrangeRows(rows: SheetRow[], r: RowReader): RowArrangement {
  const out: RowArrangement = { outlineBroken: false, guessedBands: [], unprovenSummaries: [] }
  const blankWork = (x: SheetRow) => r.text(x.row, 'duration') === '' && !r.filled(x.row, 'start') && !r.filled(x.row, 'finish')
  const inactive = (x: SheetRow) => r.has('active') && NO.test(r.text(x.row, 'active'))

  /* ── outline (MS Project) ── */
  const levels = r.has('outlineLevel') ? rows.map(x => { const t = r.text(x.row, 'outlineLevel'); return /^\d{1,2}$/.test(t) ? +t : null }) : []
  const outlined = levels.length > 0 && levels.filter(l => l !== null).length >= rows.length * 0.8
  const flagged = rows.map(x => r.has('summary') && YES.test(r.text(x.row, 'summary')))
  let summaries: Set<SheetRow> | null = null
  if (outlined || flagged.some(Boolean)) {
    const deeper = rows.map((_, i) => outlined && i + 1 < rows.length && levels[i] !== null && levels[i + 1] !== null && levels[i + 1]! > levels[i]!)
    const refs = references(rows, r)
    out.outlineBroken = outlined && outlineOutOfOrder(rows, levels, deeper, flagged, r, inactive)
    if (outlined && !out.outlineBroken) {
      out.unprovenSummaries = rows.filter((x, i) => deeper[i] && !flagged[i] && !(r.has('summary') && YES.test(r.text(x.row, 'summary')))
        && !r.filled(x.row, 'start') && !r.filled(x.row, 'finish') && r.text(x.row, 'duration') !== '' && (hasLogic(x, r) || refs.has(x.code.toLowerCase())))
    }
    const unproven = new Set(out.unprovenSummaries)
    summaries = new Set(rows.filter((x, i) => flagged[i] || (!out.outlineBroken && deeper[i] && !unproven.has(x))))
  }
  if (summaries && outlined && !out.outlineBroken) {
    const stack: { level: number; x: SheetRow; path: string }[] = []
    const counters: number[] = []
    rows.forEach((x, i) => {
      const level = levels[i] ?? (stack.length ? stack[stack.length - 1].level + 1 : 1)
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop()
      const off = inactive(x)
      if (summaries!.has(x)) {
        x.kind = 'summary'
        x.parents = stack.map(s => s.x)
        counters.length = stack.length + 1
        counters[stack.length] = (counters[stack.length] ?? 0) + 1
        // "1.2 Foundations": the outline code and the title, as the MS Project and P6 readers write a WBS path.
        const code = r.text(x.row, 'wbs').split(/\s/)[0] || counters.join('.')
        stack.push({ level, x, path: `${code} ${x.name || x.code}` })
        x.group = stack.length > 1 ? stack[stack.length - 2].path : ''
        return
      }
      x.group = stack.length ? stack[stack.length - 1].path : ''
      x.parents = stack.map(s => s.x)
      x.kind = off ? 'inactive' : r.has('duration') && blankWork(x) && !r.text(x.row, 'preds') && !r.text(x.row, 'succs') ? 'band' : 'work'
    })
    return out
  }

  /* ── outline numbers (hand-made "WBS | Task Name" sheets) ── */
  const headings = summaries ? new Map<SheetRow, string>() : codedHeadings(rows, r)
  const byNumber = new Map([...headings].map(([x, c]) => [c, x]))

  /* ── bands (P6 layouts, hand-made sheets) ── */
  const both = rows.filter(x => x.code && x.name).length
  const mostlyBoth = r.has('code') && r.has('name') && both >= 2 && both >= rows.length * 0.5
  const shapes = new Set(mostlyBoth ? rows.filter(x => x.code && x.name).map(x => shape(x.code)) : [])
  const refs = mostlyBoth ? references(rows, r) : new Set<string>()
  // A WBS code with its title, a blank duration and rolled-up dates (RunF9's own P6 layout, and P6 layouts that show
  // the code): the code leads other codes, or no row with a duration has a code like it.
  const durated = r.has('duration') ? rows.filter(x => x.code && r.text(x.row, 'duration') !== '') : []
  const workShapes = new Set(durated.map(x => shape(x.code)))
  const undurated = durated.length >= 2 ? rows.filter(x => !headings.has(x) && x.code && x.name && r.text(x.row, 'duration') === '' && !hasLogic(x, r) && r.text(x.row, 'type') === '' && !refs.has(x.code.toLowerCase())) : []
  const leads = new Map<string, number>()
  for (const x of undurated) for (const p of codesAbove(x.code)) leads.set(p, (leads.get(p) ?? 0) + 1)
  const coded = new Set(undurated.filter(x => leads.has(x.code) || !workShapes.has(shape(x.code))))
  const heading = rows.map(x => headings.has(x) || coded.has(x) || (mostlyBoth && (!x.code || !x.name)))
  const isBand = (x: SheetRow, i: number): 'plain' | 'coded' | 'guess' | null => {
    if (headings.has(x)) return null
    if (r.has('code') && !x.code && blankWork(x)) return 'plain'
    if (r.has('duration') && blankWork(x) && !hasLogic(x, r)) return 'plain'
    // One activity below is proof enough when the code belongs to the same tree as another band's.
    if (coded.has(x)) {
      const inTree = leads.has(x.code) || codesAbove(x.code).some(p => (leads.get(p) ?? 0) >= 2)
      return rollsUp(rows, i, r, heading, inTree) ? (inTree ? 'coded' : 'guess') : null
    }
    if (!mostlyBoth || (x.code && x.name)) return null
    // P6 prints a band's title in the first column (the activity ID) with the name left blank and the values rolled up.
    if (x.code && (shapes.has(shape(x.code)) || refs.has(x.code.toLowerCase()))) return null
    // Without any dates in the sheet, words among IDs that have none ("Harbor Tower") are a title.
    if (x.code && !r.has('start') && !r.has('finish')) return /[a-z]\s+[a-z]/i.test(x.code) && ![...shapes].some(s => /\s/.test(s)) && !hasLogic(x, r) ? 'guess' : null
    const indent = indentOf(labelCell(x)), next = rows[i + 1]
    return rollsUp(rows, i, r, heading, indent > 0 || (!!next && indentOf(labelCell(next)) > indent) || (boldIsRare && r.bold(x.row))) ? 'guess' : null
  }
  const labelCell = (x: SheetRow) => r.raw(x.row, x.code ? 'code' : 'name')
  const boldIsRare = rows.filter(x => r.bold(x.row)).length <= rows.length / 2
  const bands = rows.map(isBand)
  // Once one row that lacks its name or ID is proven a title, the others of its kind need only one activity below them;
  // kept as work, they would put the work after them under the title before.
  const kindOf = (x: SheetRow) => (x.code ? shape(x.code).replace(/A+/g, 'A').replace(/9+/g, '9') : '')
  const incomplete = (x: SheetRow) => mostlyBoth && !x.code !== !x.name
  const titled = new Set(rows.filter((x, i) => bands[i] === 'guess' && incomplete(x)).map(kindOf))
  rows.forEach((x, i) => {
    if (bands[i] || headings.has(x) || !incomplete(x) || !titled.has(kindOf(x)) || (x.code && (shapes.has(shape(x.code)) || refs.has(x.code.toLowerCase())))) return
    if (rollsUp(rows, i, r, heading, true)) bands[i] = 'guess'
  })
  const indents = rows.map((x, i) => (bands[i] ? indentOf(labelCell(x)) : 0))
  const nested = new Set(indents.filter((_, i) => bands[i])).size > 1
  const stack: { indent: number; path: string }[] = []
  const counters: number[] = []
  rows.forEach((x, i) => {
    if (bands[i]) {
      if (bands[i] === 'guess') out.guessedBands.push(x)
      x.kind = 'band'
      while (stack.length && stack[stack.length - 1].indent >= indents[i]) stack.pop()
      counters.length = stack.length + 1
      counters[stack.length] = (counters[stack.length] ?? 0) + 1
      const title = x.code && x.name ? `${x.code} ${x.name}` : x.name || x.code
      stack.push({ indent: indents[i], path: nested && !(x.code && x.name) ? `${counters.join('.')} ${title}` : title })
      return
    }
    x.group = stack.length ? stack[stack.length - 1].path : ''
    if (headings.size) placeUnderHeadings(x, byNumber, r)
    x.kind = summaries?.has(x) || headings.has(x) ? 'summary' : inactive(x) ? 'inactive' : 'work'
  })
  return out
}

/** No real WBS code is longer or deeper; a crafted one would make as many codes above it as it has levels, each as long as itself. */
const MAX_CODE = 120, MAX_LEVELS = 30
/** The outline number in a WBS cell: "1.2" of "1.2", "1.2." and "1.2.0"; '' when the cell holds something else. */
const outlineNumber = (t: string) => (t.length <= MAX_CODE && /^[A-Za-z]{0,3}\d*(\.\d+)*\.?$/.test(t) && /\d/.test(t) ? t.replace(/\.$/, '').replace(/(\.0+)+$/, '') : '')
/** "1", "1.2" for "1.2.3" */
const codesAbove = (code: string) => { const p = code.length > MAX_CODE ? [] : code.split('.'); return p.length > MAX_LEVELS ? [] : p.slice(1).map((_, i) => p.slice(0, i + 1).join('.')) }

/**
 * Headings of a sheet whose WBS column numbers its rows ("1 Site", "1.1 Clear", "1.2 Dig"), with their numbers: the
 * number leads those of other rows, the duration is blank and the dates are the earliest start and latest finish of the
 * work under it. Rows with everything but matching dates are marked `leads`. In a P6 sheet the WBS cell is the group
 * an activity belongs to, the same on many rows, and says nothing about headings.
 */
function codedHeadings(rows: SheetRow[], r: RowReader): Map<SheetRow, string> {
  const out = new Map<SheetRow, string>()
  if (!r.has('wbs') || !(r.has('duration') || r.has('start') || r.has('finish'))) return out
  const code = new Map<SheetRow, string>()
  for (const x of rows) { const c = outlineNumber(r.text(x.row, 'wbs')); if (c) code.set(x, c) }
  const used = new Map<string, number>()
  for (const c of code.values()) used.set(c, (used.get(c) ?? 0) + 1)
  if (code.size < 2 || used.size < code.size * 0.8) return out
  const above = new Set([...code.values()].flatMap(codesAbove))
  const open = new Set(rows.filter(x => x.name && above.has(code.get(x) ?? '') && used.get(code.get(x)!) === 1
    && r.text(x.row, 'duration') === '' && r.text(x.row, 'type') === '' && !YES.test(r.text(x.row, 'milestone'))))
  if (!open.size) return out
  const span = new Map<string, { s: string; f: string }>()
  for (const x of rows) {
    if (open.has(x) || !code.has(x)) continue
    const s = r.date(x.row, 'start') ?? r.date(x.row, 'finish'), f = r.date(x.row, 'finish') ?? s
    if (!s || !f) continue
    for (const c of codesAbove(code.get(x)!)) {
      const have = span.get(c)
      if (!have) span.set(c, { s, f })
      else { if (s < have.s) have.s = s; if (f > have.f) have.f = f }
    }
  }
  for (const x of open) {
    const c = code.get(x)!, s = r.date(x.row, 'start'), f = r.date(x.row, 'finish'), below = span.get(c)
    const undated = !r.filled(x.row, 'start') && !r.filled(x.row, 'finish')
    if (undated || (below && (s || f) && (!s || s === below.s) && (!f || f === below.f))) out.set(x, c)
    else x.leads = true
  }
  return out
}

/** Puts a row under the headings whose numbers lead its own. */
function placeUnderHeadings(x: SheetRow, headings: Map<string, SheetRow>, r: RowReader) {
  const above = codesAbove(outlineNumber(r.text(x.row, 'wbs'))).filter(c => headings.has(c))
  if (!above.length) return
  x.parents = above.map(c => headings.get(c)!)
  const nearest = above[above.length - 1]
  x.group = `${nearest} ${headings.get(nearest)!.name}`
}

/** True when the outline levels cannot come from an unsorted, unfiltered export. */
function outlineOutOfOrder(rows: SheetRow[], levels: (number | null)[], deeper: boolean[], flagged: boolean[], r: RowReader, inactive: (x: SheetRow) => boolean): boolean {
  for (let i = 1; i < levels.length; i++) if (levels[i] !== null && levels[i - 1] !== null && levels[i]! > levels[i - 1]! + 1) return true
  // MS Project numbers its rows in order.
  const ids = rows.map(x => (/^\d+$/.test(x.code) ? +x.code : null))
  if (ids.every(n => n !== null) && ids.some((n, i) => i > 0 && n! <= ids[i - 1]!)) return true
  // A Summary column that says No where the levels say Yes.
  if (r.has('summary') && deeper.some((d, i) => d && !flagged[i] && NO.test(r.text(rows[i].row, 'summary')))) return true
  // A summary spans all the work under it, and lasts at least as long as each part; one that does not shows that the
  // levels are not an outline. Inactive tasks are not rolled up.
  const above: { i: number; s: string | null; f: string | null; days: number | null }[] = []
  for (let i = 0; i < rows.length; i++) {
    const level = levels[i]
    if (level === null) continue
    while (above.length && levels[above[above.length - 1].i]! >= level) above.pop()
    if (inactive(rows[i])) continue
    const s = r.date(rows[i].row, 'start'), f = r.date(rows[i].row, 'finish'), days = parseDurationDays(r.text(rows[i].row, 'duration'))
    for (const p of above) {
      if (flagged[p.i]) continue
      if (p.s && p.f ? (s && s < p.s) || (f && f > p.f) : days !== null && p.days !== null && days > p.days * 1.5 && !s && !f) return true
    }
    if (deeper[i]) above.push({ i, s, f, days })
  }
  return false
}

const LOGIC = ['preds', 'succs', 'predDetails', 'succDetails'] as const
const hasLogic = (x: SheetRow, r: RowReader) => LOGIC.some(f => r.text(x.row, f) !== '')

/** Every word of the logic columns that may be an activity ID, in lower case. */
function references(rows: SheetRow[], r: RowReader): Set<string> {
  const refs = new Set<string>()
  for (const x of rows) for (const f of LOGIC) for (const t of r.text(x.row, f).split(/[^A-Za-z0-9._-]+/)) if (t) { refs.add(t.toLowerCase()); refs.add(t.toLowerCase().replace(/(fs|ss|ff|sf)$/, '')) }
  return refs
}

/**
 * A row whose dates are exactly the earliest start and latest finish of the activities below it. Two activities with
 * different dates are needed: a single one, or several on the same days, matches by chance unless there is another
 * sign that the row is a title.
 */
function rollsUp(rows: SheetRow[], i: number, r: RowReader, heading: boolean[], otherSign: boolean): boolean {
  const s = r.date(rows[i].row, 'start'), f = r.date(rows[i].row, 'finish')
  if (!s || !f) return false
  let min = '', max = ''
  const spans = new Set<string>()
  for (let j = i + 1; j < Math.min(rows.length, i + 2000); j++) {
    if (heading[j]) continue
    const a = r.date(rows[j].row, 'start') ?? r.date(rows[j].row, 'finish'), b = r.date(rows[j].row, 'finish') ?? a
    if (!a || !b) continue
    if (a < s || b > f) break
    spans.add(`${a} ${b}`)
    if (!min || a < min) min = a
    if (b > max) max = b
    if ((spans.size >= 2 || otherSign) && min === s && max === f) return true
  }
  return false
}

/** The cell of a Summary column reads yes/no (in some sheets "Summary" is the task's title instead). */
export const isYesNo = (v: Cell) => { const t = cellText(v); return !t || YES.test(t) || NO.test(t) }
