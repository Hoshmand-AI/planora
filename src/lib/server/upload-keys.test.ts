import { describe, expect, it } from 'vitest'
import { baseProjectKey, isForkOf, separateKey, UploadTurn } from './upload-keys'

const sha = 'ab'.repeat(32)
describe('keys of projects that share a Project ID', () => {
  it('a separate project is recognised by the Project ID it came from', () => {
    const key = separateKey('p1', sha, new Set(['p1']))
    expect(key).toBe('p1#abababababab')
    expect(isForkOf(key, 'p1')).toBe(true)
    expect(baseProjectKey(key)).toBe('p1')
    const second = separateKey('p1', sha, new Set(['p1', key]))
    expect(second).toBe('p1#abababababab-2')
    expect(isForkOf(second, 'p1')).toBe(true)
  })
  it('a Project ID that contains # is not one', () => {
    expect(isForkOf('site #2', 'site')).toBe(false)
    expect(baseProjectKey('site #2')).toBe('site #2')
    expect(isForkOf('p10', 'p1')).toBe(false)
  })
  it('long names keep their separate projects', () => {
    const long = 'x'.repeat(120)
    expect(isForkOf(separateKey(long, sha, new Set()), long)).toBe(true)
  })
  it('a Project ID that itself ends in # and 12 hex digits shares its base with its separate projects', () => {
    const id = 'abc#0123456789ab', key = separateKey(id, sha, new Set([id]))
    expect(isForkOf(key, id)).toBe(true)
    expect(baseProjectKey(key)).toBe(baseProjectKey(id))
  })
  it('counts an emoji as one character, as the database does', () => {
    const name = `\u{1F6A7}\u{1F6A7} ${'x'.repeat(110)}`
    expect(Array.from(baseProjectKey(name))).toHaveLength(100)
    expect(isForkOf(separateKey(name, sha, new Set()), name)).toBe(true)
  })
})

describe('turns', () => {
  it('uploads of one project go one after the other, others at once', async () => {
    const log: string[] = []
    const a = new UploadTurn(), b = new UploadTurn(), c = new UploadTurn(), other = new UploadTurn()
    await a.take('k')
    const wait = [b, c].map((t, i) => t.take('k').then(() => { log.push(`${i}`); t.done() }))
    await other.take('z')
    expect(log).toEqual([])
    a.done()
    await Promise.all(wait)
    expect(log).toEqual(['0', '1'])
  })
  it('gives up after its time without letting the next one in early', async () => {
    const a = new UploadTurn(), b = new UploadTurn(20), c = new UploadTurn()
    await a.take('g')
    let in3 = false
    const third = b.take('g').catch(e => { expect(e.code).toBe('series_busy'); return 'busy' })
    const last = c.take('g').then(() => { in3 = true })
    expect(await third).toBe('busy')
    await new Promise(r => setTimeout(r, 5))
    expect(in3).toBe(false)
    a.done()
    await last
    expect(in3).toBe(true)
    await expect(b.retry()).rejects.toThrow(/Other uploads/)
  })
})
