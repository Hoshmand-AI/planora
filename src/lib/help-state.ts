// What a member has seen or put away: the newest update they read and the first-steps card. Pure, unit tested.

import type { ProductUpdate } from '@/lib/product-card'

export interface HelpState { updateSeen?: string; checksSeen?: boolean; stepsDismissed?: boolean }

export const updateKey = (u: ProductUpdate) => `${u.date}|${u.title}`

/**
 * True when there is an update the member has not read. Someone who has never opened "What's new" is told only
 * about what shipped after they joined: a new account does not start with a dot.
 */
export function hasUnread(updates: ProductUpdate[], state: HelpState, joinedAt: string | null): boolean {
  const newest = updates[0]
  if (!newest) return false
  if (state.updateSeen) return state.updateSeen !== updateKey(newest)
  return !!joinedAt && newest.date > joinedAt.slice(0, 10)
}

export type StepId = 'questions' | 'checks' | 'compare' | 'export' | 'feedback'
export interface Step { id: StepId; done: boolean; note?: string }

export function firstSteps(f: { questionsLeft: number; checksSeen: boolean; uploads: number; exported: boolean; feedback: boolean }): Step[] {
  return [
    { id: 'questions', done: f.questionsLeft === 0, ...(f.questionsLeft ? { note: `${f.questionsLeft} left` } : {}) },
    { id: 'checks', done: f.checksSeen },
    { id: 'compare', done: f.uploads >= 2 },
    { id: 'export', done: f.exported },
    { id: 'feedback', done: f.feedback },
  ]
}
