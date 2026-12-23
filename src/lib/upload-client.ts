// Sending a schedule from the browser: text files are compressed first (a P6 file gets about ten times smaller), the
// size is checked before anything is sent, sending reports how far it is, and when the connection drops the upload is
// looked up by the file's fingerprint instead of being called a failure.

import { FILE_ENCODING_FIELD, formatMb, isCompressible, tooLargeMessage } from '@/lib/upload-limit'

export interface UploadLimits { /** Largest file RunF9 reads */ file: number; /** Largest that one request may carry here */ sent: number }
export type UploadPhase = { step: 'preparing' } | { step: 'sending'; percent: number } | { step: 'calculating' } | { step: 'checking' }

/** Below this, compressing saves nothing worth the wait. */
const COMPRESS_FROM_BYTES = 256 * 1024

export class UploadTooLarge extends Error {}

const read = (stream: ReadableStream<Uint8Array>) => new Response(stream as unknown as BodyInit).blob()

/** What is sent for a file, and the SHA-256 of the original bytes (null where the browser offers no hashing: plain http). */
export async function prepareUpload(file: File, limits: UploadLimits): Promise<{ body: Blob; gzip: boolean; sha256: string | null }> {
  if (file.size > limits.file) throw new UploadTooLarge(tooLargeMessage('schedule', limits.file))
  const subtle = globalThis.crypto?.subtle
  const sha256 = subtle ? Array.from(new Uint8Array(await subtle.digest('SHA-256', await file.arrayBuffer())), b => b.toString(16).padStart(2, '0')).join('') : null
  let body: Blob = file, gzip = false
  if (isCompressible(file.name) && file.size >= COMPRESS_FROM_BYTES && typeof CompressionStream !== 'undefined') {
    const packed = await read(file.stream().pipeThrough(new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)).catch(() => null)
    if (packed && packed.size < file.size) { body = packed; gzip = true }
  }
  if (body.size > limits.sent) throw new UploadTooLarge(tooLargeMessage('schedule', limits.sent))
  return { body, gzip, sha256 }
}

/** The accepted size in words, for the file field. */
export const sizeHint = (l: UploadLimits | null): string =>
  !l ? '' : l.sent < l.file ? `Up to ${formatMb(l.file)}; PDF and Office files up to ${formatMb(l.sent)}.` : `Up to ${formatMb(l.file)}.`

export type SendResult = { kind: 'answer'; status: number; data: Record<string, unknown> } | { kind: 'too_large' } | { kind: 'unknown' }

/**
 * Posts the form. `unknown`: the connection dropped or a gateway answered instead of RunF9, so the upload may still
 * finish. (XMLHttpRequest, because fetch cannot report how much has been sent.)
 */
export function sendUpload(url: string, form: FormData, onPhase: (p: UploadPhase) => void): Promise<SendResult> {
  return new Promise(resolve => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.upload.onprogress = e => { if (e.lengthComputable && e.loaded < e.total) onPhase({ step: 'sending', percent: Math.floor((e.loaded / e.total) * 100) }) }
    xhr.upload.onload = () => onPhase({ step: 'calculating' })
    xhr.onload = () => {
      let data: unknown = null
      try { data = JSON.parse(xhr.responseText) } catch { /* the hosting platform's own page */ }
      if (data && typeof data === 'object') resolve({ kind: 'answer', status: xhr.status, data: data as Record<string, unknown> })
      else resolve(xhr.status === 413 ? { kind: 'too_large' } : { kind: 'unknown' })
    }
    xhr.onerror = xhr.onabort = xhr.ontimeout = () => resolve({ kind: 'unknown' })
    onPhase({ step: 'sending', percent: 0 })
    xhr.send(form)
  })
}

export interface FoundUpload { id: string; name: string; version: string; uploadedAt: string }
const listed = async (sha256: string, get: typeof fetch): Promise<FoundUpload[] | null> => {
  const d = await get(`/api/schedules?sha256=${sha256}`).then(r => (r.ok ? r.json() : null)).catch(() => null) as { schedules?: FoundUpload[] } | null
  return d?.schedules ?? null
}
/** The uploads RunF9 has of a file before it is sent; null when that is not known. */
export const uploadsOf = async (sha256: string | null, get: typeof fetch = fetch): Promise<string[] | null> =>
  sha256 ? (await listed(sha256, get))?.map(u => u.id) ?? null : null
/**
 * Asks for the file's upload every few seconds until it is there or the time is up. Only one that was not there
 * `before` counts: the same file may have been uploaded earlier, to another project. Without that list there is no telling.
 */
export async function findUpload(sha256: string | null, before: string[] | null, o: { tries?: number; waitMs?: number; get?: typeof fetch } = {}): Promise<FoundUpload | null> {
  if (!sha256 || !before) return null
  const { tries = 20, waitMs = 3000, get = fetch } = o
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise(r => setTimeout(r, waitMs))
    const found = (await listed(sha256, get))?.find(u => !before.includes(u.id))
    if (found) return found
  }
  return null
}

/** One line for the button while an upload runs. */
export const phaseText = (p: UploadPhase): string =>
  p.step === 'preparing' ? 'Preparing the file…'
    : p.step === 'sending' ? (p.percent > 0 ? `Sending… ${p.percent}%` : 'Sending…')
      : p.step === 'calculating' ? 'Calculating and saving…' : 'Checking your upload…'

/** Sets the prepared file on the form the way the server reads it. */
export function withFile(form: FormData, name: string, prepared: { body: Blob; gzip: boolean }): FormData {
  form.set('file', prepared.body, name)
  if (prepared.gzip) form.set(FILE_ENCODING_FIELD, 'gzip'); else form.delete(FILE_ENCODING_FIELD)
  return form
}
