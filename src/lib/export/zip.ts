// A small ZIP writer (DEFLATE, not encrypted, UTF-8 names, fixed 1980-01-01 timestamps so the same
// input always gives the same bytes). Used for the IPMDAR dataset, Word documents and the monthly
// update package.

import { crc32 as zlibCrc32, deflateRawSync } from 'zlib'

export interface ZipEntry { name: string; data: Buffer | Uint8Array | string }

let crcTable: Uint32Array | null = null
function crc32(buf: Buffer): number {
  // zlib.crc32 exists from Node 20.15 / 22.2; older runtimes use the table.
  if (typeof zlibCrc32 === 'function') return zlibCrc32(buf) >>> 0
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Pack the entries, in the order given. `level` 0 stores them as they are (for an archive that is read again at once). */
export function zipFiles(entries: ZipEntry[], level?: number): Buffer {
  if (entries.length > 0xffff) throw new Error('Too many files for a ZIP archive.')
  const FLAGS = 0x0800, METHOD = 8, VERSION = 20, DOS_TIME = 0, DOS_DATE = 0x0021
  const local: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const { name, data: raw } of entries) {
    if (!name || /[\\\u0000]/.test(name) || name.startsWith('/')) throw new Error(`Invalid ZIP entry name: ${JSON.stringify(name)}`)
    const nameBuf = Buffer.from(name, 'utf8')
    const data = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
    const comp = deflateRawSync(data, level === undefined ? {} : { level })
    const crc = crc32(data)
    if (data.length > 0xfffffffe || comp.length > 0xfffffffe || offset > 0xfffffffe) throw new Error('The files are too large for a ZIP archive without ZIP64.')
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(VERSION, 4)
    lh.writeUInt16LE(FLAGS, 6)
    lh.writeUInt16LE(METHOD, 8)
    lh.writeUInt16LE(DOS_TIME, 10)
    lh.writeUInt16LE(DOS_DATE, 12)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)
    local.push(lh, nameBuf, comp)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(VERSION, 4)        // version made by (MS-DOS attribute compatibility)
    ch.writeUInt16LE(VERSION, 6)        // version needed to extract
    ch.writeUInt16LE(FLAGS, 8)
    ch.writeUInt16LE(METHOD, 10)
    ch.writeUInt16LE(DOS_TIME, 12)
    ch.writeUInt16LE(DOS_DATE, 14)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    // extra length, comment length, disk number, internal attributes, external attributes: all zero
    ch.writeUInt32LE(offset, 42)
    central.push(ch, nameBuf)
    offset += 30 + nameBuf.length + comp.length
  }
  const centralBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, centralBuf, end])
}
