import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { MasterCell } from '@/lib/analysis/master-schedule'

vi.mock('@/app/fonts/digits', () => ({ digitsFont: { className: '', variable: '' } }))
const { CellText } = await import('./MasterSchedule')

describe('a mapped milestone without a date', () => {
  const cell: MasterCell = {
    key: 'sc', mapped: { code: 'C900', use: 'finish' }, missing: false, activityName: null, date: null, actual: false, baseline: null, previous: null,
    varianceDays: null, movedDays: null, totalFloat: null, critical: false, ownerForecast: null, ownerGapDays: null,
  }
  const text = (hold?: 'updating' | 'not_processed' | null) => renderToStaticMarkup(createElement(CellText, { c: cell, hold })).replace(/<[^>]*>/g, '')
  it('says why: being read again, not processed here, or not in the file', () => {
    expect([text('updating'), text('not_processed'), text(null)]).toEqual(['Updating', 'Not processed here', 'No date in the file'])
  })
})
