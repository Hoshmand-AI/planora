// Reads the tables of a P6 XER (%T table, %F field names, %R rows, %E end of file), with numbers in
// plain form whatever decimal symbol the P6 installation wrote them with.

export type XerRow = Record<string, string>

export interface XerFile {
  tables: Record<string, XerRow[]>
  /** The end marker (%E) was read; without it the file is usually cut off */
  ended: boolean
  /** Name of the last table that was started */
  lastTable: string | null
  /** The decimal symbol the file writes its numbers with */
  decimal: '.' | ','
}

/** An XER without its end marker: refused unless the caller allows it (ParseOptions.allowIncomplete). */
export class XerCutOffError extends Error {
  readonly code = 'xer_cut_off'
  constructor(readonly lastTable: string) {
    super(`This XER is cut off: the end marker (%E) is missing. The last table read was ${lastTable}. Export it from P6 again.`)
    this.name = 'XerCutOffError'
  }
}

/** Columns that hold a number (hours, units, costs, percentages); anything else keeps its text. */
const NUMBER_FIELD = /(_cnt|_qty|_cost|_pct|_per_hr|_rate|_wt|_number)$/
const PLAIN = /^[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/i

/**
 * A number as text in plain form ("12,5" → "12.5"). `symbols` are the file's own (its currency in
 * CURRTYPE); without them a single comma is a decimal comma. Text that is no number comes back unchanged.
 */
export function xerNumber(v: string, symbols: { decimal: string; group: string } | null): string {
  if (!v.includes(',')) return v
  const s = v.trim()
  if (symbols && symbols.group && symbols.group !== symbols.decimal) {
    const g = symbols.group.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), d = symbols.decimal === ',' ? ',' : '\\.'
    if (new RegExp(`^[-+]?\\d{1,3}(${g}\\d{3})+(${d}\\d+)?$`).test(s)) return s.split(symbols.group).join('').replace(symbols.decimal, '.')
  }
  return /^[-+]?\d*,\d+$/.test(s) ? s.replace(',', '.') : v
}
/** True when a number field's text cannot be read as a number. */
export const notANumber = (v: string | undefined): boolean => !!v && !PLAIN.test(v)

/** The symbols of the currency the file header names (ERMHDR, 9th field) in its CURRTYPE table. */
function symbolsOf(tables: Record<string, XerRow[]>, header: string[]): { decimal: string; group: string } | null {
  const rows = tables['CURRTYPE'] ?? []
  const c = rows.find(r => r['curr_short_name'] && r['curr_short_name'] === header[8]?.trim()) ?? (rows.length === 1 ? rows[0] : undefined)
  return c?.['decimal_symbol'] ? { decimal: c['decimal_symbol'], group: c['digit_group_symbol'] ?? '' } : null
}

export function readXer(content: string): XerFile {
  const tables: Record<string, XerRow[]> = {}
  let current = '', headers: string[] = [], header: string[] = [], ended = false, last: string | null = null
  /** Number cells written with a comma, to put in plain form once the file's symbols are known. */
  const commas: [XerRow, string][] = []
  for (const raw of content.replace(/^﻿/, '').split(/\r\n|\n|\r/)) {
    if (!raw.trim()) continue
    const cols = raw.split('\t')
    const tag = cols[0].trim()
    if (tag === '%T') {
      current = last = (cols[1] || '').trim()
      tables[current] = []
    } else if (tag === '%F') {
      headers = cols.slice(1).map(h => h.trim())
    } else if (tag === '%R') {
      const row: XerRow = {}
      headers.forEach((h, i) => {
        const v = row[h] = (cols[i + 1] ?? '').trim()
        if (v.includes(',') && NUMBER_FIELD.test(h)) commas.push([row, h])
      })
      tables[current]?.push(row)
    } else if (tag === '%E') ended = true
    else if (tag === 'ERMHDR') header = cols
  }
  let decimal: XerFile['decimal'] = '.'
  if (commas.length) {
    const symbols = symbolsOf(tables, header)
    for (const [row, f] of commas) {
      const plain = xerNumber(row[f], symbols)
      if (plain !== row[f] && /,\d*$/.test(row[f]) && plain === row[f].replace(/\./g, '').replace(',', '.')) decimal = ','
      row[f] = plain
    }
  }
  return { tables, ended, lastTable: last, decimal }
}
