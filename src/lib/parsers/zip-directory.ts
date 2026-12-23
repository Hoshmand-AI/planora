// The files in a ZIP (.xlsx, .docx, .pptx), read from its directory. Sizes there are what the archive claims;
// unpackZip counts what really comes out.

import { inflateRawSync } from 'zlib'

interface Entry { name: string; size: number; packed: number; method: number; at: number }

/** The archive's directory and where its files begin (bytes before the archive shift every position); null when there is none to read. */
function directory(buffer: Buffer): { entries: Entry[]; shift: number } | null {
  const EOCD = 0x06054b50, ENTRY = 0x02014b50
  let end = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i--) if (buffer.readUInt32LE(i) === EOCD) { end = i; break }
  if (end < 0) return null
  const count = buffer.readUInt16LE(end + 10), start = buffer.readUInt32LE(end + 16)
  const shift = Math.max(0, end - start - buffer.readUInt32LE(end + 12))
  const signedAt = (at: number) => at + 4 <= buffer.length && buffer.readUInt32LE(at) === ENTRY
  let at = !signedAt(start) && signedAt(start + shift) ? start + shift : start
  const entries: Entry[] = []
  for (let n = 0; n < count; n++) {
    if (at + 46 > buffer.length || !signedAt(at)) return null
    const nameLen = buffer.readUInt16LE(at + 28), extraLen = buffer.readUInt16LE(at + 30), commentLen = buffer.readUInt16LE(at + 32)
    entries.push({
      name: buffer.toString('latin1', at + 46, at + 46 + nameLen).replace(/\\/g, '/'), method: buffer.readUInt16LE(at + 10),
      packed: buffer.readUInt32LE(at + 20), size: buffer.readUInt32LE(at + 24), at: buffer.readUInt32LE(at + 42),
    })
    at += 46 + nameLen + extraLen + commentLen
  }
  return { entries, shift }
}

/** Names (in lower case) and the unpacked sizes the ZIP directory states, without unpacking anything; null when there is no readable directory. */
export const zipEntries = (buffer: Buffer): { name: string; size: number }[] | null =>
  directory(buffer)?.entries.map(e => ({ name: e.name.toLowerCase(), size: e.size })) ?? null

export class ZipTooLarge extends Error {}

/** The files `wanted` accepts, unpacked. Throws ZipTooLarge once more than `maxBytes` came out, whatever sizes the archive states; null when it is no readable ZIP. */
export function unpackZip(buffer: Buffer, wanted: (name: string) => boolean, maxBytes: number): Map<string, Buffer> | null {
  const dir = directory(buffer)
  if (!dir) return null
  const out = new Map<string, Buffer>()
  let left = maxBytes
  for (const e of dir.entries) {
    const name = e.name.replace(/^\//, '')
    if (!wanted(name) || out.has(name)) continue
    const at = [e.at, e.at + dir.shift].find(p => p + 30 <= buffer.length && buffer.readUInt32LE(p) === 0x04034b50)
    if (at === undefined || (e.method !== 0 && e.method !== 8)) return null
    const from = at + 30 + buffer.readUInt16LE(at + 26) + buffer.readUInt16LE(at + 28), packed = buffer.subarray(from, from + e.packed)
    let data = packed
    if (e.method === 8) {
      try { data = inflateRawSync(packed, { maxOutputLength: Math.max(1, left) }) } catch (err) {
        if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw new ZipTooLarge()
        return null
      }
    }
    if ((left -= data.length) < 0) throw new ZipTooLarge()
    out.set(name, data)
  }
  return out
}
