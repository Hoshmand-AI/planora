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
