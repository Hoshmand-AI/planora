import { describe, expect, it } from 'vitest'
import { damagesFinding, readDamages, statedPrice } from './liquidated-damages'
import { projectWatch } from './project-watch'

const ctx = { behind: 300, workDays: 214, calendarName: '5-day', appliesTo: null, target: null }
const RATE = 'Liquidated damages are $5,000 per calendar day'

describe('caps written as a percentage of the price', () => {
  it('is applied when the price is stated in the clause', () => {
    const f = damagesFinding(`${RATE} and shall not exceed 10% of the Contract Price of $12,000,000.`, ctx)
    expect(f.exposure).toBe(1_200_000)
    expect(f.text).toContain('limited by the stated cap of 10% of the Contract Price ($1,200,000 of $12,000,000)')
  })
  it('is applied when the price is stated elsewhere in the passage, in words and figures', () => {
    const s = `${RATE}, not to exceed ten percent (10%) of the total Contract Sum.`
    const f = damagesFinding(s, { ...ctx, nearby: `The Contract Sum is Twelve Million Dollars ($12,000,000). ${s}` })
    expect(f.exposure).toBe(1_200_000)
  })
  it('without a price, says a cap exists and was not applied', () => {
    const f = damagesFinding(`${RATE}; total liquidated damages shall not exceed 10% of the Contract Price.`, ctx)
    expect(f.exposure).toBe(1_500_000)
    expect(f.text).toContain('caps the total at 10% of the Contract Price; no single price is stated near it, so that cap is not applied here')
  })
  it('two different prices are not guessed between, and a price cut is not a price', () => {
    expect(statedPrice('The Contract Price is $12,000,000. The adjusted Contract Price is $13,000,000.')).toBeNull()
    expect(statedPrice('The Owner may reduce the Contract Price by $50,000.')).toBeNull()
    expect(statedPrice('Guaranteed Maximum Price (GMP) of $9.5 million')).toBe(9_500_000)
  })
  it('a percentage with a day or week after it is a rate, not a cap', () => {
    expect(readDamages('Liquidated damages shall not exceed 0.5% of the Contract Price per week.').capPercent).toBeUndefined()
  })
  it('the lower of an amount and a percentage counts', () => {
    expect(damagesFinding(`${RATE}, not to exceed $1,000,000, and in no event more than 10% of the Contract Price of $12,000,000.`, ctx).exposure).toBe(1_000_000)
  })
  it('a cap in the next sentence limits the exposure and is not a second, unreadable clause', () => {
    const watch = (text: string) => projectWatch([{ documentId: 'd', title: 'Agreement', docType: 'contract', citation: 'p. 4', text }], [], { daysBehind: 300, delaysReported: [], openChangeItems: 0, staleDays: 0 } as unknown as Parameters<typeof projectWatch>[2]).contract.filter(c => c.kind === 'damages')
    for (const cap of ['$900,000', '7.5% of the Contract Price']) {
      const found = watch(`The Contract Price is $12,000,000. ${RATE}. The total of liquidated damages shall not exceed ${cap}.`)
      expect(found).toHaveLength(1)
      expect(found[0].exposure).toBe(900_000)
    }
    // The next sentence is about something else.
    expect(watch(`${RATE}. Retainage shall not exceed 10% of the Contract Price.`)[0].exposure).toBe(1_500_000)
  })
})
