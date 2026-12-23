import { createHash } from 'crypto'

// Identical work asked for while it is already running is done once. Nothing is kept after it settles, so an
// answer is never older than the request that shares it; a failure is not shared with the next caller.

export function inFlight<T>(): (key: string, work: () => Promise<T>) => Promise<T> {
  const running = new Map<string, Promise<T>>()
  return (key, work) => {
    const have = running.get(key)
    if (have) return have
    const p = work().finally(() => { running.delete(key) })
    running.set(key, p)
    return p
  }
}

/**
 * What an answer was worked out from, for its key. A kept or shared answer must name everything it used that differs
 * between callers or changes later (firm history is read within the caller's workspace walls), or it reaches the wrong person.
 */
export const fingerprint = (used: unknown): string => createHash('sha256').update(JSON.stringify(used) ?? '').digest('hex')
