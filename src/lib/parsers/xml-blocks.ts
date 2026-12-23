// Element lookups for the MS Project XML readers, by position instead of by pattern: a pattern such as
// <Task>(.*?)</Task> searches to the end of the file again from every opening tag that is never closed, so a small
// crafted file would hold up the server for minutes. Everything here reads its text once.

/** The next `<tag>` or `<tag attr="…">` from `from`: where it starts and where its content starts. `<tag/>` holds nothing and is passed over. */
function opening(xml: string, tag: string, from: number): { at: number; body: number } | null {
  const mark = `<${tag}`
  for (let at = xml.indexOf(mark, from); at >= 0; at = xml.indexOf(mark, at + mark.length)) {
    const next = xml[at + mark.length]
    if (next === '>') return { at, body: at + mark.length + 1 }
    if (next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') continue
    const end = xml.indexOf('>', at)
    if (end < 0) return null
    // A tag that never ends ("<Task <Task <Task ...>") counts from its last start.
    const last = xml.lastIndexOf('<', end)
    if (last > at) { at = last - mark.length; continue }
    if (xml[end - 1] !== '/') return { at, body: end + 1 }
  }
  return null
}

function* elements(xml: string, tag: string): Generator<{ at: number; body: number; end: number; after: number }> {
  const close = `</${tag}>`
  for (let from = 0; ;) {
    const o = opening(xml, tag, from)
    if (!o) return
    const end = xml.indexOf(close, o.body)
    if (end < 0) return // no later opening tag can be closed either
    yield { ...o, end, after: from = end + close.length }
  }
}

/** The contents of every <tag>…</tag>, each up to its first closing tag (the tags read this way do not hold themselves). */
export const xmlBlocks = (xml: string, tag: string): string[] => Array.from(elements(xml, tag), e => xml.slice(e.body, e.end))

/** The content of the first <tag>…</tag>; null when there is none. */
export function firstXmlBlock(xml: string, tag: string): string | null {
  for (const e of elements(xml, tag)) return xml.slice(e.body, e.end)
  return null
}

/** `xml` without these elements, so that a lookup sees an element's own fields only. */
export function withoutXmlBlocks(xml: string, tags: string[]): string {
  let out = xml
  for (const tag of tags) {
    let kept = '', from = 0
    for (const e of elements(out, tag)) { kept += out.slice(from, e.at); from = e.after }
    if (from) out = kept + out.slice(from)
  }
  return out
}

/** A numeric character reference; one outside Unicode (a damaged or crafted file) is dropped, not thrown. */
const codePoint = (n: number) => (n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '')

/** The text an element's content stands for. */
export function decodeXmlText(s: string): string {
  let text = s
  if (s.includes('<![CDATA[')) {
    text = ''
    let from = 0
    for (let at = s.indexOf('<![CDATA['); at >= 0; at = s.indexOf('<![CDATA[', from)) {
      const end = s.indexOf(']]>', at)
      if (end < 0) break
      text += s.slice(from, at) + s.slice(at + 9, end)
      from = end + 3
    }
    text += s.slice(from)
  }
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => codePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}
