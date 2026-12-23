// The list of files in a ZIP (.xlsx, .docx, .pptx), read from its directory without unpacking anything.

/** Names and unpacked sizes from the ZIP directory; null when there is no readable directory. */
export function zipEntries(buffer: Buffer): { name: string; size: number }[] | null {
  const EOCD = 0x06054b50, ENTRY = 0x02014b50
  let end = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i--) if (buffer.readUInt32LE(i) === EOCD) { end = i; break }
  if (end < 0) return null
  const count = buffer.readUInt16LE(end + 10)
  let at = buffer.readUInt32LE(end + 16)
  const out: { name: string; size: number }[] = []
  for (let n = 0; n < count; n++) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== ENTRY) return null
    const nameLen = buffer.readUInt16LE(at + 28), extraLen = buffer.readUInt16LE(at + 30), commentLen = buffer.readUInt16LE(at + 32)
    out.push({ name: buffer.toString('latin1', at + 46, at + 46 + nameLen).toLowerCase().replace(/\\/g, '/'), size: buffer.readUInt32LE(at + 24) })
    at += 46 + nameLen + extraLen + commentLen
  }
  return out
}
