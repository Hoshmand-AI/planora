import { describe, expect, it, vi } from 'vitest'
import { gzipSync } from 'zlib'

// Review round 2 (M5): an import from connected storage stays inside the connection's folder.

const get = vi.fn(async () => Buffer.from('bytes'))
let prefix: string | undefined = 'runf9/'
vi.mock('./store', () => ({
  openStorageConnection: vi.fn(async () => ({ connection: { id: 'c1', name: 'Client bucket', canRead: true, location: 's3://b/runf9/', config: { prefix } }, client: { get } })),
}))

import { keyInsidePrefix, readUploadSource } from './upload-source'

const form = (key: string) => { const f = new FormData(); f.set('sourceConnectionId', 'c1'); f.set('sourceKey', key); return f }

describe('importing from connected storage', () => {
  it('knows which keys lie inside the folder', () => {
    expect(keyInsidePrefix('runf9/updates/may.xer', 'runf9/')).toBe(true)
    expect(keyInsidePrefix('other-client/contract.pdf', 'runf9/')).toBe(false)
    expect(keyInsidePrefix('runf9-private/contract.pdf', 'runf9/')).toBe(false)
    expect(keyInsidePrefix('runf9/', 'runf9/')).toBe(false)
    expect(keyInsidePrefix('anything/at/all.pdf', '')).toBe(true)
    expect(keyInsidePrefix('anything/at/all.pdf', undefined)).toBe(true)
  })

  it('refuses a file outside the folder without reading it', async () => {
    prefix = 'runf9/'; get.mockClear()
    await expect(readUploadSource(form('other-client/contract.pdf'), 'o1', 'document', 1000)).rejects.toMatchObject({ status: 400, code: 'outside_folder' })
    expect(get).not.toHaveBeenCalled()
  })

  it('reads a file inside the folder', async () => {
    prefix = 'runf9/'; get.mockClear()
    const r = await readUploadSource(form('runf9/updates/may.xer'), 'o1', 'document', 1000)
    expect(r?.fileName).toBe('may.xer')
    expect(r?.from).toEqual({ connectionId: 'c1', key: 'runf9/updates/may.xer', location: 's3://b/runf9/' })
    expect(get).toHaveBeenCalledWith('runf9/updates/may.xer', 1000)
  })

  it('reads any file when the connection has no folder', async () => {
    prefix = undefined; get.mockClear()
    expect((await readUploadSource(form('contracts/prime.pdf'), 'o1', 'document', 1000))?.fileName).toBe('prime.pdf')
  })
})

describe('what the browser sent, and the size limits', () => {
  const text = Buffer.from('ERMHDR\t19.12\n' + 'x'.repeat(5000))
  const sent = (bytes: Buffer, gzip: boolean) => { const f = new FormData(); f.set('file', new File([new Uint8Array(bytes)], 'may.xer')); if (gzip) f.set('fileEncoding', 'gzip'); return f }

  it('a compressed file is unpacked: the original name and bytes', async () => {
    const r = await readUploadSource(sent(gzipSync(text), true), 'o1', 'schedule', 10_000)
    expect(r?.fileName).toBe('may.xer')
    expect(r?.bytes.equals(text)).toBe(true)
    expect((await readUploadSource(sent(text, false), 'o1', 'schedule', 10_000))?.bytes.equals(text)).toBe(true)
  })
  it('never unpacks more than the limit, and refuses what is not a whole compressed file', async () => {
    await expect(readUploadSource(sent(gzipSync(Buffer.alloc(1_000_000)), true), 'o1', 'schedule', 10_000)).rejects.toMatchObject({ status: 413, code: 'too_large' })
    await expect(readUploadSource(sent(gzipSync(text).subarray(0, 40), true), 'o1', 'schedule', 10_000)).rejects.toMatchObject({ status: 400, code: 'damaged_upload' })
    await expect(readUploadSource(sent(text, true), 'o1', 'schedule', 10_000)).rejects.toMatchObject({ status: 400, code: 'damaged_upload' })
  })
  it('on Vercel only what passes through the request is held to its limit, not a file from connected storage', async () => {
    vi.stubEnv('VERCEL', '1')
    try {
      prefix = undefined; get.mockClear()
      const app = 25 * 1024 * 1024
      await expect(readUploadSource(sent(Buffer.alloc(4.45 * 1024 * 1024), false), 'o1', 'schedule', app)).rejects.toMatchObject({ status: 413, message: expect.stringMatching(/limit is 4\.4 MB/) })
      await readUploadSource(form('big.xer'), 'o1', 'schedule', app)
      expect(get).toHaveBeenCalledWith('big.xer', app)
    } finally { vi.unstubAllEnvs() }
  })
})
