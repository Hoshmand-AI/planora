// Which rows of a schedule sheet are work, and which are headings above it. MS Project and P6 write their
// summary rows and WBS bands with rolled-up durations and dates, so they look like activities; imported as work
// they double-count durations and become the critical path. Inactive MS Project tasks are found here too.

import { cellText, type Cell } from './field-values'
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
}

export interface RowReader {
  has(f: Field): boolean
  text(row: Cell[], f: Field): string
  date(row: Cell[], f: Field): string | null
  /** The cell holds something, readable as a date or not */
  filled(row: Cell[], f: Field): boolean
  raw(row: Cell[], f: Field): Cell
}

export interface RowArrangement {
  /** Outline levels are present but out of order: the sheet was sorted or filtered, so summaries cannot be told from them */
  outlineBroken: boolean
  /** Bands told apart only by their missing name or ID and their rolled-up values (a guess to report) */
  guessedBands: SheetRow[]
}

const NO = /^(n|no|false|0|inactive)$/i
const YES = /^(y|yes|true|1|x)$/i
/** "A1050" → "A9999": activity IDs of one schedule share a few shapes, band titles do not. */
const shape = (s: string) => s.replace(/[a-z]/gi, 'A').replace(/\d/g, '9')
const indentOf = (v: Cell) => (typeof v === 'string' ? (/^[\s\u00a0]*/.exec(v)![0].replace(/\t/g, '    ').length) : 0)

/** Sets `kind`, `group` and `parents` on every row, in place. */
export function arrangeRows(rows: SheetRow[], r: RowReader): RowArrangement {
  const out: RowArrangement = { outlineBroken: false, guessedBands: [] }
  const blankWork = (x: SheetRow) => r.text(x.row, 'duration') === '' && !r.filled(x.row, 'start') && !r.filled(x.row, 'finish')
  const inactive = (x: SheetRow) => r.has('active') && NO.test(r.text(x.row, 'active'))

  /* ── outline (MS Project) ── */
  const levels = r.has('outlineLevel') ? rows.map(x => { const t = r.text(x.row, 'outlineLevel'); return /^\d{1,2}$/.test(t) ? +t : null }) : []
  const outlined = levels.length > 0 && levels.filter(l => l !== null).length >= rows.length * 0.8
  const flagged = rows.map(x => r.has('summary') && YES.test(r.text(x.row, 'summary')))
  let summaries: Set<SheetRow> | null = null
  if (outlined || flagged.some(Boolean)) {
    const deeper = rows.map((_, i) => outlined && i + 1 < rows.length && levels[i] !== null && levels[i + 1] !== null && levels[i + 1]! > levels[i]!)
    out.outlineBroken = outlined && outlineOutOfOrder(rows, levels, deeper, flagged, r)
    summaries = new Set(rows.filter((_, i) => flagged[i] || (!out.outlineBroken && deeper[i])))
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

  /* ── bands (P6 layouts, hand-made sheets) ── */
  const both = rows.filter(x => x.code && x.name).length
  const mostlyBoth = r.has('code') && r.has('name') && both >= 2 && both >= rows.length * 0.5
  const shapes = new Set(mostlyBoth ? rows.filter(x => x.code && x.name).map(x => shape(x.code)) : [])
  const refs = new Set<string>()
  if (mostlyBoth) for (const x of rows) for (const f of ['preds', 'succs', 'predDetails', 'succDetails'] as const) for (const t of r.text(x.row, f).split(/[^A-Za-z0-9._-]+/)) if (t) { refs.add(t.toLowerCase()); refs.add(t.toLowerCase().replace(/(fs|ss|ff|sf)$/, '')) }
  const isBand = (x: SheetRow, i: number): 'plain' | 'guess' | null => {
    if (r.has('code') && !x.code && blankWork(x)) return 'plain'
    if (r.has('duration') && blankWork(x) && !r.text(x.row, 'preds') && !r.text(x.row, 'succs') && !r.text(x.row, 'predDetails') && !r.text(x.row, 'succDetails')) return 'plain'
    if (!mostlyBoth) return null
    // P6 prints a band's title in the first column (the activity ID) with the name left blank and the values rolled up.
    if (x.code && !x.name) return shapes.has(shape(x.code)) || refs.has(x.code.toLowerCase()) ? null : 'guess'
    if (!x.code && x.name) return rollsUp(rows, i, r) ? 'guess' : null
    return null
  }
  const bands = rows.map(isBand)
  const labelCell = (x: SheetRow) => r.raw(x.row, x.code ? 'code' : 'name')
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
      const title = x.name || x.code
      stack.push({ indent: indents[i], path: nested ? `${counters.join('.')} ${title}` : title })
      return
    }
    x.group = stack.length ? stack[stack.length - 1].path : ''
    x.kind = summaries?.has(x) ? 'summary' : inactive(x) ? 'inactive' : 'work'
  })
  return out
}

/** True when the outline levels cannot come from an unsorted, unfiltered export. */
function outlineOutOfOrder(rows: SheetRow[], levels: (number | null)[], deeper: boolean[], flagged: boolean[], r: RowReader): boolean {
  for (let i = 1; i < levels.length; i++) if (levels[i] !== null && levels[i - 1] !== null && levels[i]! > levels[i - 1]! + 1) return true
  // MS Project numbers its rows in order.
  const ids = rows.map(x => (/^\d+$/.test(x.code) ? +x.code : null))
  if (ids.every(n => n !== null) && ids.some((n, i) => i > 0 && n! <= ids[i - 1]!)) return true
  // A Summary column that says No where the levels say Yes.
  if (r.has('summary') && deeper.some((d, i) => d && !flagged[i] && NO.test(r.text(rows[i].row, 'summary')))) return true
  // A summary spans the work under it.
  let checked = 0, wrong = 0
  deeper.forEach((d, i) => {
    if (!d) return
    const s = r.date(rows[i].row, 'start'), f = r.date(rows[i].row, 'finish'), cs = r.date(rows[i + 1].row, 'start'), cf = r.date(rows[i + 1].row, 'finish')
    if (!s || !f || !cs || !cf) return
    checked++
    if (cs < s || cf > f) wrong++
  })
  return checked >= 2 && wrong > checked / 2
}

/** A row without an ID whose dates are exactly the earliest start and latest finish of the activities below it. */
function rollsUp(rows: SheetRow[], i: number, r: RowReader): boolean {
  const s = r.date(rows[i].row, 'start'), f = r.date(rows[i].row, 'finish')
  if (!s || !f) return false
  let min = '', max = '', count = 0
  for (let j = i + 1; j < Math.min(rows.length, i + 2000); j++) {
    if (!rows[j].code) { if (count === 1 && min === s && max === f) return true; continue }
    const a = r.date(rows[j].row, 'start') ?? r.date(rows[j].row, 'finish'), b = r.date(rows[j].row, 'finish') ?? a
    if (!a || !b) continue
    if (a < s || b > f) break
    count++
    if (!min || a < min) min = a
    if (b > max) max = b
    if (count >= 2 && min === s && max === f) return true
  }
  return count === 1 && min === s && max === f
}

/** The cell of a Summary column reads yes/no (in some sheets "Summary" is the task's title instead). */
export const isYesNo = (v: Cell) => { const t = cellText(v); return !t || YES.test(t) || NO.test(t) }
