import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { attachment, fileNameOf } from './content-disposition'
import { inlineRuns, plain } from './export/doc/blocks'
import { workbookBytes } from './export/workbook'
import { parseStorable } from './server/read-json'

describe('download names', () => {
  it('keep every character, in a header that can be sent', () => {
    for (const name of ['plain.xer', 'Baseline – Rev 2.xer', 'Harbor “Tower”.xer', '工程.xer', 'Zürich é.xer', `O'Brien (final) 100% "A"\\B*.xer`, 'Plan 😀.xer']) {
      const header = attachment(name)
      expect(() => new Headers({ 'Content-Disposition': header })).not.toThrow()
      expect(header).toMatch(/^[\x20-\x7e]+$/)
      expect(fileNameOf(header)).toBe(name)
    }
    expect(attachment('a b.xer')).toBe('attachment; filename="a b.xer"')
    expect(attachment('Rev – 2.xer')).toBe("attachment; filename=\"Rev _ 2.xer\"; filename*=UTF-8''Rev%20%E2%80%93%202.xer")
  })
  it('cannot add a header, and half a character does not stop the download', () => {
    expect(attachment('a\r\nSet-Cookie: x.xer')).toBe('attachment; filename="a__Set-Cookie: x.xer"')
    expect(fileNameOf(attachment('a\ud83d.xer'))).toBe('a\ufffd.xer')
    expect(fileNameOf(null)).toBeNull()
  })
})

it('a workbook opens again whatever its cells hold', async () => {
  const wb = new ExcelJS.Workbook()
  wb.addWorksheet('S').addRow(['Dig\ufffe pit\uffff', 'x'.repeat(40_000), 7])
  const back = new ExcelJS.Workbook()
  await back.xlsx.load(await workbookBytes(wb) as unknown as ArrayBuffer)
  const row = back.getWorksheet('S')!.getRow(1)
  expect([row.getCell(1).value, String(row.getCell(2).value).length, row.getCell(3).value]).toEqual(['Dig pit', 32767, 7])
})

it('text sent to RunF9 loses only what cannot be stored', () => {
  expect(parseStorable('{"a":"x\\u0000y\\ufffe \\ud83d\\ude00 \\ud83d","b":[1,"\uffffz"]}')).toEqual({ a: 'xy 😀 ', b: [1, 'z'] })
  expect(() => parseStorable('')).toThrow()
})

it('a report links to RunF9 only; an address in a name prints as it was written', () => {
  for (const name of ['[click](https://evil.example/a"b<c)', '<https://evil.example/x>', '![x](http://evil.example/p.png)', '[x](https://hoshmand.ai.evil.example/)', '[x](https://hoshmand.ai@evil.example/)']) {
    const runs = inlineRuns(name)
    expect(runs.some(r => r.link), name).toBe(false)
    expect(plain(runs)).toContain('evil.example')
  }
  expect(inlineRuns('see [the guide](https://runf9.hoshmand.ai/guide)')[1]).toMatchObject({ text: 'the guide', link: 'https://runf9.hoshmand.ai/guide' })
})
