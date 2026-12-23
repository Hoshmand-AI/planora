// What a member has seen or put away: the newest update they read and the first-steps card. Pure, unit tested.

import type { ProductUpdate } from '@/lib/product-card'

export interface HelpState { updateSeen?: string; checksSeen?: boolean; compareSeen?: boolean; stepsDismissed?: boolean }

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
export interface Step { id: StepId; done: boolean; note?: string; /** compare: there are two uploads to compare */ ready?: boolean; /** export: the program the file came from (none for a spreadsheet or PDF) */ to?: 'P6' | 'Microsoft Project' }

/** The program an upload came from, and the exports that take it back there; a spreadsheet or PDF can go to
 * any, so every export counts (null; the original file is not logged as one). The monthly package holds the P6 file. */
export function exportStep(source: string): { to?: Step['to']; formats: string[] | null } {
  if (source === 'ms_xml') return { to: 'Microsoft Project', formats: ['xml'] }
  if (source === 'p6_xer' || source === 'p6_xml') return { to: 'P6', formats: ['xer', 'xlsx-p6', 'xlsx-import', 'package'] }
  return { formats: null }
}

export function firstSteps(f: { exportTo?: Step['to']; questionsLeft: number; checksSeen: boolean; uploads: number; compared: boolean; exported: boolean; feedback: boolean }): Step[] {
  return [
    { id: 'questions', done: f.questionsLeft === 0, ...(f.questionsLeft ? { note: `${f.questionsLeft} left` } : {}) },
    { id: 'checks', done: f.checksSeen },
    { id: 'compare', done: f.uploads >= 2 && f.compared, ready: f.uploads >= 2 },
    { id: 'export', done: f.exported, ...(f.exportTo ? { to: f.exportTo } : {}) },
    { id: 'feedback', done: f.feedback },
  ]
}

/** Pages that are about one uploaded schedule: every dashboard page except the ones named here. */
export const isProjectPath = (page: string | null | undefined): boolean =>
  !!page && /^\/dashboard\/./.test(page) && !/^\/dashboard\/(account|org|plan|programs|history|platform|help|portfolio|today)(\/|$)/.test(page)

export interface FeedbackRoute { emailed: boolean; address: string | null; deployment: 'commercial_cloud' | 'on_prem' | 'airgapped'; readable: boolean }
/** null: not known yet. failed: the server could not be asked. */
export type MarkingCheck = { restricted: boolean; because: string | null } | 'failed' | null

/** What the dialog says about where a message goes. It never promises an email before the marking is known. */
export function whereItGoes(f: FeedbackRoute, check: MarkingCheck, email: string | null | undefined): string {
  const nobody = 'Nobody is set up to read feedback on this installation yet; tell the person who runs it.'
  const careful = 'Do not write controlled information here.'
  if (!check) return `Checking the security marking. ${careful}`
  if (check === 'failed') return `RunF9 could not check the security marking of this page. ${careful}`
  if (check.restricted) return `${check.because ?? 'This page is marked as controlled.'} No project is named and your text is not emailed: it stays in RunF9. ${careful}${f.readable ? '' : ` ${nobody}`}`
  if (f.emailed) return `Emailed to ${f.address}. The reply goes to ${email || 'your address'}.`
  if (!f.readable) return `Your message is kept here. ${nobody}`
  return f.deployment === 'commercial_cloud' ? 'Kept in RunF9, where the RunF9 team reads it.' : 'This installation does not send feedback out. Your message is kept here for the person who runs it.'
}
