// Caps written in more than one form, sizes of contract that look like prices, and limits on other sums.
import { describe, expect, it } from 'vitest'
import { damagesFinding, isCapOnly, readDamages, statedPrice } from './liquidated-damages'

const PAY = 'Contractor shall pay liquidated damages of $5,000 per day'
/** 60 days behind: $300,000 before any cap. */
const at60 = (sentence: string, nearby = '') => damagesFinding(sentence, { behind: 60, workDays: 42, calendarName: '5-day', appliesTo: null, target: null, nearby: `${sentence} ${nearby}` })

describe('one cap in percent and in dollars', () => {
  it('the dollars after the percentage are the cap, never the contract price', () => {
    for (const tail of [', being $100,000', ' being $100,000', ', $100,000', ' ($100,000)', ' (being $100,000)', ' (i.e. $100,000)', ' or $100,000, whichever is less', ', or $100,000, whichever is the lesser', ', that is, One Hundred Thousand Dollars ($100,000)']) {
      const f = at60(`${PAY}, not to exceed 5% of the Contract Price${tail}.`)
      expect(f.exposure, tail).toBe(100_000)
      expect(f.text, tail).toContain('limited by the stated cap of $100,000')
      expect(f.text, tail).not.toContain('of $100,000)')
    }
    expect(at60(`${PAY}, capped at 10 percent of the Contract Price ($200,000).`).text).not.toContain('not applied')
    expect(at60(`${PAY}, not to exceed $100,000 (5% of the Contract Price).`).exposure).toBe(100_000)
    expect(statedPrice('Retainage is 5% of the Contract Price, being $600,000.')).toBeNull()
  })
  it('with a price as well, the lesser or the greater of the two counts, as the clause says', () => {
    const price = 'The Contract Price is $2,000,000.'
    expect(at60(`${PAY}, not to exceed 10% of the Contract Price or $250,000, whichever is less.`, price).exposure).toBe(200_000)
    expect(at60(`${PAY}, not to exceed 10% of the Contract Price or $250,000, whichever is greater.`, price).exposure).toBe(250_000)
    expect(at60(`${PAY}, not to exceed the greater of $50,000 and 10% of the Contract Price.`, price).exposure).toBe(200_000)
    expect(at60(`${PAY}, capped at the lesser of $150,000 and 10% of the Contract Price.`, price).exposure).toBe(150_000)
    const unknown = at60(`${PAY}, not to exceed 10% of the Contract Price or $50,000, whichever is greater.`)
    expect(unknown.exposure).toBe(300_000)
    expect(unknown.text).toContain('10% of the Contract Price or $50,000, whichever is greater; no single price is stated near it')
  })
  it('the price itself in those places is still the price', () => {
    expect(at60(`${PAY}, not to exceed 5% of the Contract Price of $4,000,000.`).exposure).toBe(200_000)
    expect(at60(`${PAY}, not to exceed 5% of the Contract Price ($4,000,000).`, 'The Contract Price is $4,000,000.').exposure).toBe(200_000)
  })
  it('a daily amount after the cap is the rate', () => {
    expect(readDamages('Liquidated damages shall not exceed 10% of the Contract Price, $5,000 per day being due.')).toMatchObject({ amount: 5000, cap: null })
  })
})

describe('what is not the contract price', () => {
  it('a size of contract is not one, so the cap is named and not applied', () => {
    for (const near of ['Bonds are required where the Contract Price is $100,000 or more.', 'If the Contract Price is $100,000 or less no bond is needed.', 'A Contract Price of $100,000 or greater needs a bond.', 'For contracts with a Contract Price of $100,000 a bond is needed.', 'The unpaid Contract Price is $100,000.']) {
      const f = at60(`${PAY}, not to exceed 10% of the Contract Price.`, near)
      expect(f.exposure, near).toBe(300_000)
      expect(f.text, near).toContain('that cap is not applied here')
    }
    // With the real price beside it, that one is used.
    expect(at60(`${PAY}, not to exceed 10% of the Contract Price.`, 'The Contract Price is $2,000,000. Bonds are required where the Contract Price is $100,000 or more.').exposure).toBe(200_000)
  })
  it("the Subcontract Price and the Contract Price are kept apart", () => {
    const s = `${PAY}, not to exceed 10% of the Subcontract Price.`
    expect(at60(s, 'The Subcontract Price is $1,000,000. The Contract Price is $90,000.').exposure).toBe(100_000)
    const f = at60(s, 'The Contract Price is $1,000,000.')
    expect(f.exposure).toBe(300_000)
    expect(f.text).toContain('10% of the Subcontract Price; no single price is stated near it')
  })
})

