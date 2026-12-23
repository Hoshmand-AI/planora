// Turning uploaded bytes into text, and recognising what a file really is whatever its name says.
// Kept free of the parsers so each of them (and the cost reader) can use it.

import { decodeCp1252 } from './xer-codec'
import { zipEntries } from './zip-directory'

/** NUL characters and broken surrogate halves: PostgreSQL refuses both inside JSON, so no parsed text may carry them. */
const UNSTORABLE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
export const storableText = (s: string): string => s.replace(UNSTORABLE, '')

/** UTF-16 written without a byte-order mark: nearly every other byte of Western text is zero. */
function bareUtf16(data: Buffer): 'utf-16le' | 'utf-16be' | null {
  const n = Math.min(data.length, 2000) & ~1
  if (n < 8) return null
  let even = 0, odd = 0
  for (let i = 0; i < n; i += 2) { if (data[i] === 0) even++; if (data[i + 1] === 0) odd++ }
  const half = n / 2
  if (odd > half * 0.7 && even < half * 0.1) return 'utf-16le'
  if (even > half * 0.7 && odd < half * 0.1) return 'utf-16be'
  return null
}

/**
 * Decodes a text file: UTF-16 by its byte-order mark (or its pattern of zero bytes), UTF-8, else
 * Windows-1252 (how P6 writes XER and Excel writes "CSV"; see xer-codec.ts). NUL characters are removed.
 */
export function decodeText(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return storableText(new TextDecoder('utf-16le').decode(data.subarray(2)))
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return storableText(new TextDecoder('utf-16be').decode(data.subarray(2)))
  const bare = bareUtf16(data)
  if (bare) return storableText(new TextDecoder(bare).decode(data))
  try {
    return storableText(new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^\ufeff/, ''))
  } catch {
    return storableText(decodeCp1252(data))
  }
}

export type FileKind = 'empty' | 'ole' | 'xlsx' | 'docx' | 'pptx' | 'zip' | 'pdf' | 'xer' | 'text'

/** What the bytes are, whatever the extension says. 'text' is anything not recognised. */
export function sniffFile(data: Buffer): FileKind {
  if (!data.length) return 'empty'
  if (data.length >= 4 && data.readUInt32BE(0) === 0xd0cf11e0) return 'ole'
  if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && (data[2] === 3 || data[2] === 5 || data[2] === 7)) {
    // By the names in the ZIP directory: a Word file can hold a whole workbook uncompressed among its bytes. Only a
    // damaged ZIP without a directory is searched as bytes, so that it still gets the message for its type.
    const names = zipEntries(data)?.map(e => e.name)
    const has = (part: string) => (names ? names.some(n => (part.endsWith('/') ? n.startsWith(part) : n === part)) : data.includes(part))
    if (has('word/document.xml')) return 'docx'
    if (has('ppt/slides/') || has('ppt/presentation.xml')) return 'pptx'
    if (has('xl/workbook.xml')) return 'xlsx'
    return 'zip'
  }
  if (data.subarray(0, 1024).includes('%PDF-')) return 'pdf'
  if (/^\s*ERMHDR\b/.test(decodeText(data.subarray(0, 512)))) return 'xer'
  return 'text'
}

/** Removes characters the database cannot store from every string of a parsed result, in place. */
export function makeStorable<T>(value: T): T {
  const seen = new Set<object>()
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return storableText(v)
    if (!v || typeof v !== 'object' || seen.has(v)) return v
    seen.add(v)
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const x = walk(v[i]); if (x !== v[i]) v[i] = x } return v }
    const o = v as Record<string, unknown>
    for (const k of Object.keys(o)) { const x = walk(o[k]); if (x !== o[k]) o[k] = x }
    return v
  }
  return walk(value) as T
}
