// Large answers. On Vercel a function may return at most 4.5 MB unless it streams its body, and a whole
// schedule, a rebuilt XER or an update package can be larger, so these are sent as a stream of pieces, which
// has no such limit. The bytes and the headers are the same as those of an ordinary response.

const PIECE = 256 * 1024

export function streamOf(body: Uint8Array | string): ReadableStream<Uint8Array> {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  let at = 0
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) { c.close(); return }
      c.enqueue(bytes.subarray(at, at + PIECE))
      at += PIECE
    },
  })
}
/** A file or text as a streamed response. */
export const streamed = (body: Uint8Array | string, init: ResponseInit = {}): Response => new Response(streamOf(body), init)
/** JSON as a streamed response, for answers that grow with the schedule. */
export const streamedJson = (data: unknown, init: ResponseInit = {}): Response =>
  streamed(JSON.stringify(data), { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) } })
