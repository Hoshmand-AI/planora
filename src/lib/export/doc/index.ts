// One entry for every written report's file: PDF (the main format), Word, or the Markdown text.

import { markText } from '../markings'
import { renderDocumentDocx } from './docx'
import { renderDocumentPdf, type DocumentMeta } from './pdf'
import { unmarkText } from './blocks'

export type { DocumentMeta } from './pdf'
export const DOCUMENT_FORMATS = ['pdf', 'docx', 'md'] as const
export type DocumentFormat = typeof DOCUMENT_FORMATS[number]
export const isDocumentFormat = (f: unknown): f is DocumentFormat => typeof f === 'string' && (DOCUMENT_FORMATS as readonly string[]).includes(f)
export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export interface RenderedDocument { body: Buffer; type: string; ext: DocumentFormat }

/** `markdown` may or may not carry the marking lines already; the file carries `meta.marking` either way. */
export async function renderDocument(format: DocumentFormat, markdown: string, meta: DocumentMeta): Promise<RenderedDocument> {
  if (format === 'pdf') return { body: Buffer.from(await renderDocumentPdf(markdown, meta)), type: 'application/pdf', ext: 'pdf' }
  if (format === 'docx') return { body: renderDocumentDocx(markdown, meta), type: DOCX_TYPE, ext: 'docx' }
  return { body: Buffer.from(markText(unmarkText(markdown), meta.marking ?? null), 'utf8'), type: 'text/markdown; charset=utf-8', ext: 'md' }
}

/** "Prepared 12/23/2026 by Ana Rivera, Alpha Builders" */
export function preparedLine(date: string, name: string | null | undefined, org: string | null | undefined): string {
  const who = [name, org].filter(Boolean).join(', ')
  return `Prepared ${date}${who ? ` by ${who}` : ''}`
}
