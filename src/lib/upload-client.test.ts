import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import { gunzipSync } from 'zlib'
import { findUpload, phaseText, prepareUpload, sizeHint, uploadsOf, UploadTooLarge, withFile } from './upload-client'

const MB = 1024 * 1024
const text = 'A1000\tErect structural steel\r\n'.repeat(60_000)

describe('preparing a schedule for sending', () => {
  it('compresses a large text file, so one over the request limit still goes through, and fingerprints the original', async () => {
    const file = new File([text], 'big.xer')
    const p = await prepareUpload(file, { file: 25 * MB, sent: MB })
    expect(file.size).toBeGreaterThan(MB)
    expect(p.gzip).toBe(true)
    expect(p.body.size).toBeLessThan(file.size / 10)
    expect(gunzipSync(Buffer.from(await p.body.arrayBuffer())).toString()).toBe(text)
    expect(p.sha256).toBe(createHash('sha256').update(text).digest('hex'))
    const form = withFile(new FormData(), file.name, p)
    expect((form.get('file') as File).name).toBe('big.xer')
    expect(form.get('fileEncoding')).toBe('gzip')
  })
  it('sends small files, already packed formats, and anything in a browser without compression as they are', async () => {
    const l = { file: 25 * MB, sent: 25 * MB }
    expect((await prepareUpload(new File(['x'], 'a.xer'), l)).gzip).toBe(false)
    expect((await prepareUpload(new File([text], 'a.xlsx'), l)).gzip).toBe(false)
    vi.stubGlobal('CompressionStream', undefined)
    try { expect((await prepareUpload(new File([text], 'a.xer'), l)).gzip).toBe(false) } finally { vi.unstubAllGlobals() }
  })
  it('says a file is too large before sending it', async () => {
    await expect(prepareUpload(new File([text], 'a.xer'), { file: MB, sent: MB })).rejects.toThrow(/limit is 1 MB/)
    await expect(prepareUpload(new File([text], 'a.pdf'), { file: 25 * MB, sent: MB })).rejects.toBeInstanceOf(UploadTooLarge)
  })
  it('states the accepted size', () => {
    expect(sizeHint({ file: 25 * MB, sent: 25 * MB })).toBe('Up to 25 MB.')
    expect(sizeHint({ file: 25 * MB, sent: 4.4375 * MB })).toBe('Up to 25 MB; PDF and Office files up to 4.4 MB.')
  })
})

describe('after a lost connection', () => {
  it('finds the upload once it is saved, through failed requests', async () => {
    const answers = [() => Promise.reject(new Error('offline')), async () => Response.json({ schedules: [] }), async () => Response.json({ schedules: [{ id: 's1' }] })]
    const get = vi.fn(async () => answers.shift()!())
    expect(await findUpload('ab', [], { waitMs: 0, get: get as unknown as typeof fetch })).toEqual({ id: 's1' })
    expect(get).toHaveBeenCalledTimes(3)
  })
  it('gives up when it is not there, and never guesses without a fingerprint', async () => {
    expect(await findUpload('ab', [], { tries: 2, waitMs: 0, get: (async () => Response.json({ schedules: [] })) as unknown as typeof fetch })).toBeNull()
    expect(await findUpload(null, [])).toBeNull()
  })
  it('does not take an upload made before this one for it', async () => {
    const has = (...ids: string[]) => vi.fn(async () => Response.json({ schedules: ids.map(id => ({ id })) })) as unknown as typeof fetch
    const before = await uploadsOf('ab', has('old'))
    expect(before).toEqual(['old'])
    expect(await findUpload('ab', before, { tries: 2, waitMs: 0, get: has('old') })).toBeNull()
    expect(await findUpload('ab', before, { tries: 2, waitMs: 0, get: has('new', 'old') })).toEqual({ id: 'new' })
  })
  it('does not guess when it is not known what was there before', async () => {
    expect(await uploadsOf('ab', (async () => { throw new Error('offline') }) as unknown as typeof fetch)).toBeNull()
    expect(await uploadsOf(null)).toBeNull()
    const get = vi.fn()
    expect(await findUpload('ab', null, { get })).toBeNull()
    expect(get).not.toHaveBeenCalled()
  })
  it('names each step', () => {
    expect([{ step: 'sending', percent: 40 } as const, { step: 'calculating' } as const].map(phaseText)).toEqual(['Sending… 40%', 'Calculating and saving…'])
  })
})
