import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CellText } from './MasterSchedule'
import type { MasterCell } from '@/lib/analysis/master-schedule'


describe('a mapped milestone without a date', () => {
  const cell: MasterCell = {
    key: 'sc', mapped: { code: 'C900', use: 'finish' }, missing: false, activityName: null, date: null, actual: false, baseline: null, previous: null,
    varianceDays: null, movedDays: null, totalFloat: null, critical: false, ownerForecast: null, ownerGapDays: null,
  }
  const html = (hold?: 'updating' | 'not_processed' | null) => renderToStaticMarkup(createElement(CellText, { c: cell, hold }))
  const text = (hold?: Parameters<typeof html>[0]) => [...html(hold).matchAll(/>([^<]+)</g)].map(m => m[1]).join('')
  it('says why: being read again, not processed here, or not in the file', () => {
    expect([text('updating'), text('not_processed'), text(null)]).toEqual(['Updating', 'Not processed here', 'No date in the file'])
  })
})
