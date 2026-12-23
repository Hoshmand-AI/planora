// Opens an uploaded .xlsx for the schedule and cost readers. A small file can claim any size, so nothing here may cost
// more than the workbook as a whole is allowed: the parts that are read are measured as they unpack, their cells are
// counted before ExcelJS makes an object of each, and the rows given to the readers are counted over all sheets.
// ExcelJS walks every cell of a merge, a data validation, a named range or a column span (and compares each merge with
// all others), so it is given none of them; the merges are applied here, row by row.

import type ExcelJS from 'exceljs'
import { zipFiles } from '@/lib/export/zip'
import { unpackZip, zipEntries, ZipTooLarge } from './zip-directory'
import { withoutXmlBlocks, xmlBlocks } from './xml-blocks'

/** Rows and columns read from one worksheet; anything beyond is reported, never dropped silently. */
export const MAX_SHEET_ROWS = 50000
export const MAX_SHEET_COLS = 200
/** Unpacked size of the parts of a workbook that are read above which it is refused (no real schedule comes close). */
export const MAX_WORKBOOK_XML_BYTES = 200 * 1024 * 1024
/** Cells in the parts that are read (blank ones with a format included), rows and shared texts. */
const MAX_FILE_CELLS = 5_000_000
/** Cells given to the readers over all sheets, gaps and merged cells included (50,000 rows of 160 columns). */
const MAX_READ_CELLS = 8_000_000
/** Elements of any kind in all parts, and in the cell formats, of which Excel allows 65,490. */
const MAX_ELEMENTS = 15_000_000, MAX_STYLE_ELEMENTS = 1_000_000
/** ExcelJS makes every column up to the widest cell of a sheet: this many over all sheets. */
const MAX_COLUMNS = 2_000_000

const READ = /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/i

/** Unpacked size of the parts that are read, as the ZIP directory states it; null when the directory cannot be read. */
export function workbookXmlBytes(buffer: Buffer): number | null {
  // 0xFFFFFFFF marks a ZIP64 entry: over 4 GB, far beyond the limit.
  return zipEntries(buffer)?.reduce((total, e) => total + (READ.test(e.name) ? (e.size === 0xffffffff ? Number.MAX_SAFE_INTEGER / 4 : e.size) : 0), 0) ?? null
}

const mb = (bytes: number) => Math.ceil(bytes / (1024 * 1024)).toLocaleString('en-US')
const tooLarge = (size: string) => new Error(`This workbook is too large to import: its sheets unpack to ${size} MB (the limit is ${mb(MAX_WORKBOOK_XML_BYTES)} MB). Delete unused rows, columns and sheets, or export only the schedule table, and upload again.`)
const tooManyCells = () => new Error('This workbook holds too many cells to import. Delete unused rows, columns and sheets, or export only the schedule table, and upload again.')
// The ZIP reader's own message is about archives and means nothing to a scheduler.
const damaged = () => new Error('This Excel workbook could not be opened. It may be damaged or only partly downloaded. Open it in Excel, save it again as .xlsx and upload that copy.')

const column = (letters: string) => { let n = 0; for (const c of letters) n = n * 26 + c.charCodeAt(0) - 64; return n }

interface Merge { left: number; top: number; right: number; bottom: number }

/** The merges of a worksheet, cut to the rows and columns that are read, from the top down. */
function mergesOf(xml: string): Merge[] {
  const merges: Merge[] = []
  for (const block of xmlBlocks(xml, 'mergeCells')) for (const [, c1, r1, c2, r2] of block.matchAll(/\sref=["']([A-Z]{1,3})(\d{1,7}):([A-Z]{1,3})(\d{1,7})["']/g)) {
    const left = column(c1), top = +r1, right = Math.min(column(c2), MAX_SHEET_COLS), bottom = Math.min(+r2, MAX_SHEET_ROWS)
    if (top && right >= left && bottom >= top) merges.push({ left, top, right, bottom })
  }
  return merges.sort((a, b) => a.top - b.top)
}

/** Refuses a workbook that would take ExcelJS too much time and memory. */
function countCells(parts: Map<string, Buffer>): void {
  let cells = 0, columns = 0, elements = 0
  for (const [name, data] of parts) {
    const before = elements
    for (let at = data.indexOf(60); at >= 0; at = data.indexOf(60, at + 1)) if (data[at + 1] !== 47) elements++ // "<" without "/"
    if (elements > MAX_ELEMENTS || (/styles\.xml$/i.test(name) && elements - before > MAX_STYLE_ELEMENTS)) throw tooManyCells()
    let widest = 0
    // A cell whose address is not where every program writes it may stand in any column.
    for (const [, cell, address] of data.toString('utf8').matchAll(/<(?:(c)(?:\s+r="([A-Z]{1,3})\d{1,7}")?|row|si)(?=[\s/>])/g)) {
      if (++cells > MAX_FILE_CELLS) throw tooManyCells()
      if (cell) widest = Math.max(widest, address ? column(address) : 16384)
    }
    if ((columns += widest) > MAX_COLUMNS) throw tooManyCells()
  }
}

const attribute = (tag: string, name: string) => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)); return m?.[1] ?? m?.[2] ?? '' }
const tags = (xml: string, name: string) => Array.from(xml.matchAll(new RegExp(`<${name}\\s(?:[^<>"']|"[^"<]*"|'[^'<]*')*>`, 'g')), m => m[0])

