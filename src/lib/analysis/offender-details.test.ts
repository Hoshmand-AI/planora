import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseXER } from '@/lib/parsers/xer-parser'
import type { Schedule } from '@/lib/db'
import { analyzableFromDb } from '@/lib/planning/service'
import { runDcma } from './dcma'
import { offenderDetails, offendingLinks } from './offender-details'

describe('what a check found', () => {
  const p = parseXER(fs.readFileSync(path.join(__dirname, '../parsers/__fixtures__/sample.xer'), 'latin1'), 's1')
  // The sample has few of these, so a lead, a lag and an SS link are put on its open work.
  const open = p.activities.filter(a => a.activityType === 'task' && !a.actualFinish && a.status !== 'complete')
  const rels = p.relationships.map((r, i) => ({ ...r, ...(open.some(a => a.id === r.successorId) ? (i % 3 === 0 ? { lag: -2 } : i % 3 === 1 ? { lag: 3 } : { type: 'SS' as const }) : {}) }))
  const dcma = runDcma(analyzableFromDb({ dataDate: p.dataDate, projectStart: p.projectStart, projectFinish: null, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId } as unknown as Schedule, p.activities, rels))
  const links = offendingLinks(p.activities, rels)
  it.each([2, 3, 4] as const)('check %i lists exactly the links it counted', id => {
    const c = dcma.checks.find(x => x.id === id)!
    expect(links[id].length).toBeGreaterThan(0)
    expect([...new Set(links[id].map(l => l.to))].sort()).toEqual([...new Set(c.offenders)].sort())
  })
  it('names every activity a check lists', () => {
    const codes = dcma.checks.flatMap(c => c.offenders), d = offenderDetails(p.activities, codes)
    for (const c of codes) expect(d[c]?.name).toBeTruthy()
    expect(offenderDetails(p.activities, ['NOPE'])).toEqual({})
  })
})