describe('a limit in the next sentence', () => {
  it('counts only when it is on these damages', () => {
    for (const next of [
      "The Contractor's liability for property damages shall not exceed $50,000.",
      'Actual damages other than delay are limited to 10% of the Contract Price. The Contract Price is $1,000,000.',
      'Damages for bodily injury are limited to $50,000.',
      'Consequential damages shall not exceed $50,000.',
      'Damages other than liquidated damages shall not exceed $50,000.',
      'The insurance deductible for such damages shall not exceed $50,000.',
    ]) {
      const f = at60(`${PAY}.`, next)
      expect(f.exposure, next).toBe(300_000)
      expect(f.text, next).not.toMatch(/\bcap/)
    }
    for (const next of ['Such damages shall not exceed $50,000.', 'LDs are capped at $50,000.', 'Delay damages shall not exceed $50,000.', 'Said damages are limited to $50,000.', 'The liquidated damages, which are in lieu of actual damages, shall not exceed $50,000.'])
      expect(at60(`${PAY}.`, next).exposure, next).toBe(50_000)
  })
  it('the same in one sentence', () => {
    expect(at60(`${PAY}, and liability for property damage shall not exceed $50,000.`).exposure).toBe(300_000)
    expect(at60(`${PAY}, and total damages shall not exceed $50,000.`).exposure).toBe(50_000)
  })
})

describe('caps in words or on something else', () => {
  it('are read, or said to be left out', () => {
    expect(at60(`${PAY} up to a maximum of ten percent of the Contract Price.`, 'The Contract Price is $1,000,000.').exposure).toBe(100_000)
    expect(at60(`${PAY}. Liquidated damages shall not exceed ten percent of the Contract Price. The Contract Price is $1,000,000.`.split('. ')[0] + '.', 'Liquidated damages shall not exceed ten percent of the Contract Price. The Contract Price is $1,000,000.').exposure).toBe(100_000)
    expect(readDamages(`${PAY}, not to exceed twelve and one-half percent of the Contract Price.`).capPercent?.percent).toBe(12.5)
    expect(readDamages(`${PAY}, not to exceed ten (10) percent of the Contract Price.`).capPercent?.percent).toBe(10)
    for (const [cap, said] of [['ten percent of the Contract Price', '10% of the Contract Price'], ['10% of the unpaid Contract Price', '10% of the unpaid Contract Price'], ['five percent of the value of the delayed Work', 'five percent of the value of the delayed Work'], ['10% of the Contract Price allocable to Phase 1', '10% of the Contract Price allocable to Phase 1']]) {
      const f = at60(`${PAY}, not to exceed ${cap}.`, 'The parties agree.')
      expect(f.exposure, cap).toBe(300_000)
      expect(f.text, cap).toContain(said)
      expect(f.text, cap).toContain('that cap is not applied here')
    }
  })
  it('a rate in percent per day is a rate that could not be read, not a missing one', () => {
    for (const s of ['Contractor shall pay liquidated damages of 0.1% of the Contract Price per day, not exceeding 10% of the Contract Price.', 'For each day of delay the liquidated damages are 0.1 percent of the Contract Price of $2,000,000, not to exceed $100,000.']) {
      const f = at60(s)
      expect(f.text, s).toContain('The daily amount could not be read from this sentence.')
      expect(f.exposure, s).toBeNull()
      expect(isCapOnly(s), s).toBe(false)
    }
    expect(readDamages('Liquidated damages are 0.1% of the Contract Price of $2,000,000 per day.').amount).toBeNull()
    expect(isCapOnly('The total of liquidated damages shall not exceed 10% of the Contract Price.')).toBe(true)
  })
  it('long text without a cap is read quickly', () => {
    const t = Date.now()
    for (const s of [`${PAY} up to ${'the total sum amount of a '.repeat(300)}`, `not to exceed ${'ten percent of a '.repeat(400)}`, `not exceed ${'word '.repeat(2000)}`]) readDamages(s)
    expect(Date.now() - t).toBeLessThan(500)
  })
})