/** The list of worksheets, numbered from 1 in the order of `parts`: ExcelJS steps through every number up to the highest, and a file can say 4 billion. */
function listSheets(workbook: string, rels: string): { xml: string; parts: string[] } {
  const target = new Map(tags(rels, 'Relationship').map(t => [attribute(t, 'Id'), `xl/${attribute(t, 'Target').replace(/^(\s|\/xl\/)+/, '')}`]))
  const parts: string[] = [], listed = new Set<string>()
  const sheets = tags(workbook, 'sheet').flatMap(tag => {
    const part = target.get(attribute(tag, 'r:id'))
    if (!part || listed.has(part)) return []
    listed.add(part)
    return tag.replace(/\ssheetId\s*=\s*(?:"[^"]*"|'[^']*')/, '').replace(/\/?>$/, ` sheetId="${parts.push(part)}"/>`)
  })
  // Of the rest of the workbook part only the date system counts.
  return { xml: `<workbook>${tags(workbook, 'workbookPr')[0]?.replace(/\/?>$/, '/>') ?? ''}<sheets>${sheets.join('')}</sheets></workbook>`, parts }
}

export interface SheetRow<T> { r: number; /** Up to the last filled cell; a merged cell holds the value of its first one */ cells: T[]; bold: (i: number) => boolean; /** Cells the file has on this row, read or not */ width: number }
export interface ReadSheet { name: string; hidden: boolean; /** Number of the last row, read or not */ lastRow: number; /** The rows that are read; `convert` is asked once for each cell and once for each merge */ rows: <T>(convert: (v: ExcelJS.CellValue) => T, blank: T) => Generator<SheetRow<T>> }

/** The worksheets of a workbook, or an error in words for the scheduler. */
export async function openWorkbook(buffer: Buffer): Promise<ReadSheet[]> {
  const stated = workbookXmlBytes(buffer)
  if (stated !== null && stated > MAX_WORKBOOK_XML_BYTES) throw tooLarge(`about ${mb(stated)}`)
  let parts: Map<string, Buffer> | null
  try { parts = unpackZip(buffer, name => READ.test(name), MAX_WORKBOOK_XML_BYTES) } catch (err) {
    if (err instanceof ZipTooLarge) throw tooLarge(`more than ${mb(MAX_WORKBOOK_XML_BYTES)}`)
    throw err
  }
  const book = parts?.get('xl/workbook.xml'), rels = parts?.get('xl/_rels/workbook.xml.rels')
  if (!parts || !book || !rels) throw damaged()
  const list = listSheets(book.toString('utf8'), rels.toString('utf8'))
  const merges = new Map<string, Merge[]>()
  const isSheet = (name: string) => /^xl\/worksheets\//i.test(name)
  countCells(parts)
  const entries = Array.from(parts, ([name, data]) => {
    if (name === 'xl/workbook.xml') return { name, data: list.xml }
    if (!isSheet(name) || !data.includes('<mergeCell')) return { name, data }
    const xml = data.toString('utf8'), rest = withoutXmlBlocks(xml, ['mergeCells']).replace(/<mergeCells(?:\s[^<>]*)?\/>/g, '')
    if (rest.includes('<mergeCell')) throw damaged()
    merges.set(name, mergesOf(xml))
    return { name, data: rest }
  })
  const wb = new (await import('exceljs')).default.Workbook()
  try {
    await wb.xlsx.load(zipFiles(entries, 0) as unknown as ArrayBuffer, {
      ignoreNodes: ['cols', 'dataValidations', 'conditionalFormatting', 'hyperlinks', 'tableParts', 'drawing', 'picture', 'legacyDrawing', 'rowBreaks', 'extLst', 'sheetPr', 'headerFooter', 'pageSetup', 'pageMargins', 'printOptions', 'autoFilter'],
    })
  } catch { throw damaged() }
  const sheets: ReadSheet[] = [], budget = { left: MAX_READ_CELLS }
  wb.eachSheet(ws => {
    const own = merges.get(list.parts[ws.id - 1]) ?? []
    sheets.push({ name: ws.name, hidden: ws.state === 'hidden' || ws.state === 'veryHidden', lastRow: ws.rowCount, rows: (convert, blank) => sheetRows(ws, own, budget, convert, blank) })
  })
  return sheets
}

function* sheetRows<T>(ws: ExcelJS.Worksheet, merges: Merge[], budget: { left: number }, convert: (v: ExcelJS.CellValue) => T, blank: T): Generator<SheetRow<T>> {
  // For each column, the last merge that reached it: down to which row, and with what value (undefined when it has none).
  const until = new Array<number>(MAX_SHEET_COLS).fill(0), merged = new Array<{ value: T } | undefined>(MAX_SHEET_COLS)
  let last = Math.min(ws.rowCount, MAX_SHEET_ROWS), next = 0, reach = 0
  for (let r = 1; r <= last; r++) {
    const row = ws.findRow(r)
    for (; merges[next]?.top <= r; next++) {
      const { left, right, bottom } = merges[next], value = row?.findCell(left)?.value ?? null, shown = value === null ? undefined : { value: convert(value) }
      if (shown) { last = Math.max(last, bottom); reach = Math.max(reach, right) }
      for (let c = left - 1; c < right; c++) {
        if (until[c] >= r) throw damaged() // merges that overlap: Excel does not open such a file either
        until[c] = bottom
        merged[c] = shown
      }
    }
    const cells: T[] = []
    for (let c = 0, end = Math.min(MAX_SHEET_COLS, Math.max(reach, row?.cellCount ?? 0)); c < end; c++) {
      let cell: { value: T } | undefined
      if (until[c] >= r) cell = merged[c]
      else { const value = row?.findCell(c + 1)?.value ?? null; if (value !== null) cell = { value: convert(value) } }
      if (!cell) continue
      while (cells.length < c) cells.push(blank)
      cells.push(cell.value)
    }
    if ((budget.left -= cells.length + 1) < 0) throw tooManyCells()
    yield { r, cells, bold: i => !!(row?.findCell(i + 1) ?? row)?.font?.bold, width: row?.hasValues ? row.cellCount : 0 }
  }
}
