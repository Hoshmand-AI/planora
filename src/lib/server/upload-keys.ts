// The keys update series are filed under, and the turns uploads of one project take.
//
// A project is filed under the Project ID in its file. One kept separate although its Project ID is in use gets a
// key of its own: the Project ID, "#" and the first 12 digits of its first file's SHA-256.

import { ApiError } from './api'

const FORK = /#[0-9a-f]{12}(-\d+)?$/
/** Counts characters as Postgres does: a character outside the basic plane is one, not two. */
const cut = (key: string) => Array.from(key).slice(0, 100).join('')
/**
 * The Project ID part all projects filed under one Project ID have in common; BASE_KEY_SQL in db.ts is the same rule.
 * Every such ending goes, because a Project ID can itself end in one.
 */
export const baseProjectKey = (key: string): string => cut(key.replace(/(#[0-9a-f]{12}(-\d+)?)+$/, ''))
export const isForkOf = (key: string | null | undefined, fileKey: string): boolean => !!key && key !== fileKey && FORK.test(key) && key.replace(FORK, '') === cut(fileKey)
export function separateKey(fileKey: string, sha256: string, taken: Set<string | null | undefined>): string {
  const base = `${cut(fileKey)}#${sha256.slice(0, 12)}`
  let key = base
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`
  return key
}

/* ─── Turns ─────────────────────────────────────────── */

const queues = new Map<string, Promise<void>>()
/** How long an upload waits for the others of its project before it gives up. */
export const TURN_BUDGET_MS = 120_000
const busy = () => new ApiError(409, 'Other uploads of this project are being saved. Try again in a moment.', 'series_busy')

/**
 * Uploads of one project on this server are measured and saved one after the other, in the order they arrived, so none
 * is calculated against a series that is about to change. Servers beside this one are kept apart by the database lock;
 * losing that race is what `retry` waits for.
 */
export class UploadTurn {
  private held: { key: string; free: () => void } | null = null
  private readonly deadline: number
  constructor(budgetMs = TURN_BUDGET_MS) { this.deadline = Date.now() + budgetMs }

  async take(key: string): Promise<void> {
    if (this.held?.key === key) return
    this.done()
    const before = queues.get(key) ?? Promise.resolve()
    let release = () => {}
    const mine = new Promise<void>(r => { release = r })
    const tail = before.then(() => mine)
    queues.set(key, tail)
    this.held = { key, free: () => { release(); void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) }) } }
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<true>(r => { timer = setTimeout(() => r(true), Math.max(0, this.deadline - Date.now())) })
    const gaveUp = await Promise.race([before.then(() => false), late])
    clearTimeout(timer)
    if (gaveUp) { this.done(); throw busy() }
  }

  /** Another server saved first: waits a moment, a different one each time, and keeps this server's turn. */
  async retry(): Promise<void> {
    if (Date.now() >= this.deadline) throw busy()
    await new Promise(r => setTimeout(r, 50 + Math.random() * 450))
  }

  done(): void { this.held?.free(); this.held = null }
}
