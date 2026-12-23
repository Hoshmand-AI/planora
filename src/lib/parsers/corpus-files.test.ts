// What a file really is, whatever its name says; empty and protected files; characters the database refuses; and
// Word / PowerPoint schedules spread over several tables.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import ExcelJS from 'exceljs'
import { parseScheduleFile } from './index'
import { joinContinuedTables, officeTables, parseOfficeDocument } from './office-parser'
import { costDataFromFile } from './costs'
import { zip } from './__fixtures__/zip'
import { decodeText, sniffFile } from './text-decode'

const parse = (name: string, data: Buffer | string) => parseScheduleFile(name, typeof data === 'string' ? Buffer.from(data) : data, 's')
const xer = readFileSync(path.join(__dirname, '__fixtures__', 'sample.xer'))
const CSV = 'ID,Name,Duration,Predecessors\nA1,Dig,5,\nA2,Pour,5,A1\n'
const OLE = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)])
const book = async () => { const wb = new ExcelJS.Workbook(); wb.addWorksheet('S').addRows([['ID', 'Name', 'Duration'], ['A1', 'Dig', 5]]); return Buffer.from(await wb.xlsx.writeBuffer()) }

describe('files that are not what they say', () => {
  it('an empty file is refused, whatever its type', async () => {
    for (const n of ['a.xer', 'a.xml', 'a.pmxml', 'a.csv', 'a.xlsx', 'a.xlsm', 'a.pdf', 'a.docx', 'a.pptx']) await expect(parse(n, Buffer.alloc(0)), n).rejects.toThrow(/is empty \(0 bytes\)/)
  })
  it('password-protected and old Office files say what to do', async () => {
    for (const n of ['a.xlsx', 'a.docx', 'a.pptx']) await expect(parse(n, OLE), n).rejects.toThrow(/password-protected or in an old format. Remove the password/)
    await expect(parse('a.csv', OLE)).rejects.toThrow(/named \.csv but is an old-format/)
  })
  it('a renamed file is named for what it is', async () => {
    const xlsx = await book()
    await expect(parse('a.csv', xlsx)).rejects.toThrow(/named \.csv but is an Excel workbook. Rename it to \.xlsx/)
    await expect(parse('a.xer', xlsx)).rejects.toThrow(/is an Excel workbook/)
    await expect(parse('a.xlsx', CSV)).rejects.toThrow(/not an Excel \.xlsx workbook: it holds plain text.*rename it to \.csv/)
    await expect(parse('a.docx', xlsx)).rejects.toThrow(/not a Word \.docx document: it is an Excel workbook/)
    await expect(parse('a.xml', '%PDF-1.7 x')).rejects.toThrow(/is a PDF/)
  })
  it('a damaged workbook gets a plain message, not the ZIP reader\'s', async () => {
    const cut = (await book()).subarray(0, 900)
    const err = await parse('a.xlsx', cut).catch(e => e as Error)
    expect((err as Error).message).toMatch(/could not be opened|not a/)
    expect((err as Error).message).not.toMatch(/zip|github/i)
  })
  it('an XER is read under any name', async () => {
    expect((await parse('plan.txt', xer)).sourceType).toBe('p6_xer')
    expect((await parse('plan.csv', xer)).activities.length).toBeGreaterThan(0)
  })
})

describe('files with no activities', () => {
  it('are refused for every format', async () => {
    await expect(parse('notes.xer', 'Dear all, please find attached')).rejects.toThrow(/not a P6 XER file/)
    await expect(parse('head.xer', 'ERMHDR\t19.12\t2026-03-02\r\n%T\tPROJECT\r\n%F\tproj_id\r\n%R\t1\r\n%E')).rejects.toThrow(/has no activities \(it holds PROJECT\)/)
    await expect(parse('head.csv', 'Activity ID,Activity Name,Duration\n')).rejects.toThrow(/No activities were found in this file/)
    await expect(parse('none.xml', '<Project xmlns="http://schemas.microsoft.com/project"><Name>x</Name><Tasks></Tasks></Project>')).rejects.toThrow(/No activities were found/)
  })
})

