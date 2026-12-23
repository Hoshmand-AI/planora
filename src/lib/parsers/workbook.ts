// Opens an uploaded .xlsx for the schedule and cost readers. Only the parts they read are unpacked, and each is
// measured as it comes out: a small file can claim any size and unpack to gigabytes. ExcelJS walks every cell of a
// merge, a data validation, a named range or a column span, and one of a few characters can cover a billion cells,
// so it is given the merges that lie in the part of the sheet that is read, and none of the others.

import type ExcelJS from 'exceljs'
import { zipFiles } from '@/lib/export/zip'
import { unpackZip, zipEntries, ZipTooLarge } from './zip-directory'
import { withoutXmlBlocks, xmlBlocks } from './xml-blocks'

/** Rows and columns read from one worksheet; anything beyond is reported, never dropped silently. */
export const MAX_SHEET_ROWS = 50000
export const MAX_SHEET_COLS = 200
/** Unpacked size of the parts of a workbook that are read above which it is refused (no real schedule comes close). */
export const MAX_WORKBOOK_XML_BYTES = 200 * 1024 * 1024
const MAX_MERGES = 5000, MAX_MERGED_CELLS = 1_000_000

const READ = /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/i

/** Unpacked size of the parts that are read, as the ZIP directory states it; null when the directory cannot be read. */
export function workbookXmlBytes(buffer: Buffer): number | null {
  // 0xFFFFFFFF marks a ZIP64 entry: over 4 GB, far beyond the limit.
  return zipEntries(buffer)?.reduce((total, e) => total + (READ.test(e.name) ? (e.size === 0xffffffff ? Number.MAX_SAFE_INTEGER / 4 : e.size) : 0), 0) ?? null
}

const mb = (bytes: number) => Math.ceil(bytes / (1024 * 1024)).toLocaleString('en-US')
const tooLarge = (size: string) => new Error(`This workbook is too large to import: its sheets unpack to ${size} MB (the limit is ${mb(MAX_WORKBOOK_XML_BYTES)} MB). Delete unused rows, columns and sheets, or export only the schedule table, and upload again.`)
// The ZIP reader's own message is about archives and means nothing to a scheduler.
const damaged = () => new Error('This Excel workbook could not be opened. It may be damaged or only partly downloaded. Open it in Excel, save it again as .xlsx and upload that copy.')

const column = (letters: string) => { let n = 0; for (const c of letters) n = n * 26 + c.charCodeAt(0) - 64; return n }
const letters = (n: number): string => (n > 26 ? letters(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26))

/** A worksheet with its merges cut to the rows and columns that are read. */
function readableMerges(xml: string): string {
  const kept: string[] = []
  let cells = 0
  for (const block of xmlBlocks(xml, 'mergeCells')) for (const [, c1, r1, c2, r2] of block.matchAll(/\sref=["']([A-Z]{1,3})(\d{1,7}):([A-Z]{1,3})(\d{1,7})["']/g)) {
    const left = column(c1), top = +r1, right = Math.min(column(c2), MAX_SHEET_COLS), bottom = Math.min(+r2, MAX_SHEET_ROWS)
    if (!top || right < left || bottom < top) continue
    cells += (right - left + 1) * (bottom - top + 1)
    kept.push(`<mergeCell ref="${c1}${top}:${letters(right)}${bottom}"/>`)
    if (kept.length > MAX_MERGES || cells > MAX_MERGED_CELLS) throw new Error('This workbook merges too many cells to import. Unmerge the cells of the schedule table and upload it again.')
  }
  const rest = withoutXmlBlocks(xml, ['mergeCells']).replace(/<mergeCells(?:\s[^<>]*)?\/>/g, '')
  if (rest.includes('<mergeCell')) throw damaged()
  const at = rest.indexOf('</sheetData>') + 12
  return kept.length && at >= 12 ? `${rest.slice(0, at)}<mergeCells>${kept.join('')}</mergeCells>${rest.slice(at)}` : rest
}

/** The workbook, or an error in words for the scheduler. */
export async function openWorkbook(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const stated = workbookXmlBytes(buffer)
  if (stated !== null && stated > MAX_WORKBOOK_XML_BYTES) throw tooLarge(`about ${mb(stated)}`)
  let parts: Map<string, Buffer> | null
  try { parts = unpackZip(buffer, name => READ.test(name), MAX_WORKBOOK_XML_BYTES) } catch (err) {
    if (err instanceof ZipTooLarge) throw tooLarge(`more than ${mb(MAX_WORKBOOK_XML_BYTES)}`)
    throw err
  }
  if (!parts?.size) throw damaged()
  const entries = [...parts].map(([name, data]) => {
    if (data.includes('<mergeCell')) return { name, data: readableMerges(data.toString('utf8')) }
    if (!data.includes('<definedName')) return { name, data }
    const rest = withoutXmlBlocks(data.toString('utf8'), ['definedNames'])
    if (rest.includes('<definedName ')) throw damaged()
    return { name, data: rest }
  })
  const wb = new (await import('exceljs')).default.Workbook()
  try {
    await wb.xlsx.load(zipFiles(entries, 0) as unknown as ArrayBuffer, {
      ignoreNodes: ['cols', 'dataValidations', 'conditionalFormatting', 'hyperlinks', 'tableParts', 'drawing', 'picture', 'legacyDrawing', 'rowBreaks', 'extLst', 'sheetPr', 'headerFooter', 'pageSetup', 'pageMargins', 'printOptions', 'autoFilter'],
    })
  } catch { throw damaged() }
  return wb
}

/** The cells of a worksheet that are read, row by row. Looking at a cell that is not there does not make one. */
export function* sheetRows(ws: ExcelJS.Worksheet): Generator<{ r: number; cells: (ExcelJS.Cell | undefined)[] }> {
  const rows = Math.min(ws.rowCount, MAX_SHEET_ROWS), cols = Math.min(ws.columnCount, MAX_SHEET_COLS)
  for (let r = 1; r <= rows; r++) {
    const row = ws.findRow(r)
    yield { r, cells: Array.from({ length: cols }, (_, i) => row?.findCell(i + 1)) }
  }
}
