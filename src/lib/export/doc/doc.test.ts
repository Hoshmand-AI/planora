import { describe, it, expect } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { exportMarking, markText } from '../markings'
import { documentParts, orientedSections, parseMarkdown, plain, tableCells, unmarkText } from './blocks'
import { renderDocument } from '.'
import { pdfText } from './pdf'

const cui = exportMarking('cui', { controlledBy: 'Alpha Builders', poc: 'Ana' })!
const rows = (n: number) => Array.from({ length: n }, (_, i) => `| A${1000 + i} | Pour slab, level ${i} | ${i - 5} | ${i % 9 ? 'PASS' : 'FAIL'} |`).join('\n')
const md = `# Executive Summary — Tower B (Update 4)

_Prepared by RunF9._

## Provenance

| Item | Value |
|---|---|
| SHA-256 | ${'ab12'.repeat(16)} |

## 1. Findings

Impact = after − before; float ≥ 5 → watch, see [the guide](https://runf9.hoshmand.ai/guide?a=1&b=2) and [RFI 42](https://example.com/rfi).

- **#3 Lags** & <leads>
- second

1. first
2. next

| ID | Activity | Float | Result |
|---|---|---|---|
| A1 | Pipe a \\| b | +3 | PASS |
${rows(80)}
`
const parts = async (b: Buffer) => {
  const z = await JSZip.loadAsync(b)
  const read = (n: string) => z.file(n)!.async('string')
  for (const n of Object.keys(z.files).filter(x => /\.(xml|rels)$/.test(x))) {
    const errors: string[] = []
    new DOMParser({ onError: (_l, m) => { errors.push(m) } }).parseFromString(await read(n), 'text/xml')
    expect(errors, n).toEqual([])
  }
  return read
}

describe('document model', () => {
  it('reads headings, lists, tables with escaped pipes, links and emphasis', () => {
    expect(tableCells('| a \\| b | c |')).toEqual(['a | b', 'c'])
    const kinds = parseMarkdown(md).map(b => b.kind)
    expect(kinds).toEqual(['heading', 'para', 'heading', 'table', 'heading', 'para', 'list', 'list', 'table'])
    const ids = parseMarkdown('A_100_B and _note_ and 5*3*2')[0]
    expect(ids.kind === 'para' && ids.runs).toEqual([{ text: 'A_100_B and ' }, { text: 'note', italic: true }, { text: ' and 5*3*2' }])
  })
  it('title, subtitle, and provenance at the end', () => {
    const d = documentParts(md, 'x')
    expect([d.title, d.subtitle]).toEqual(['Executive Summary', 'Tower B (Update 4)'])
    expect(d.blocks.filter(b => b.kind === 'heading').map(b => plain((b as { runs: { text: string }[] }).runs))).toEqual(['1. Findings', 'Provenance'])
  })
  it('the marking lines around a report are taken off exactly, and nothing else is', () => {
    expect(unmarkText(markText(md, cui)).trim()).toBe(md.trim())
    expect(unmarkText(md)).toBe(md)
  })
  it('a wide table takes its heading to landscape pages, and the next heading turns back', () => {
    const wide = `| ${Array.from({ length: 12 }, (_, i) => `C${i}`).join(' | ')} |\n|${'---|'.repeat(12)}\n| ${Array(12).fill('1').join(' | ')} |`
    const s = orientedSections(parseMarkdown(`## A\n\ntext\n\n## B\n\nintro\n\n${wide}\n\nnote\n\n## C\n\nmore`))
    expect(s.map(x => [x.landscape, x.blocks.length])).toEqual([[false, 2], [true, 4], [false, 2]])
  })
})

describe('PDF', () => {
  it('no "?" appears for characters the source had: signs, arrows, accents', () => {
    expect(pdfText('after − before ≥ 5 → Łódź, Žilina … ✓')).toBe('after - before ≥ 5 → Lódz, Žilina ... yes')
    expect(pdfText('Is it late?')).toBe('Is it late?')
  })
  it('lays out a long table over several pages, marked or not', async () => {
    for (const marking of [null, cui]) {
      const doc = await PDFDocument.load((await renderDocument('pdf', marking ? markText(md, marking) : md, { title: 'x', marking })).body)
      expect(doc.getPageCount()).toBeGreaterThanOrEqual(3)
      expect(doc.getTitle()).toBe('Executive Summary — Tower B (Update 4)')
      expect(doc.getSubject()).toBe(marking ? 'CUI' : undefined)
    }
  })
  it('a cell longer than a page and a word longer than a line are split, not lost or looped', async () => {
    const doc = await PDFDocument.load((await renderDocument('pdf', `| A | B |\n|---|---|\n| x | ${'word '.repeat(6000)} |\n| ${'y'.repeat(900)} | z |`, { title: 'x' })).body)
    expect(doc.getPageCount()).toBeGreaterThan(3)
  })
})

describe('Word', () => {
  it('real headings, lists, a repeated header row, page numbers and links, in well-formed parts', async () => {
    const read = await parts((await renderDocument('docx', md, { title: 'x' })).body)
    const d = await read('word/document.xml')
    expect(d).toContain('<w:pStyle w:val="Heading1"/>')
    expect(d).toContain('<w:tblHeader/>')
    expect(d).toContain('<w:cantSplit/>')
    expect(d).toContain('&amp; &lt;leads&gt;')
    expect(d).toContain('Pipe a | b')
    expect(d).toContain('after − before; float ≥ 5 → watch')
    // A link to any site used to stay a link; one from a name in someone else's file did too. Only RunF9's own pages do now.
    const rels = await read('word/_rels/document.xml.rels')
    expect(rels).toContain('https://runf9.hoshmand.ai/guide?a=1&amp;b=2')
    expect(rels).not.toContain('example.com')
    expect(d).toContain('[RFI 42](https://example.com/rfi)')
    expect(await read('word/footer1.xml')).toMatch(/ PAGE [\s\S]* NUMPAGES /)
    expect(await read('word/header1.xml')).not.toContain('CUI')
  })
  it('CUI: banner in every header and footer, designation on the first page, once', async () => {
    const read = await parts((await renderDocument('docx', markText(md, cui), { title: 'x', marking: cui })).body)
    for (const f of ['word/header1.xml', 'word/footer1.xml', 'word/footer2.xml']) expect(await read(f)).toContain('>CUI<')
    expect((await read('word/document.xml')).split('Controlled by: Alpha Builders')).toHaveLength(2)
  })
  it('Markdown keeps its marking lines', async () => {
    expect((await renderDocument('md', md, { title: 'x', marking: cui })).body.toString()).toMatch(/^\*\*CUI\*\*/)
  })
})
