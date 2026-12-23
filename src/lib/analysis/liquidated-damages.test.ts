import { describe, it, expect } from 'vitest'
import { projectWatch } from './project-watch'
import { readDamages } from './liquidated-damages'
import type { WorkCalendar } from '@/lib/planning/types'

const calendar: WorkCalendar = { id: 'c', name: 'Standard 5-Day', workDays: [1, 2, 3, 4, 5], hoursPerDay: 8, holidays: [] }
// Required Friday 02/26/2027; 14 calendar days behind is 10 work days.
const ld = (text: string, daysBehind = 14) => projectWatch([{ documentId: 'c', title: 'Contract', docType: 'contract', citation: '', text }], [],
  { daysBehind, delaysReported: [], openChangeItems: 0, staleDays: 1, projectType: null, required: '2027-02-26', calendar }).contract.find(c => c.kind === 'damages')!

describe('liquidated damages', () => {
  it('a plain calendar-day clause is counted as before', () => {
    expect(ld('The Contractor shall pay liquidated damages of $10,000 per calendar day of delay.')).toMatchObject({ perDay: 10000, exposure: 140000, rate: '$10,000 per day' })
  })
  it('per working day is counted in work days, with the count and the calendar', () => {
    const x = ld('Liquidated damages are $5,000 per working day of delay.')
    expect(x).toMatchObject({ perDay: 5000, exposure: 50000, exposureBasis: '10 work days' })
    expect(x.text).toContain('10 work days on the Standard 5-Day calendar')
    expect(ld('The Contractor shall pay liquidated damages of $5,000 per day for each business day of delay.').exposure).toBe(50000)
  })
  it('stepped rates are quoted, never one figure', () => {
    const x = ld('Liquidated damages are $1,000 per day for days 1 through 30 and $5,000 per day thereafter.', 45)
    expect(x).toMatchObject({ perDay: null, exposure: null, active: true })
    expect(x.text).toContain('$1,000 per day; then $5,000 per day')
    expect(ld('Liquidated damages of $2,000 per day apply after the first 10 calendar days of delay.').exposure).toBeNull()
  })
  it('$10,000/day, "daily" and compound units are read', () => {
    expect(ld('The Contractor shall pay liquidated damages of $10,000/day of delay.')).toMatchObject({ perDay: 10000, exposure: 140000 })
    expect(ld('The Contractor shall pay liquidated damages of $10,000/working day of delay.').exposure).toBe(100000)
    expect(ld('Liquidated damages of $3,000 daily shall apply to late completion.')).toMatchObject({ perDay: 3000, exposure: 42000 })
  })
  it('a weekly rate is estimated in full weeks and says so', () => {
    const x = ld('Liquidated damages are $70,000 per week of delay to completion.', 17)
    expect(x).toMatchObject({ perDay: null, rate: '$70,000 per week', exposure: 140000, exposureBasis: '2 full weeks' })
    expect(x.text).toContain('a part week is not counted')
    expect(ld('Liquidated damages are $70,000 per week of delay to completion.', 5).exposure).toBeNull()
  })
  it('the exposure stops at a stated cap', () => {
    const x = ld('Liquidated damages are $50,000 per calendar day, not to exceed $500,000 in total.')
    expect(x.exposure).toBe(500000)
    expect(x.text).toContain('stated cap of $500,000')
  })
  it('an amount without a day or week stays unread', () => {
    expect(readDamages('Liquidated damages of $500,000 apply to late completion.').amount).toBeNull()
  })
})
