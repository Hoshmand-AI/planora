// A written report as a Word document (Office Open XML), from the same blocks as the PDF: real heading
// styles (so Word's navigation pane and table of contents work), real lists, tables with a repeated
// header row and rows that do not split, page numbers, and for CUI and classified data the banner in
// every header and footer with the designation block on the first page. No dependency: the parts are
// written as text and packed with ../zip.ts.

import type { DocumentMeta } from './pdf'
import { columnWidths, documentParts, isKeyValue, numericColumns, orientedSections, plain, type Block, type Run } from './blocks'
import { LOGO, LOGO_PNG_BASE64 } from './logo'
import { zipFiles } from '../zip'

const esc = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const INK = '262626', NOTE = '5C5C5C', HAIR = 'D9D9D9', FILL = 'F3F3F3', FAIL = 'A64848', BANNER = '7A1F12'
/** US Letter in twentieths of a point, and the margins the PDF uses. */
const SHORT = 12240, LONG = 15840, MARGIN = 1000

/** Rough text width in points (Arial): enough to share a table's width between its columns. */
function estimate(text: string, size: number, isBold = false): number {
  let w = 0
  for (const c of text) w += /[ijl.,;:'|!()\[\] ftI]/.test(c) ? 0.3 : /[mwMW@%—→]/.test(c) ? 0.87 : /[A-Z]/.test(c) ? 0.69 : 0.556
  return w * size * (isBold ? 1.07 : 1)
}

export function renderDocumentDocx(markdown: string, meta: DocumentMeta): Buffer {
  const { title, subtitle, blocks } = documentParts(markdown, meta.title)
  const mk = meta.marking ?? null
  const links: string[] = []
  const linkId = (url: string) => { let i = links.indexOf(url); if (i < 0) i = links.push(url) - 1; return `rIdL${i + 1}` }

  // Child order inside rPr is fixed by the schema: rStyle, rFonts, b, i, color, sz.
  const run = (r: Run, extra = '') => {
    const pr = `${r.link ? '<w:rStyle w:val="Hyperlink"/>' : ''}${r.code ? '<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/>' : ''}${r.bold ? '<w:b/>' : ''}${r.italic ? '<w:i/>' : ''}${extra}`
    const body = `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(r.text)}</w:t></w:r>`
    return r.link ? `<w:hyperlink r:id="${linkId(r.link)}">${body}</w:hyperlink>` : body
  }
  const runs = (rs: Run[], extra = '') => rs.map(r => run(r, extra)).join('')
  const para = (style: string, body: string, props = '') => `<w:p><w:pPr><w:pStyle w:val="${style}"/>${props}</w:pPr>${body}</w:p>`

  let orderedLists = 0
  const table = (t: Extract<Block, { kind: 'table' }>, total: number): string => {
    const n = t.head.length
    const size = n > 9 ? 7.5 : n > 7 ? 8 : 8.5
    const kv = isKeyValue(t)
    const numeric = kv ? [false, false] : numericColumns(t)
    const pad = 9 // points of cell margins, left and right together
    const word = (rs: Run[], isBold: boolean) => Math.max(0, ...plain(rs).split(/\s+/).map(w => estimate(w, size, isBold)))
    const inner = total / 20 - n * pad
    const cap = Math.max(60, inner / 3)
    const min = t.head.map((h, c) => Math.min(cap, Math.max(word(h, true), ...t.rows.slice(0, 2000).map(r => word(r[c], false)))) + 1.5)
    const max = t.head.map((h, c) => Math.max(min[c], ...t.rows.slice(0, 2000).map(r => estimate(plain(r[c]), size) + 2)))
    const w = columnWidths(min, max, inner, numeric) ?? min.map(v => (v * inner) / min.reduce((x, y) => x + y, 0))
    const dxa = w.map(v => Math.round((v + pad) * 20))
    const sz = `<w:sz w:val="${Math.round(size * 2)}"/><w:szCs w:val="${Math.round(size * 2)}"/>`
    const cell = (rs: Run[], c: number, isHead: boolean) => {
      const bad = !isHead && /^(FAIL|Failed)$/.test(plain(rs).trim())
      return `<w:tc><w:tcPr><w:tcW w:w="${dxa[c]}" w:type="dxa"/>${isHead ? `<w:shd w:val="clear" w:color="auto" w:fill="${FILL}"/><w:vAlign w:val="center"/>` : ''}</w:tcPr>${para('TableText', runs(isHead ? rs.map(r => ({ ...r, bold: true })) : rs, `${bad ? `<w:color w:val="${FAIL}"/>` : isHead ? `<w:color w:val="${INK}"/>` : ''}${sz}`), `${isHead ? '<w:keepNext/>' : ''}${numeric[c] ? '<w:jc w:val="right"/>' : ''}`)}</w:tc>`
    }
    const row = (cells: Run[][], isHead: boolean) => `<w:tr><w:trPr><w:cantSplit/>${isHead ? '<w:tblHeader/>' : ''}</w:trPr>${cells.map((c, i) => cell(c, i, isHead)).join('')}</w:tr>`
    return `<w:tbl><w:tblPr><w:tblStyle w:val="ReportTable"/><w:tblW w:w="${dxa.reduce((x, y) => x + y, 0)}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblLook w:val="0420" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${dxa.map(v => `<w:gridCol w:w="${v}"/>`).join('')}</w:tblGrid>${kv ? '' : row(t.head, true)}${t.rows.map(r => row(kv ? [r[0].map(x => ({ ...x, bold: true })), r[1]] : r, false)).join('')}</w:tbl>${para('TableGap', '')}`
  }

  const render = (b: Block, next: Block | undefined, total: number): string => {
    switch (b.kind) {
      case 'heading': return para(`Heading${Math.min(3, Math.max(1, b.level - 1))}`, runs(b.runs))
      case 'para': {
        const note = b.runs.length > 0 && b.runs.every(r => r.italic)
        const intro = !!next && (next.kind === 'table' || next.kind === 'list') && plain(b.runs).length < 400
        return para(note ? 'Note' : 'BodyText', runs(note ? b.runs.map(r => ({ ...r, italic: false })) : b.runs), intro ? '<w:keepNext/>' : '')
      }
      case 'quote': return b.paras.map(p => para('Quote', runs(p))).join('')
      case 'code': return b.lines.map(l => para('BodyText', run({ text: l || ' ', code: true }))).join('')
      case 'rule': return para('BodyText', '', `<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="${HAIR}"/></w:pBdr>`)
      case 'list': {
        const ordered = b.items[0]?.marker !== '•'
        const num = ordered ? 2 + orderedLists++ : 1
        return b.items.map(it => para('ListParagraph', runs(it.runs), `<w:numPr><w:ilvl w:val="${it.depth}"/><w:numId w:val="${it.marker === '•' ? 1 : num}"/></w:numPr>`)).join('')
      }
      case 'table': return table(b, total)
    }
  }

  /* Body */
  const sectPr = (landscape: boolean) => `<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/><w:footerReference w:type="default" r:id="${landscape ? 'rIdFooterWide' : 'rIdFooter'}"/><w:pgSz w:w="${landscape ? LONG : SHORT}" w:h="${landscape ? SHORT : LONG}"${landscape ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="1100" w:right="${MARGIN}" w:bottom="1000" w:left="${MARGIN}" w:header="480" w:footer="440" w:gutter="0"/></w:sectPr>`
  const cx = Math.round(1.15 * 914400), cy = Math.round((cx * LOGO.height) / LOGO.width)
  const logo = `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="RunF9" descr="RunF9"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdLogo"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
  let body = para('Note', logo, '<w:spacing w:before="0" w:after="160"/>')
  if (mk) body += mk.designation.map((l, i) => para('Note', run({ text: l, bold: i === 0 }), '<w:spacing w:before="0" w:after="0"/>')).join('')
  body += para('Title', run({ text: title }))
  if (subtitle) body += para('Subtitle', run({ text: subtitle }))
  body += para('Note', meta.prepared ? run({ text: meta.prepared }) : '', `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="6" w:color="${HAIR}"/></w:pBdr><w:spacing w:after="200"/>`)
  const sections = orientedSections(blocks)
  sections.forEach((s, i) => {
    // A wide section first would leave the title block alone on a portrait page: Word breaks the page for it, as the PDF does.
    if (i === 0 && s.landscape) body += `<w:p><w:pPr>${sectPr(false)}</w:pPr></w:p>`
    const total = (s.landscape ? LONG : SHORT) - 2 * MARGIN
    body += s.blocks.map((b, j) => render(b, s.blocks[j + 1], total)).join('')
    if (i < sections.length - 1) body += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${sectPr(s.landscape)}</w:pPr></w:p>`
  })
  const last = sections[sections.length - 1]?.landscape ?? false
  const document = `${XML}<w:document ${W_NS}><w:body>${body}${sectPr(last)}</w:body></w:document>`

  /* Header, footer, styles, lists */
  const banner = mk ? para('Banner', run({ text: mk.banner })) : ''
  const field = (code: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
  const running = subtitle ? `${title} · ${subtitle}` : title
  const footer = (wide: boolean) => `${XML}<w:ftr ${W_NS}>${para('Footer', `${run({ text: running.length > (wide ? 130 : 90) ? `${running.slice(0, wide ? 129 : 89).trimEnd()}…` : running })}<w:r><w:tab/></w:r>${run({ text: 'Page ' })}${field('PAGE')}${run({ text: ' of ' })}${field('NUMPAGES')}`, `<w:tabs><w:tab w:val="right" w:pos="${(wide ? LONG : SHORT) - 2 * MARGIN}"/></w:tabs>`)}${banner}</w:ftr>`
  const font = '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="Arial" w:cs="Arial"/>'
  const style = (id: string, name: string, ppr: string, rpr: string, o: { based?: string; next?: string; q?: boolean } = {}) => `<w:style w:type="paragraph" w:styleId="${id}"${id === 'Normal' ? ' w:default="1"' : ''}><w:name w:val="${name}"/>${id === 'Normal' ? '' : `<w:basedOn w:val="${o.based ?? 'Normal'}"/>`}${o.next ? `<w:next w:val="${o.next}"/>` : ''}${o.q === false ? '' : '<w:qFormat/>'}<w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`
  const size = (pt: number) => `<w:sz w:val="${pt * 2}"/><w:szCs w:val="${pt * 2}"/>`
  const color = (c: string) => `<w:color w:val="${c}"/>`
  const styles = `${XML}<w:styles ${W_NS}><w:docDefaults><w:rPrDefault><w:rPr>${font}${color('363636')}${size(10)}<w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
${style('Normal', 'Normal', '', '')}
${style('BodyText', 'Body Text', '<w:widowControl/><w:spacing w:after="120"/>', '')}
${style('Title', 'Title', '<w:keepNext/><w:spacing w:before="200" w:after="40" w:line="240" w:lineRule="auto"/>', `<w:b/>${color(INK)}${size(22)}`, { next: 'Subtitle' })}
${style('Subtitle', 'Subtitle', '<w:spacing w:after="60"/>', `${color(NOTE)}${size(13)}`, { next: 'BodyText' })}
${style('Heading1', 'heading 1', '<w:keepNext/><w:keepLines/><w:spacing w:before="320" w:after="100" w:line="240" w:lineRule="auto"/><w:outlineLvl w:val="0"/>', `<w:b/>${color(INK)}${size(14)}`, { next: 'BodyText' })}
${style('Heading2', 'heading 2', '<w:keepNext/><w:keepLines/><w:spacing w:before="220" w:after="80" w:line="240" w:lineRule="auto"/><w:outlineLvl w:val="1"/>', `<w:b/>${color(INK)}${size(11)}`, { next: 'BodyText' })}
${style('Heading3', 'heading 3', '<w:keepNext/><w:keepLines/><w:spacing w:before="160" w:after="60" w:line="240" w:lineRule="auto"/><w:outlineLvl w:val="2"/>', `<w:b/>${color(NOTE)}${size(10)}`, { next: 'BodyText' })}
${style('Quote', 'Quote', `<w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="${HAIR}"/></w:pBdr><w:spacing w:after="100"/><w:ind w:left="240"/>`, '')}
${style('ListParagraph', 'List Paragraph', '<w:spacing w:after="60"/>', '')}
${style('Note', 'Note', '<w:spacing w:after="100"/>', `${color(NOTE)}${size(9)}`)}
${style('TableText', 'Table Text', '<w:spacing w:before="40" w:after="40" w:line="240" w:lineRule="auto"/>', '')}
${style('TableGap', 'Table Gap', '<w:spacing w:after="0" w:line="160" w:lineRule="exact"/>', '', { q: false })}
${style('Footer', 'footer', `<w:pBdr><w:top w:val="single" w:sz="4" w:space="5" w:color="${HAIR}"/></w:pBdr>`, `${color(NOTE)}${size(8)}`, { q: false })}
${style('Banner', 'Banner', '<w:jc w:val="center"/>', `<w:b/>${color(BANNER)}${size(11)}`, { q: false })}
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="1F4E9E"/><w:u w:val="single"/></w:rPr></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="90" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
<w:style w:type="table" w:styleId="ReportTable"><w:name w:val="Report Table"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders><w:bottom w:val="single" w:sz="4" w:space="0" w:color="${HAIR}"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="${HAIR}"/></w:tblBorders></w:tblPr></w:style></w:styles>`
  const levels = (ordered: boolean) => [0, 1, 2, 3].map(l => `<w:lvl w:ilvl="${l}"><w:start w:val="1"/><w:numFmt w:val="${ordered ? 'decimal' : 'bullet'}"/><w:lvlText w:val="${ordered ? `%${l + 1}.` : '•'}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${360 + l * 320}" w:hanging="260"/></w:pPr>${ordered ? '' : `<w:rPr>${font}${color(NOTE)}</w:rPr>`}</w:lvl>`).join('')
  const numbering = `${XML}<w:numbering ${W_NS}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels(false)}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels(true)}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${Array.from({ length: orderedLists }, (_, i) => `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`).join('')}</w:numbering>`

  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
  const rel = (id: string, type: string, target: string, external = false) => `<Relationship Id="${id}" Type="${type}" Target="${esc(target)}"${external ? ' TargetMode="External"' : ''}/>`
  const rels = (inner: string) => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${inner}</Relationships>`
  const part = (name: string, type: string) => `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-${type}+xml"/>`
  return zipFiles([
    { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${part('word/document.xml', 'officedocument.wordprocessingml.document.main')}${part('word/styles.xml', 'officedocument.wordprocessingml.styles')}${part('word/numbering.xml', 'officedocument.wordprocessingml.numbering')}${part('word/settings.xml', 'officedocument.wordprocessingml.settings')}${part('word/header1.xml', 'officedocument.wordprocessingml.header')}${part('word/footer1.xml', 'officedocument.wordprocessingml.footer')}${part('word/footer2.xml', 'officedocument.wordprocessingml.footer')}${part('docProps/core.xml', 'package.core-properties')}${part('docProps/app.xml', 'officedocument.extended-properties')}</Types>` },
    { name: '_rels/.rels', data: rels(rel('rId1', `${REL}/officeDocument`, 'word/document.xml') + rel('rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml') + rel('rId3', `${REL}/extended-properties`, 'docProps/app.xml')) },
    { name: 'word/document.xml', data: document },
    { name: 'word/_rels/document.xml.rels', data: rels(rel('rIdStyles', `${REL}/styles`, 'styles.xml') + rel('rIdNumbering', `${REL}/numbering`, 'numbering.xml') + rel('rIdSettings', `${REL}/settings`, 'settings.xml') + rel('rIdHeader', `${REL}/header`, 'header1.xml') + rel('rIdFooter', `${REL}/footer`, 'footer1.xml') + rel('rIdFooterWide', `${REL}/footer`, 'footer2.xml') + rel('rIdLogo', `${REL}/image`, 'media/logo.png') + links.map((u, i) => rel(`rIdL${i + 1}`, `${REL}/hyperlink`, u, true)).join('')) },
    { name: 'word/styles.xml', data: styles },
    { name: 'word/numbering.xml', data: numbering },
    { name: 'word/settings.xml', data: `${XML}<w:settings ${W_NS}><w:defaultTabStop w:val="720"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>` },
    { name: 'word/header1.xml', data: `${XML}<w:hdr ${W_NS}>${banner || para('Normal', '')}</w:hdr>` },
    { name: 'word/footer1.xml', data: footer(false) },
    { name: 'word/footer2.xml', data: footer(true) },
    { name: 'word/media/logo.png', data: Buffer.from(LOGO_PNG_BASE64, 'base64') },
    { name: 'docProps/core.xml', data: `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(subtitle ? `${title} — ${subtitle}` : title)}</dc:title>${mk ? `<dc:subject>${esc(mk.banner)}</dc:subject>` : ''}<dc:creator>RunF9</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created></cp:coreProperties>` },
    { name: 'docProps/app.xml', data: `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>RunF9</Application></Properties>` },
  ])
}
