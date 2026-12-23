import { beforeAll, describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { parseScheduleFile } from '@/lib/parsers'
import { zipFiles } from '@/lib/export/zip'
import { chunkDocument } from '@/lib/rag/chunk'
import { extractDocument } from '@/lib/rag/extract'
import { detectInjection } from '@/lib/rag/injection'
import { extractRequirements } from '@/lib/rag/requirements'
import { classifySchedule } from '@/lib/semantic/taxonomy'
import { costDataFromFile } from './costs'
import { parsePdfText } from './pdf-parser'
import { predCandidates } from './excel-parser'
import { unpackZip } from './zip-directory'
import { MAX_SHEET_ROWS } from './workbook'

// One Node thread serves everyone, so a small file that takes a reader a minute stops RunF9 for every organization.
// Each reader is fed long runs of what its patterns look for. The time of a good reader grows with the size (all of
// these take a fraction of a second); before they were fixed, the same inputs took from seconds to hours.

const LIMIT = 4000
const LONG = 400_000
const fill = (unit: string, length = LONG) => unit.repeat(Math.ceil(length / unit.length))
async function quick<T>(what: string, run: () => T | Promise<T>): Promise<T | Error> {
  const from = performance.now()
  let out: T | Error
  // Whether such a file is read or refused does not matter here, only that the answer comes.
  try { out = await run() } catch (err) { out = err as Error }
  expect(performance.now() - from, what).toBeLessThan(LIMIT)
  return out
}
const RUNS: [string, string][] = [
  ['spaces', `1${fill(' ')}x`], ['a date and spaces', `2026-01-01${fill(' ')}x`], ['digits', `${fill('7')}x`], ['outline number', `1${fill('.1')}`], ['zeros', `1${fill('.0')}1`],
  ['stars', `${fill('*')}x`], ['brackets', fill('([')], ['tags', fill('<a ')], ['link types', fill('1FS+ ')], ['tabs', `A${fill('\t')}x`],
]

describe('CSV', () => {
  const COLUMNS = ['Activity ID', 'Activity Name', 'WBS', 'Duration', 'Start', 'Finish', 'Predecessors', 'Total Float', 'Calendar', 'Resource', '% Complete', 'Budget']
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`
  const sheet = (column: string, value: string) => [COLUMNS, ['A1.1', 'Dig', '1.1', '', '2026-01-05', '2026-01-09'], ['A1.2', 'Pour', '1.2', '5', '2026-01-05', '2026-01-09'], ['A1.3', 'Cure', '1.3', '5', '2026-01-12', '2026-01-16']]
    .map((r, i) => COLUMNS.map((c, k) => q(i === 1 && c === column ? value : r[k] ?? '')).join(',')).join('\n')
  for (const column of COLUMNS) it(`a cell of 400 KB under ${column}`, async () => {
    for (const [name, value] of RUNS) {
      const file = Buffer.from(sheet(column, value))
      const read = await quick(`${column}: ${name}`, () => parseScheduleFile('a.csv', file, 's'))
      if (column === 'WBS' || column === 'Start') expect((read as { activities: unknown[] }).activities, `${column}: ${name}`).toHaveLength(3)
      await quick(`costs, ${column}: ${name}`, () => costDataFromFile('a.csv', file))
    }
  }, 60_000)
  it('a title of 400 KB', async () => {
    for (const [name, value] of RUNS) await quick(name, () => parseScheduleFile('a.csv', Buffer.from(`${q(value)}\n${sheet('Budget', '1').replace('"Total Float"', q(value))}`), 's'))
  }, 60_000)
  it('a date with a long remark is still read by its date', async () => {
    const p = await parseScheduleFile('a.csv', Buffer.from(sheet('Start', `2026-01-06 ${'as agreed with the owner '.repeat(20)}`)), 's')
    expect(p.activities[0].earlyStart).toBe('2026-01-06')
    const actual = await parseScheduleFile('a.csv', Buffer.from(sheet('Start', '06-Jan-26  A ')), 's')
    expect(actual.activities[0]).toMatchObject({ earlyStart: '2026-01-06', actualStart: '2026-01-06' })
  })
  it('a name no schedule has is cut, and said', async () => {
    const p = await parseScheduleFile('a.csv', Buffer.from(sheet('Activity Name', fill('Long '))), 's')
    expect(p.activities[0].name.length).toBeLessThanOrEqual(2001)
    expect(p.exceptions!.records).toContainEqual(expect.objectContaining({ field: 'Long names', count: 1, severity: 'loss' }))
    await quick('sorting it by trade', () => classifySchedule([{ name: p.activities[0].name }], null))
  })
  it('a predecessor of any length', () => quick('predCandidates', () => RUNS.forEach(([, v]) => predCandidates(v))))
})

describe('XML', () => {
  const p6 = (attrs: string, activity = '') => `<?xml version="1.0"?><APIBusinessObjects><Project ${attrs}><ObjectId>1</ObjectId><Id>P</Id><Name>P</Name><Activity><ObjectId>1</ObjectId><Id>A1</Id><Name>Dig</Name><PlannedDuration>8</PlannedDuration>${activity}</Activity></Project></APIBusinessObjects>`
  it('Primavera P6: attributes and fields', async () => {
    for (const [name, value] of RUNS) {
      const text = value.replace(/</g, '&lt;')
      for (const xml of [p6(text), p6(fill('a')), p6('', `<PlannedStartDate>${text}</PlannedStartDate>`), p6('', `<Type>${text}</Type>`)]) await quick(name, () => parseScheduleFile('a.xml', Buffer.from(xml), 's'))
    }
    const read = await parseScheduleFile('a.xml', Buffer.from(p6(`a='1' b="2"`)), 's')
    expect(read.activities).toHaveLength(1)
  }, 60_000)

  const msp = (at: Partial<Record<'project' | 'calendar' | 'task' | 'resource' | 'assignment', string>>) => `<Project xmlns="http://schemas.microsoft.com/project"><Title>T</Title>${at.project ?? ''}<Calendars><Calendar><UID>1</UID><Name>S</Name>${at.calendar ?? ''}</Calendar></Calendars><Tasks><Task><UID>1</UID><ID>1</ID><Name>Dig</Name><Duration>PT40H0M0S</Duration><Cost>100</Cost>${at.task ?? ''}</Task></Tasks><Resources><Resource><UID>1</UID><Name>R</Name>${at.resource ?? ''}</Resource></Resources><Assignments><Assignment><UID>1</UID><TaskUID>1</TaskUID><ResourceUID>1</ResourceUID>${at.assignment ?? ''}</Assignment></Assignments></Project>`
  const TAGS: Record<'project' | 'calendar' | 'task' | 'resource' | 'assignment', string[]> = {
    project: ['Name', 'Tasks', 'ExtendedAttribute'], calendar: ['WeekDay', 'WeekDays', 'Exception', 'WorkingTime'], task: ['Name', 'Baseline', 'PredecessorLink', 'ExtendedAttribute', 'Task'], resource: ['Rate', 'Rates', 'Resource'], assignment: ['Baseline', 'TimephasedData', 'Assignment'],
  }
  it('MS Project: elements that are never closed', async () => {
    for (const [place, tags] of Object.entries(TAGS)) for (const tag of tags) for (const text of [fill(`<${tag}>`), fill(`<${tag} `), `<${tag}${fill(' ')}`, fill(`<${tag}/>`)]) {
      const file = Buffer.from(msp({ [place]: text }))
      await quick(`${place}: ${text.slice(0, 20)}`, () => parseScheduleFile('a.xml', file, 's'))
      await quick(`costs, ${place}: ${text.slice(0, 20)}`, () => costDataFromFile('a.xml', file))
    }
  }, 120_000)
  it('MS Project: long values, and CDATA that never ends', async () => {
    for (const [name, value] of [...RUNS.map(([n, v]) => [n, v.replace(/</g, '&lt;')]), ['CDATA', fill('<![CDATA[')]]) for (const tag of ['WBS', 'Start', 'Notes']) {
      const file = Buffer.from(msp({ task: `<${tag}>${value}</${tag}>` }))
      await quick(`${tag}: ${name}`, () => parseScheduleFile('a.xml', file, 's'))
    }
    const read = await parseScheduleFile('a.xml', Buffer.from(msp({ task: '<WBS />' }).replace('<Name>Dig</Name>', '<Name><![CDATA[Dig & <pour>]]> twice</Name>')), 's')
    expect(read.activities[0].name).toBe('Dig & <pour> twice')
  }, 60_000)
})

it('XER: long fields', async () => {
  const xer = (field: string, value: string, calendar = '') => {
    const task: Record<string, string> = { task_id: '1', proj_id: '1', clndr_id: '1', task_code: 'A', task_name: 'Dig', task_type: 'TT_Task', status_code: 'TK_NotStart', target_drtn_hr_cnt: '8', remain_drtn_hr_cnt: '8', target_start_date: '2026-01-05 08:00', [field]: value }
    return ['ERMHDR\t19.12', '%T\tPROJECT', '%F\tproj_id\tproj_short_name\tclndr_id', '%R\t1\tP\t1', '%T\tCALENDAR', '%F\tclndr_id\tclndr_name\tclndr_data', `%R\t1\tS\t${calendar}`, '%T\tTASK', `%F\t${Object.keys(task).join('\t')}`, `%R\t${Object.values(task).join('\t')}`, '%E'].join('\r\n')
  }
  for (const [name, raw] of [...RUNS, ['nested calendar', fill('(0||0()(')]]) {
    const value = raw.replace(/\t/g, ' ')
    for (const field of ['task_code', 'target_drtn_hr_cnt', 'target_start_date']) await quick(`${field}: ${name}`, () => parseScheduleFile('a.xer', Buffer.from(xer(field, value)), 's'))
    await quick(`calendar: ${name}`, () => parseScheduleFile('a.xer', Buffer.from(xer('task_code', 'A', value)), 's'))
  }
}, 60_000)

it('text of a PDF', async () => {
  for (const [name, value] of [...RUNS, ['IDs', fill('A1000 x\n', 300_000)], ['rows', fill('A1000 Dig 5 01-Jan-26 05-Jan-26\n', 300_000)], ['broken dates', fill('01-Jan-', 300_000)]]) await quick(name, () => parsePdfText(value, 's'))
}, 60_000)

describe('Word and PowerPoint', () => {
  for (const [kind, ns, path] of [['docx', 'w', 'word/document.xml'], ['pptx', 'a', 'ppt/slides/slide1.xml']] as const) it(kind, async () => {
    const row = (...cells: string[]) => `<${ns}:tr>${cells.map(c => `<${ns}:tc><${ns}:p><${ns}:r><${ns}:t>${c}</${ns}:t></${ns}:r></${ns}:p></${ns}:tc>`).join('')}</${ns}:tr>`
    const table = (last = 'Finish') => `<${ns}:tbl>${row('Activity ID', 'Activity Name', 'Duration', 'Start', last)}${row('A1', 'Dig', '5', '2026-01-05', '2026-01-09')}</${ns}:tbl>`
    const parts: [string, string][] = ['p', 't', 'tbl', 'tr', 'tc'].flatMap((t): [string, string][] => [[`${t} open`, fill(`<${ns}:${t}>`)], [`${t} without end`, fill(`<${ns}:${t} `)], [`${t} in a paragraph`, `<${ns}:p>${fill(`<${ns}:${t}>`)}</${ns}:p>`]])
    parts.push(['tables in a cell', `<${ns}:tbl><${ns}:tr><${ns}:tc>${fill(`<${ns}:tbl></${ns}:tbl>`)}</${ns}:tc></${ns}:tr></${ns}:tbl>`], ['tables with other titles', Array.from({ length: 900 }, (_, i) => table(`Finish ${i}`)).join('')])
    for (const [name, value] of RUNS) parts.push([name, `<${ns}:p><${ns}:r><${ns}:t>${value.replace(/</g, '&lt;')}</${ns}:t></${ns}:r></${ns}:p>`])
    for (const [name, body] of parts) {
      const file = zipFiles([{ name: path, data: `<x>${body}${table()}</x>` }])
      await quick(name, () => parseScheduleFile(`a.${kind}`, file, 's'))
      await quick(`costs: ${name}`, () => costDataFromFile(`a.${kind}`, file))
      if (kind === 'docx') await quick(`document: ${name}`, () => extractDocument(file, 'a.docx'))
    }
  }, 120_000)
})

describe('project documents', () => {
  it('text, emails and transcripts', async () => {
    const more: [string, string][] = [['"<"', fill('<')], ['"<" and ">"', fill('<', LONG / 2) + fill('>', LONG / 2)], ['style', fill('<style>')], ['script', fill('<script ')], ['short lines', fill('a\n')], ['cues', fill('<v Bob>and\n')], ['words', fill('=?a?B?')], ['links', fill('https://a?b&')], ['blank lines', fill('\n')], ['system', `${fill(' ')}system`]]
    for (const [name, value] of [...RUNS, ...more]) {
      for (const [file, text] of [['a.txt', value], ['a.vtt', value], ['a.eml', `Subject: ${value}\nContent-Type: text/html\n\n${value}`], ['a.eml', `Content-Type: multipart/mixed; boundary="${value.replace(/\s/g, ' ')}"\n\n${value}`]]) await quick(`${file}: ${name}`, async () => {
        const chunks = chunkDocument((await extractDocument(Buffer.from(text), file)).pages)
        extractRequirements(chunks.map((c, i) => ({ ...c, id: String(i), documentId: 'd', documentTitle: 'D' })) as never)
        chunks.forEach(c => detectInjection(c.text))
      })
      await quick(`a page of ${name}`, () => detectInjection(value))
    }
  }, 180_000)
  it('and ordinary ones read as before', async () => {
    const eml = 'Subject: Pour\nFrom: A <a@b.c>\nContent-Type: text/html\n\n<style>p {}</style><p>Pour at <b>7</b>.  </p>Then &lt;cure&gt;<br/>5 &amp; done <scr<script>ipt>'
    expect((await extractDocument(Buffer.from(eml), 'a.eml')).pages[0].text.replace(/[ \n]+/g, ' ')).toContain('Pour at 7 . Then <cure> 5 & done')
    const vtt = 'WEBVTT\n\n1\n00:01.000 --> 00:02.000\n<v Bob>We pour\n\n2\n00:02.000 --> 00:03.000\n<v Bob>on Monday.\n\n3\n00:03.000 --> 00:04.000\n<v Ann>Fine.'
    expect((await extractDocument(Buffer.from(vtt), 'a.vtt')).pages[0].text).toBe('Bob: We pour on Monday.\nAnn: Fine.')
    expect(chunkDocument([{ page: 1, text: fill('7', 5000) }]).every(c => c.text.length <= 1300)).toBe(true)
  })
})

describe('Excel', () => {
  let parts: Map<string, Buffer>
  beforeAll(async () => {
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('S')
    ws.addRow(['', '', '', 'Current', '', 'Baseline', '']); ws.mergeCells('D1:E1'); ws.mergeCells('F1:G1')
    ws.addRow(['Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish', 'Start', 'Finish', 'Budget'])
    ws.addRow(['A1', 'Dig', 5, new Date('2026-01-12'), new Date('2026-01-16'), new Date('2026-01-05'), new Date('2026-01-09'), 10])
    parts = unpackZip(Buffer.from(await wb.xlsx.writeBuffer()), () => true, 100_000_000)!
  })
  const book = (change: (name: string, xml: string) => string = (_, x) => x, sheets = 1) => zipFiles([...parts].flatMap(([name, data]) => {
    const file = { name, data: change(name, data.toString()) }
    return name === 'xl/worksheets/sheet1.xml' ? Array.from({ length: sheets }, (_, i) => ({ ...file, name: `xl/worksheets/sheet${i + 1}.xml` })) : [file]
  }))
  const inSheet = (before: string, xml: string) => book((n, x) => { if (n !== 'xl/worksheets/sheet1.xml') return x; expect(x).toContain(before); return x.replace(before, xml + before) })
  const read = (file: Buffer) => parseScheduleFile('a.xlsx', file, 's')

  it('a merged title still counts for the columns under it', async () => {
    expect((await read(book())).activities[0]).toMatchObject({ earlyStart: '2026-01-12', baselineStart: '2026-01-05' })
    expect((await costDataFromFile('a.xlsx', book()))!.bySource.A1.budget).toBe(10)
  })
  it('a merge, validation, name or column span over a billion cells, or one cell far away', async () => {
    const files = {
      merge: book((n, x) => (n === 'xl/worksheets/sheet1.xml' ? x.replace('</mergeCells>', '<mergeCell ref="I1:XFD1048576"/></mergeCells>') : x)),
      validation: inSheet('<mergeCells', '').length ? book((n, x) => (n === 'xl/worksheets/sheet1.xml' ? x.replace('</mergeCells>', '</mergeCells><dataValidations count="1"><dataValidation type="list" sqref="A1:XFD1048576"><formula1>"a"</formula1></dataValidation></dataValidations>') : x)) : null!,
      name: book((n, x) => (n === 'xl/workbook.xml' ? x.replace('</sheets>', '</sheets><definedNames><definedName name="a">S!$A$1:$XFD$1048576</definedName></definedNames>') : x)),
      columns: inSheet('<sheetData>', '<cols><col min="1" max="999999999" width="9"/></cols>'),
      far: inSheet('</sheetData>', `<row r="${MAX_SHEET_ROWS}"><c r="GR${MAX_SHEET_ROWS}"><v>1</v></c></row>`),
    }
    for (const [name, file] of Object.entries(files)) {
      const r = await quick(name, () => read(file))
      // The merge was refused while ExcelJS made every cell of it; now it costs nothing, and the table is read.
      expect((r as { activities: unknown[] }).activities, name).toHaveLength(1)
      await quick(`costs: ${name}`, () => costDataFromFile('a.xlsx', file))
    }
  }, 60_000)
  // The limits count over the whole workbook: a limit for each sheet let 10 KB of sheets take half a minute and 6 GB.
  const sheets = (n: number, rows: string, after = '', id = (i: number) => i) => book((name, x) => (name === 'xl/worksheets/sheet1.xml' ? `<worksheet><sheetData>${rows}</sheetData>${after}</worksheet>`
    : name === 'xl/workbook.xml' ? `<workbook><sheets>${Array.from({ length: n }, (_, i) => `<sheet name="S${i}" sheetId="${id(i + 1)}" r:id="s${i + 1}"/>`).join('')}</sheets></workbook>`
      : name === 'xl/_rels/workbook.xml.rels' ? `<Relationships>${Array.from({ length: n }, (_, i) => `<Relationship Id="s${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>` : x), n)
  const cell = (at: string, text: string) => `<c r="${at}" t="inlineStr"><is><t>${text}</t></is></c>`
  const line = (r: number, ...texts: string[]) => `<row r="${r}">${texts.map((t, i) => cell(`${'ABCDEFGHIJ'[i]}${r}`, t)).join('')}</row>`
  const table = line(1, 'Activity ID', 'Activity Name', 'Duration', 'Start', 'Finish') + line(2, 'A1', 'Dig', '5', '2026-01-05', '2026-01-09')
  it('the same shapes on 30 sheets, and numbers no workbook has', async () => {
    const merged = '<mergeCells><mergeCell ref="J1:GQ5000"/></mergeCells>'
    const files: [string, Buffer, RegExp?][] = [
      ['merges of blank cells', sheets(30, table, merged)],
      ['merges of a value', sheets(30, table.replace('</row>', `${cell('J1', 'x')}</row>`), merged), /too many cells/],
      ['far cells', sheets(30, `${table}<row r="50000"><c r="GR50000"><v>1</v></c></row>`)],
      ['the last cell of Excel', sheets(30, `${table}<row r="1048576"><c r="XFD1048576"><v>1</v></c></row>`)],
      ['the last column on many sheets', sheets(300, `${table}<row r="3"><c r="XFD3"><v>1</v></c></row>`), /too many cells/],
      ['a row beyond Excel', sheets(1, `${table}<row r="999999999"><c r="A999999999"><v>1</v></c></row>`)],
      ['a sheet number of 4 billion', sheets(1, table, '', () => 4_000_000_000)],
      ['millions of cell formats', book((n, x) => (n === 'xl/styles.xml' ? `<styleSheet><cellXfs>${'<xf/>'.repeat(5_000_000)}</cellXfs></styleSheet>` : x)), /too many cells/],
      ['millions of blank cells', sheets(1, `${table}<row r="3">${'<c r="A3"/>'.repeat(5_100_000)}</row>`), /too many cells/],
    ]
    for (const [name, file, refused] of files) {
      const r = await quick(name, () => read(file))
      if (refused) expect((r as Error).message, name).toMatch(refused)
      else expect((r as { activities: unknown[] }).activities, name).toHaveLength(1)
      const costs = await quick(`costs: ${name}`, () => costDataFromFile('a.xlsx', file))
      expect(costs instanceof Error, name).toBe(!!refused)
    }
  }, 60_000)
  it('reads a large schedule with every heading merged across the table', async () => {
    const n = 6000
    const rows = Array.from({ length: n }, (_, i) => line(2 * i + 2, `Area ${i}`) + line(2 * i + 3, `A${i}`, `Pour ${i}`, '5', '2026-01-05', '2026-01-09')).join('')
    const r = await quick('bands', () => read(sheets(1, table.slice(0, table.indexOf('<row r="2"')) + rows, `<mergeCells>${Array.from({ length: n }, (_, i) => `<mergeCell ref="A${2 * i + 2}:E${2 * i + 2}"/>`).join('')}</mergeCells>`)))
    expect((r as { activities: { activityId: string }[] }).activities.filter(a => /^A\d+$/.test(a.activityId))).toHaveLength(n)
  }, 60_000)
  it('gives every cell of a merge its value, across and down, and refuses merges that overlap', async () => {
    const wbs = line(1, 'Activity ID', 'Activity Name', 'Duration', 'WBS') + line(2, 'A1', 'Dig', '5', 'Tower') + line(3, 'A2', 'Pour', '5', 'lost') + line(4, 'A3', 'Cure', '5')
    const { activities } = await read(sheets(1, wbs, '<mergeCells><mergeCell ref="D2:D4"/></mergeCells>'))
    expect(activities.map(a => a.wbs)).toEqual(['Tower', 'Tower', 'Tower'])
    await expect(read(sheets(1, wbs, '<mergeCells><mergeCell ref="D2:D4"/><mergeCell ref="C3:D3"/></mergeCells>'))).rejects.toThrow(/could not be opened/)
  })
  it('counts what every part really unpacks to, whatever size it states', async () => {
    const big = book((n, x) => (n === 'xl/styles.xml' ? x + ' '.repeat(205 * 1024 * 1024) : x))
    await expect(read(big)).rejects.toThrow(/too large to import/)
    // The same with a size of 100 bytes in the ZIP directory.
    const at = big.lastIndexOf('xl/styles.xml') - 46
    expect(big.readUInt32LE(at)).toBe(0x02014b50)
    big.writeUInt32LE(100, at + 24)
    await expect(read(big)).rejects.toThrow(/more than 200 MB/)
    await expect(costDataFromFile('a.xlsx', big)).rejects.toThrow(/more than 200 MB/)
  }, 60_000)
})
