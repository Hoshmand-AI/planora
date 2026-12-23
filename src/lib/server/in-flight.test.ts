import { describe, expect, it } from 'vitest'
import { inFlight } from './in-flight'

describe('identical work that is already running', () => {
  it('is done once while it runs, and again afterwards', async () => {
    const share = inFlight<number>()
    let runs = 0
    const work = async () => { runs++; await new Promise(r => setTimeout(r, 5)); return runs }
    expect(await Promise.all([share('a', work), share('a', work), share('b', work)])).toEqual([2, 2, 2])
    expect(runs).toBe(2)
    await share('a', work)
    expect(runs).toBe(3)
  })
  it('a failure is not handed to the next caller', async () => {
    const share = inFlight<string>()
    await expect(share('a', async () => { throw new Error('no') })).rejects.toThrow('no')
    expect(await share('a', async () => 'ok')).toBe('ok')
  })
})
