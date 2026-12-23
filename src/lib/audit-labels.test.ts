import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { ACTION_LABELS, actionLabel, AUDIT_FILTERS } from './audit-labels'

/** Actions whose name is put together or passed on when the code runs, so the search below does not see them. */
const PASSED_ON = [
  // savePlan() in src/lib/db.ts writes `plan.${entry.action}` for each entry of the plan's own log.
  'plan.answer', 'plan.note', 'plan.generate', 'plan.generate_fresh', 'plan.review', 'plan.publish', 'plan.decision', 'plan.recovery', 'plan.ai_suggest', 'plan.override:duration', 'plan.override:undo',
  // PATCH /api/schedules passes them to change().
  'schedule.data_date', 'schedule.relabel', 'schedule.baseline_choice', 'schedule.classification', 'schedule.origin', 'schedule.history', 'schedule.progress_mode', 'schedule.finish_milestone', 'schedule.required_finish', 'schedule.baseline', 'schedule.tag',
  'document.requirement_confirmed', 'document.requirement_dismissed',
  'tia.accept', 'tia.reject', 'tia.event_update',
]
/** Sent to a customer's webhook, never written to the audit log. */
const NOT_AUDITED = ['webhook.test']

const written = (() => {
  const found = new Set(PASSED_ON)
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.tsx?$/.test(p) && !/\.test\.ts$/.test(p)) {
        for (const line of fs.readFileSync(p, 'utf8').matchAll(/\baction:([^\n]*)/g)) for (const m of line[1].matchAll(/'([a-z]+\.[a-z_]+)'/g)) found.add(m[1])
      }
    }
  }
  walk(path.join(process.cwd(), 'src'))
  return [...found].filter(a => !NOT_AUDITED.includes(a)).sort()
})()

describe('the audit log names what it shows', () => {
  it('finds the recorded actions', () => expect(written.length).toBeGreaterThan(130))
  it('every recorded action has a name', () => expect(written.filter(a => actionLabel(a) === a)).toEqual([]))
  it('every recorded action is in a group of the filter', () => {
    const groups = AUDIT_FILTERS.map(([f]) => f).filter(Boolean)
    expect([...written, ...Object.keys(ACTION_LABELS)].filter(a => !groups.some(g => a.startsWith(g)))).toEqual([])
  })
})
