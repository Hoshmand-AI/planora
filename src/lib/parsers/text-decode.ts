// Turning uploaded bytes into text, and recognising what a file really is whatever its name says.
// Kept free of the parsers so each of them (and the cost reader) can use it.

import { decodeCp1252 } from './xer-codec'
import { zipEntries } from './zip-directory'
import { emptyReport } from './exceptions'
import type { ParsedSchedule } from './types'

/** NUL characters and broken surrogate halves, which PostgreSQL refuses inside JSON, and the two characters XML forbids (they make a workbook unreadable). */
const UNSTORABLE = /[\u0000\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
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

/** The file is UTF-16, by its byte-order mark or its pattern of zero bytes. */
export const isUtf16 = (data: Buffer): boolean => (data.length >= 2 && ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff))) || bareUtf16(data) !== null

/**
 * Decodes a text file: UTF-16 by its byte-order mark (or its pattern of zero bytes), UTF-8, else
 * Windows-1252 (how P6 writes XER and Excel writes "CSV"; see xer-codec.ts). NUL characters are removed.
 */
export const decodeText = (data: Buffer): string => storableText(decodeRaw(data))

function decodeRaw(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2))
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2))
  const bare = bareUtf16(data)
  if (bare) return new TextDecoder(bare).decode(data)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^\ufeff/, '')
  } catch {
    return decodeCp1252(data)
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

/** P6 and MS Project keep names under 260 characters. A longer one is a mistake or an attack, and every report, search and export reads names. */
const MAX_NAME = 2000, MAX_WARNING = 5000
const cut = (s: string, max: number) => (s.length > max ? storableText(`${s.slice(0, max)}…`) : s)

/** Cuts names no schedule needs to a length that can be shown, in place, and records it. */
function cutLongNames(parsed: ParsedSchedule): void {
  const long = parsed.activities.filter(a => a.name.length > MAX_NAME || (a.wbs?.length ?? 0) > MAX_NAME)
  for (const a of long) { a.name = cut(a.name, MAX_NAME); if (a.wbs) a.wbs = cut(a.wbs, MAX_NAME) }
  for (const n of parsed.wbsNodes ?? []) n.name = cut(n.name, MAX_NAME)
  parsed.projectName = cut(parsed.projectName, MAX_NAME)
  parsed.warnings = parsed.warnings.map(w => cut(w, MAX_WARNING))
  if (!long.length) return
  const report = parsed.exceptions ??= emptyReport('import', parsed.sourceType)
  report.records.unshift({
    direction: 'import', format: report.format, severity: 'loss', entity: 'activity', field: 'Long names', count: long.length, examples: long.slice(0, 5).map(a => a.activityId.slice(0, 80)), disposition: 'converted',
    message: `Names or WBS paths longer than ${MAX_NAME.toLocaleString('en-US')} characters were cut`,
  })
}

/**
 * Removes characters the database cannot store from every text of a parsed file, in place, and records it. `source` is
 * the text file it was read from: decodeText has already removed some there, which are counted with their activities.
 */
export function cleanParsedText<T extends ParsedSchedule>(parsed: T, source?: Buffer): T {
  let removed = 0
  const examples: string[] = []
  const example = (owner?: string) => { if (owner && examples.length < 5 && !examples.includes(owner)) examples.push(owner) }
  if (source && ['\u0000', '\ufffe', '\uffff'].some(c => source.includes(c))) {
    const ids = new Set(parsed.activities.map(a => a.activityId))
    for (const line of decodeRaw(source).split(/\r?\n/)) {
      const text = storableText(line)
      if (text === line) continue
      removed += line.length - text.length
      example(text.split(/[\t,;"<>]/).find(cell => ids.has(cell.trim()))?.trim())
    }
  }
  const clean = (v: unknown, owner?: string): unknown => {
    if (typeof v === 'string') {
      const out = storableText(v)
      if (out !== v) { removed += v.length - out.length; example(owner) }
      return out
    }
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = clean(v[i], owner); return v }
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      for (const k of Object.keys(o)) {
        const key = storableText(k), value = clean(o[k], owner)
        if (key !== k) { delete o[k]; removed += k.length - key.length }
        o[key] = value
      }
    }
    return v
  }
  for (const a of parsed.activities) clean(a, storableText(String(a.activityId ?? '')))
  for (const k of Object.keys(parsed) as (keyof ParsedSchedule)[]) if (k !== 'activities') (parsed as unknown as Record<string, unknown>)[k] = clean(parsed[k])
  cutLongNames(parsed)
  if (!removed) return parsed
  const report = parsed.exceptions ?? emptyReport('import', parsed.sourceType)
  report.records.unshift({
    direction: 'import', format: report.format, severity: 'warning', entity: 'other', field: 'text', count: removed, examples, disposition: 'dropped',
    message: 'Unreadable control characters were removed from names and other text.',
  })
  parsed.exceptions = report
  return parsed
}
