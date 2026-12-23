// Every Excel file RunF9 writes is saved here. ExcelJS writes two things Excel cannot open: the characters U+FFFE and
// U+FFFF, which XML forbids, and cells with more text than Excel allows.

import type ExcelJS from 'exceljs'

const MAX_CELL = 32767
const FORBIDDEN = /[\ufffe\uffff]/g
const clean = (s: string) => { const t = s.replace(FORBIDDEN, ''); return t.length > MAX_CELL ? `${t.slice(0, MAX_CELL - 1).replace(/[\ud800-\udbff]$/, '')}…` : t }

export async function workbookBytes(wb: ExcelJS.Workbook): Promise<Buffer> {
  wb.eachSheet(ws => ws.eachRow(row => row.eachCell(cell => {
    const v = cell.value
    if (typeof v === 'string') { const t = clean(v); if (t !== v) cell.value = t }
    else if (v && typeof v === 'object' && 'richText' in v) for (const r of v.richText) r.text = clean(r.text)
  })))
  return Buffer.from(await wb.xlsx.writeBuffer())
}