describe('text encodings', () => {
  it('UTF-16 with and without its mark, and Windows-1252, read the same; no NUL survives', async () => {
    const text = CSV.replace('Dig', 'Dig – “north”')
    const le = Buffer.from(text, 'utf16le')
    const be = Buffer.from(le).swap16()
    for (const data of [Buffer.from(text), Buffer.concat([Buffer.from([0xff, 0xfe]), le]), Buffer.concat([Buffer.from([0xfe, 0xff]), be]), le, be, Buffer.from(text.replace('–', '\x96').replace('“', '\x93').replace('”', '\x94'), 'latin1')]) {
      const p = await parse('t.csv', data)
      expect(p.activities.map(a => a.name)).toEqual(['Dig – “north”', 'Pour'])
      expect(p.relationships).toHaveLength(1)
    }
    expect(decodeText(Buffer.from('a\u0000b'))).toBe('ab')
    expect(sniffFile(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ERMHDR\t', 'utf16le')]))).toBe('xer')
  })
  it('characters PostgreSQL refuses are removed from every string of the result', async () => {
    const xml = '<Project xmlns="http://schemas.microsoft.com/project"><Name>x</Name><Tasks><Task><UID>1</UID><ID>1</ID><Name>Dig&#0;&#xD800; deep</Name><OutlineLevel>1</OutlineLevel><Duration>PT8H0M0S</Duration></Task></Tasks></Project>'
    const p = await parse('t.xml', xml)
    expect(p.activities[0].name).toBe('Dig deep')
    expect(JSON.stringify(p)).not.toMatch(/\\u0000|\\ud800/i)
  })
  it('the cost reader decodes a CSV as the importer does', async () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ID,Name,Duration,Budget\nA1,Dig,5,100\n', 'utf16le')])
    expect((await costDataFromFile('t.csv', le))?.bySource['A1'].budget).toBe(100)
  })
})

const cell = (ns: 'w' | 'a', c: string) => (ns === 'w' ? `<w:tc><w:p><w:r><w:t>${c}</w:t></w:r></w:p></w:tc>` : `<a:tc><a:txBody><a:p><a:r><a:t>${c}</a:t></a:r></a:p></a:txBody></a:tc>`)
const table = (ns: 'w' | 'a', rows: string[][]) => `<${ns}:tbl>${rows.map(r => `<${ns}:tr>${r.map(c => cell(ns, c)).join('')}</${ns}:tr>`).join('')}</${ns}:tbl>`
function docx(...tables: string[][][]) {
  return zip({ 'word/document.xml': `<w:document><w:body>${tables.map(t => table('w', t)).join('<w:p/>')}</w:body></w:document>` })
}
const HEAD = ['Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish']
const A = [HEAD, ['A1', 'Dig', '5', '03/02/2026', '03/06/2026'], ['A2', 'Pour', '5', '03/09/2026', '03/13/2026']]
const B = [['A3', 'Strip', '5', '03/16/2026', '03/20/2026'], ['A4', 'Backfill', '5', '03/23/2026', '03/27/2026']]
const read = async (data: Buffer) => parseOfficeDocument(data, 'S.docx', 's', 'docx')

describe('a Word schedule over several tables', () => {
  const all = ['A1', 'A2', 'A3', 'A4']
  it('joins titles that mean the same, in any column order, and rows without titles', async () => {
    const renamed = await read(docx(A, [['Activity ID', 'Activity Name', 'Duration', 'Start Date', 'Finish Date'], ...B]))
    expect(renamed.activities.map(a => a.activityId)).toEqual(all)
    expect(renamed.projectFinish).toBe('2026-03-27')
    const moved = await read(docx(A, [['Finish', 'Start', 'Activity Name', 'Activity ID', 'Duration', 'Predecessors'], ...B.map(r => [r[4], r[3], r[1], r[0], r[2], r[0] === 'A4' ? 'A3' : ''])]))
    expect(moved.activities.map(a => [a.activityId, a.name, a.earlyStart])).toEqual([['A1', 'Dig', '2026-03-02'], ['A2', 'Pour', '2026-03-09'], ['A3', 'Strip', '2026-03-16'], ['A4', 'Backfill', '2026-03-23']])
    expect(moved.relationships).toHaveLength(1)
    const bare = await read(docx(A, B))
    expect(bare.activities.map(a => a.activityId)).toEqual(all)
    const oneRow = await read(docx(A, [B[0]], [B[1]]))
    expect(oneRow.activities.map(a => a.activityId)).toEqual(all)
  })
  it('does not take in a legend or a sign-off table with the same number of columns', async () => {
    const p = await read(docx(A, [['Prepared by', 'Checked by', 'Approved by', 'Date', 'Rev'], ['PM', 'QA', 'Owner', '', '1']], [['Bar', 'Meaning', 'Colour', 'Used for', 'Note'], ['x', 'y', 'z', 'q', 'n']]))
    expect(p.activities.map(a => a.activityId)).toEqual(['A1', 'A2'])
    expect(p.warnings.join(' ')).not.toMatch(/NOT imported/)
  })
  it('says which table with activities was left out', async () => {
    const p = await read(docx([...A, ...B], [['Milestone', 'Description', 'Finish'], ['M1', 'Handover', '03/27/2026']]))
    expect(p.activities).toHaveLength(4)
    expect(p.warnings[1]).toMatch(/Another table in this Word document was NOT imported: 1 row starting "M1 \| Handover \| 03\/27\/2026"/)
    expect(p.exceptions!.records[0]).toMatchObject({ severity: 'loss', field: 'Tables not imported', count: 1 })
  })
  it('a look-ahead that repeats activities is not added twice', () => {
    const t = joinContinuedTables([A, [['Activity ID', 'Activity Name', 'Start Date', 'Finish Date'], ['A1', 'Dig', '03/02/2026', '03/06/2026']]])
    expect(t).toHaveLength(2)
    expect(t[0]).toHaveLength(3)
  })
  it('cost tables keep joining on their own titles', async () => {
    const data = docx([['Activity ID', 'Activity Name', 'Budget'], ['A1', 'Dig', '100']], A, [['Activity ID', 'Activity Name', 'Budget'], ['A2', 'Pour', '200']])
    expect(officeTables(data, 'docx')).toHaveLength(2)
    expect((await costDataFromFile('S.docx', data))?.bySource['A2'].budget).toBe(200)
  })
})

describe('a PowerPoint schedule over several slides', () => {
  it('joins a slide without titles', async () => {
    const p = await parse('deck.pptx', zip({ 'ppt/slides/slide1.xml': `<p:sld>${table('a', A)}</p:sld>`, 'ppt/slides/slide2.xml': `<p:sld>${table('a', B)}</p:sld>` }))
    expect(p.activities.map(a => a.activityId)).toEqual(['A1', 'A2', 'A3', 'A4'])
  })
})
