// What the Export menu offers, and that the guide says the same.
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ExportFormats, exportFormats } from '@/components/ExportMenu'
import HelpPage from '@/app/dashboard/help/page'

// The help window brings the whole dashboard with it; the guide only opens it.
vi.mock('@/components/HelpPanel', () => ({ openHelp: () => {} }))

const ids = (...a: Parameters<typeof exportFormats>) => exportFormats(...a).map(f => f.id)
const panel = (o: { hasLogic: boolean; basis?: 'submitted' | 'scenario' }) => renderToStaticMarkup(createElement(ExportFormats, { scheduleId: 's', classification: null, basis: 'submitted', editsCount: 1, ...o }))

describe('export formats', () => {
  it('a schedule without relationships is offered only what can be made of it, and told why', () => {
    // The other formats answer 400 "no activity relationships" (src/app/api/schedules/[id]/export/route.ts).
    expect(ids(null, false)).toEqual(['lookahead-xlsx', 'recalc-xlsx', 'package', 'original'])
    expect(ids(null)).toHaveLength(11)
    expect(ids('cui')).not.toContain('csv')
    const without = panel({ hasLogic: false })
    expect(without).toContain('has no relationships between its activities')
    expect(without).not.toMatch(/PDF Gantt of part|the PDF Gantt, the changes|IPMDAR/)
    expect(panel({ hasLogic: true })).toMatch(/PDF Gantt of part/)
    expect(panel({ hasLogic: true })).not.toContain('has no relationships')
    // An edit made in RunF9 can add the first relationship.
    expect(panel({ hasLogic: false, basis: 'scenario' })).toMatch(/PDF Gantt of part/)
  })
  it('the guide promises no more than that, and says what happens to older uploads', () => {
    const guide = renderToStaticMarkup(createElement(HelpPage))
    expect(guide).not.toContain('A PDF Gantt of any schedule')
    expect(guide).toContain('A PDF Gantt when the schedule has relationships.')
    expect(guide).toContain('The PDF Gantt, P6, MS Project, CSV, P6-style Excel, import workbook and IPMDAR exports need relationships')
    expect(guide).not.toContain('until the same file is uploaded again')
    expect(guide).toContain('Uploads made by an earlier version are read again from the original file RunF9 kept.')
    expect(guide).toContain('Must Finish By, which the last activity must meet')
  })
})
