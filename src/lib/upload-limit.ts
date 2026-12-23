// Upload size limits that hold where the app actually runs.
//
// Vercel Functions reject a request body over 4.5 MB before the app sees it (413
// FUNCTION_PAYLOAD_TOO_LARGE, a plain-text platform page). So on Vercel the effective file limit is
// a little under that (multipart framing and the other form fields share the body); self-hosted and
// on-prem servers keep the app's own, larger limits. Text schedules (XER, XML, CSV) are compressed in the
// browser before they are sent, about 10 times smaller, so in practice they reach the app's own limit;
// files imported from connected cloud storage never pass through the request body and always do.

/** Largest request body Vercel Functions accept. */
export const VERCEL_BODY_LIMIT_BYTES = 4.5 * 1024 * 1024
/** Room left for multipart boundaries and the other form fields. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024

/** Largest schedule file RunF9 reads. */
export const MAX_SCHEDULE_BYTES = 25 * 1024 * 1024
/** Form field that says the file was compressed by the browser, and its one value. */
export const FILE_ENCODING_FIELD = 'fileEncoding'
/** Schedule files that are plain text, so compressing them is worth it. */
export const isCompressible = (fileName: string) => /\.(xer|xml|pmxml|csv)$/i.test(fileName)

/** The file size an upload can really have here: `appLimit`, capped below the platform's body limit on Vercel. */
export function effectiveUploadLimit(appLimit: number, env: Record<string, string | undefined> = process.env): number {
  return env.VERCEL ? Math.min(appLimit, VERCEL_BODY_LIMIT_BYTES - MULTIPART_OVERHEAD_BYTES) : appLimit
}

/** "4.4 MB", "25 MB" */
export function formatMb(bytes: number): string {
  const mb = bytes / 1024 / 1024
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`
}

/** What to tell someone whose upload was refused for size (also used when the platform answers 413 with no JSON). */
export function tooLargeMessage(kind: 'schedule' | 'document', limitBytes?: number): string {
  const limit = limitBytes ? ` (the limit is ${formatMb(limitBytes)})` : ''
  return kind === 'schedule'
    ? `This file is too large to upload${limit}. Export only this project from P6 or MS Project, without other projects, unused codes or baselines you don't need, and try again; for larger files, contact support.`
    : `This file is too large to upload${limit}. Split it (for example by specification section) and upload the parts.`
}
