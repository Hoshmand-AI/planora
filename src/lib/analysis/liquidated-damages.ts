// Liquidated damages read from one contract sentence: the rate, the kind of day it runs on, tiers and a
// cap, and what that means at today's forecast. A rate per working day is counted in work days, a weekly
// rate in full weeks, and a clause with more than one rate is quoted, never turned into one figure. Pure.

const UNIT = String.raw`(?:\s*\/\s*|\s*\)?\s*(?:\([^)]{0,60}\)\s*)?(?:per\s+each|per|for\s+each|for\s+every|each|every|a)\s+)(?:(calendar|working|business|work)[\s-]+)?(day|week)\b`
const AMOUNT = String.raw`\$\s?([\d,]+(?:\.\d+)?)\s*(k|thousand|million|m)?\b`
/** An amount with its unit right after it: "$5,000 per working day", "$10,000/day", "$70,000 per week", "$2,000 daily". */
const RATE = new RegExp(`${AMOUNT}(?:${UNIT}|\\s+(daily|weekly)\\b)`, 'gi')
/** A unit somewhere else in the sentence: "for each calendar day of delay, the sum of $5,000", "a daily amount of $5,000". */
const LOOSE_UNIT = /\b(?:per|each|every|a)\s+(?:(calendar|working|business|work)[\s-]+)?(day|week)\b|\b(daily|weekly)\b/i
const WORKING_AFTER = /\bfor\s+(?:each|every)\s+(?:working|business|work)[\s-]+day\b/i
/** "not exceed", also with a few words between ("in no event shall the total exceed"), never across a day, a week or an amount. */
const NOT_EXCEED = String.raw`(?:not|never|cannot|no\s+(?:event|case))\b(?:(?!\b(?:days?|daily|weeks?|weekly|not)\b)[^.;$]){0,80}?\bexceed(?:ing)?`
/** The words that open a ceiling ("not to exceed", "in no event exceeding", "capped at the lesser of"). What it is follows: an amount, a share of the price, or both. */
const CEILING = new RegExp(String.raw`\b(?:${NOT_EXCEED}|up to|maximum(?: of)?|capped at|cap of|ceiling of|limit(?:ed to| of)|aggregate(?: of)?|in no event (?:more|greater) than|not? (?:more|greater) than)\b(?:[\s,]+(?:in|an?|the|of|to|equal|total|aggregate|cumulative|combined|maximum|sum|amount|(?:lesser|lower|smaller|greater|higher|larger)(?=\s+of\b))\b){0,10}`, 'gi')
const PRICE = String.raw`(?:(?:total|original|initial|adjusted|final|current|full)\s+){0,2}(?:(?:sub-?)?contract\s+(?:price|sum|amount|value)|guaranteed\s+maximum\s+price|GMP|(?:price|value)\s+of\s+the\s+(?:sub-?)?contract)\b`
const DOLLARS = String.raw`(?:[a-z][a-z\s-]{0,80}\bdollars\s*)?\(?\s*\$\s?([\d,]*\d(?:\.\d+)?)(?![\d,]*\d)(?:\s*(k|thousand|million|m)\b)?\s*\)?`
/** "10%", "10 percent", "ten percent (10%)", "ten (10) percent", "ten percent", "twelve and one-half percent". */
const SHARE = String.raw`(?:(?:[a-z][a-z\s-]{0,40}?\(\s*)?\d{1,3}(?:\.\d+)?\s*(?:%|\)?\s*per\s?cent\b)(?:\s*\))?(?:\s*per\s?cent\b)?|[a-z][a-z-]*(?:\s+[a-z][a-z-]*){0,4}?\s+per\s?cent\b)`
const DOLLAR_TERM = new RegExp(String.raw`[\s,]*${DOLLARS}`, 'iy')
const PRICE_TERM = new RegExp(String.raw`[\s,]*(${SHARE})\s+of\s+(?:the\s+)?(${PRICE})(?:\s*\([^)$]{0,60}\))?`, 'iy')
/** A share of something else, "10% of the unpaid Contract Price": its amount cannot be worked out. */
const OTHER_TERM = new RegExp(String.raw`[\s,]*(${SHARE})(?:\s+of\s+([a-z][^.;,$()]{0,80}))?`, 'iy')
/** The price said right after its name inside the ceiling: "10% of the Contract Price of $12,000,000". */
const PRICE_TAIL = new RegExp(String.raw`\s+(?:of|in\s+the\s+amount\s+of)\s+${DOLLARS}`, 'iy')
/** "10% of the Contract Price allocable to Phase 1" is not a share of the whole price. */
const PART_OF_PRICE = /^\s+(?:(?:allocable|allocated|attributable|applicable|apportioned)\b|(?:of|for)\s+(?:the|each|that|such|any)\s+(?:[a-z]+\s+){0,3}(?:phase|milestone|portion|part|section|building|area|unit|component)\b)/i
/** Between the two forms of one ceiling: "10% of the Contract Price, being $500,000", "($500,000)", "or $500,000, whichever is less". */
const JOIN = /(\s*,)?(?:\s*(\())?\s*(?:(or|and)\b|(being|i\.\s?e\.,?|that\s+is,?|namely,?|representing|equal\s+to|equals|=|:))?/iy
const WHICHEVER = /^\s*,?\s*whichever\s+(?:(?:is|amount|sum|shall|be)\s+)*(?:the\s+)?(?:(less|lesser|lower|lowest|smaller|least)|(greater|greatest|higher|highest|larger|more))\b/i
/** The price as the contract states it: "Contract Price is $12,000,000", "Contract Sum of Twelve Million Dollars ($12,000,000)". Never "reduce the Contract Price by $5,000". */
const PRICE_STATED = new RegExp(String.raw`\b(${PRICE})\s*(?:\([^)$]{0,60}\)\s*)?((?:(?:,|:|=|is|of|shall\s+be|equals|being|means|in\s+the\s+amount\s+of|the\s+(?:sum|amount)\s+of|a\s+(?:sum|amount)\s+of)\s*){1,3})(?:[a-z][a-z\s-]{0,80}\bdollars\s*)?\(?\s*${AMOUNT}`, 'gi')
/** Before a price that is only a part of it, a share of it, or a size of contract ("Where the Contract Price is $100,000 or more"). */
const NOT_THE_PRICE = /\b(?:unpaid|remaining|outstanding|unearned|(?:balance|portion|part|increase|share)\s+(?:of|in)(?:\s+the)?)\s*$|\b(?:if|where|when|whenever|whose|unless|contracts)\b[^.;,]*$/i
const SHARE_BEFORE = /(?:%|\bper\s?cent\b)\s*\)?(?:\s*per\s?cent\b)?\s+of\s+(?:the\s+)?$/i
const SIZE_AFTER = /^\s*\)?[\s,]*(?:or|and)\s+(?:more|less|greater|above|below|over|under|higher|lower|fewer|up)\b/i
const UNIT_NEXT = new RegExp(`^(?:${UNIT}|\\s*\\)?\\s+(?:daily|weekly)\\b)`, 'i')
/** "Where the Contract Price does not exceed $1,000,000": a size of contract, not a ceiling on the damages. */
const THRESHOLD = /\b(?:if|where|when|whose)\b[^.;,]*\b(?:does|do)\s*$|\bcontracts\s*$/i
const SIZE_BEFORE = /\b(?:if|where|when|whose|contracts)\b[^.;,]*$/i
/** Sums that are not the damages for delay: a limit on them says nothing about these. */
const OTHER_SUMS = /\b(?:property|actual|consequential|incidental|punitive|indirect|bodily|personal\s+injury|insurance|insured|retainage|retention|indemnif\w*|indemnity|bonds?|other\s+than|apart\s+from|excluding|except(?:\s+for)?|exclusive\s+of|in\s+addition\s+to)\b/i
/** Liquidated damages described against the actual ones: "in lieu of actual damages", "a reasonable estimate of the actual damages". */
const IN_LIEU = /\b(?:in\s+lieu\s+of|instead\s+of|rather\s+than|(?:estimate|forecast|approximation|measure)\s+of)\s+(?:[a-z']+\s+){0,3}?(?:actual|consequential|indirect|incidental)\b/gi
const THESE_DAMAGES = /\bliquidated\s+damages\b|\bLDs?\b|\b(?:such|these|those|said|delay)\s+damages\b|\bdamages\s+for\s+delay\b/i
const COUNT = String.raw`(?:\(?\d+\)?|(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|and)[\s-]+)+(?:\(\d+\))?)`
/** A rate that steps. "first" needs a count ("first 10 days", "first thirty (30) days"): "the first day after completion" is only when the damages start. */
const TIERED = new RegExp(String.raw`\bthereafter\b|\bfirst\s+${COUNT}[\s-]*(?:(?:full|consecutive|calendar|working|business|work)\s+)*(?:days?|weeks?)\b|\b(?:for|during)\s+the\s+first\s+(?:full\s+|calendar\s+)?week\b|\bdays?\s+\d+\s*(?:through|thru|to|-|–)\s*\d+\b|\bafter\s+(?:day\s+)?\d+\s*(?:calendar\s+|working\s+)?days?\b`, 'i')
/** "for the first day ... and for each day thereafter": two rates only when the sentence has two amounts. */
const FIRST_DAY = /\b(?:for|during)\s+the\s+first\s+(?:calendar\s+|working\s+|business\s+|work\s+)?day\b/i
const EACH_AFTER = /\b(?:each|every)\s+(?:(?:and|every|additional|succeeding|calendar|working|business|work)\s+)*day\s+thereafter\b/gi
const LD = /liquidated damages|\bLDs\b/i

export type DamagesUnit = 'calendar' | 'working' | 'week'
export interface DamagesClause {
  amount: number | null
  unit: DamagesUnit
  /** True when the clause itself says calendar or working (business) day */
  unitStated: boolean
  /** Each rate as written, when the clause has more than one or changes over time */
  tiers: string[] | null
  cap: number | null
  /** A cap written as a share of the contract price; it limits the damages only once the price is known. `price`: said in the cap itself; `atLeast`: "or $500,000, whichever is greater" */
  capPercent?: { percent: number; of: string; price?: number; atLeast?: number } | null
  /** A cap that cannot be turned into an amount, as written: "10% of the unpaid Contract Price" */
  capOther?: string | null
}
type Caps = Pick<DamagesClause, 'cap' | 'capPercent' | 'capOther'>

const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

function value(num: string, scale: string | undefined): number | null {
  const n = Number(num.replace(/,/g, ''))
  if (!Number.isFinite(n) || n <= 0) return null
  const u = (scale ?? '').toLowerCase()
  return u === 'k' || u === 'thousand' ? n * 1_000 : u === 'm' || u === 'million' ? n * 1_000_000 : n
}
const unitOf = (kind: string | undefined, span: string | undefined): DamagesUnit =>
  /^week/i.test(span ?? '') ? 'week' : /^(working|business|work)$/i.test(kind ?? '') ? 'working' : 'calendar'

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
/** The number in "10%", "ten percent (10%)", "twenty-five percent", "seven and one-half percent"; null when it is written another way. */
function percentOf(text: string): number | null {
  const digits = /\d+(?:\.\d+)?/.exec(text)
  if (digits) { const n = Number(digits[0]); return n > 0 && n <= 100 ? n : null }
  const m = /^([a-z]+)(?:[\s-]+(?!and\b)([a-z]+))?(\s+and\s+(?:a|one)[\s-]half)?\s+per\s?cent$/i.exec(text.trim())
  if (!m) return null
  const [x, y] = [m[1], m[2]].map(w => w?.toLowerCase()), tens = TENS.indexOf(x)
  const n = y ? (tens > 1 && UNITS.indexOf(y) > 0 && UNITS.indexOf(y) < 10 ? tens * 10 + UNITS.indexOf(y) : 0) : tens > 1 ? tens * 10 : UNITS.indexOf(x)
  return n > 0 ? n + (m[3] ? 0.5 : 0) : null
}
const isSub = (price: string) => /sub-?contract/i.test(price)

/** The one contract price the text states, or null when it states none or several different ones. `sub`: the subcontract's. */
export function statedPrice(text: string, sub = false): number | null {
  const found = new Set([...text.matchAll(PRICE_STATED)].filter(m => {
    const before = text.slice(0, m.index), after = text.slice(m.index + m[0].length)
    if (isSub(m[1]) !== sub || UNIT_NEXT.test(after) || SIZE_AFTER.test(after) || NOT_THE_PRICE.test(before)) return false
    // "5% of the Contract Price, being $100,000": the amount is the 5%, except after "of" ("5% of the Contract Price of $2,000,000").
    return !SHARE_BEFORE.test(before) || /^(?:of|in\s+the\s+amount)\b/i.test(m[2])
  }).map(m => value(m[3], m[4])).filter((n): n is number => n != null))
  return found.size === 1 ? [...found][0] : null
}

type Term = { end: number; dollars: number } | { end: number; share: { percent: number; of: string; price?: number } } | { end: number; other: string }
/** One amount of a ceiling at `at`, or null: an amount per day or week is a rate. */
function termAt(s: string, at: number, bare: boolean): Term | null {
  const run = (re: RegExp, from = at) => { re.lastIndex = from; return re.exec(s) }
  const rate = (end: number) => UNIT_NEXT.test(s.slice(end))
  const d = run(DOLLAR_TERM)
  if (d) { const n = value(d[1], d[2]), end = at + d[0].length; return n == null || rate(end) ? null : { end, dollars: n } }
  const p = run(PRICE_TERM)
  if (p) {
    const end = at + p[0].length, percent = percentOf(p[1])
    if (rate(end)) return null
    if (percent != null && !PART_OF_PRICE.test(s.slice(end))) {
      const tail = run(PRICE_TAIL, end), price = tail ? value(tail[1], tail[2]) : null
      if (tail && rate(end + tail[0].length)) return null
      return { end: tail ? end + tail[0].length : end, share: { percent, of: p[2].replace(/\s+/g, ' '), ...(price ? { price } : {}) } }
    }
  }
  const o = bare ? null : run(OTHER_TERM)
  if (!o || LOOSE_UNIT.test(o[2] ?? '') || rate(at + o[0].length)) return null
  const of = (o[2] ?? '').split(/\s+(?:and|or|but|which|whichever|unless|in\s+the\s+aggregate|in\s+total|as)\b/i)[0].trim()
  const lead = o[0].length - (o[2]?.length ?? 0)
  return { end: at + (o[2] ? lead + of.length : o[0].length), other: `${o[1].trim()}${of ? ` of ${of}` : ''}`.replace(/\s+/g, ' ') }
}

/** The lowest cap in the sentence, and the sentence without its caps. `price`: the contract price, where the passage states it. */
function capsIn(sentence: string, price: number | null = null): Caps & { rest: string } {
  const amounts: number[] = [], shares: NonNullable<DamagesClause['capPercent']>[] = []
  let other: string | null = null, rest = '', from = 0
  for (const m of sentence.matchAll(CEILING)) {
    const at = m.index, words = m[0]
    if (at < from) continue
    const before = sentence.slice(0, at)
    if (/exceed/i.test(words) && THRESHOLD.test(before)) continue
    if (/^not?\s+(?:more|greater)/i.test(words) && SIZE_BEFORE.test(before)) continue
    // "..., and liability for property damage shall not exceed $50,000" limits something else.
    const about = `${before.split(/;|,\s+and\b/).pop()}${words}`.replace(IN_LIEU, ' ')
    if (OTHER_SUMS.test(about) && !THESE_DAMAGES.test(about)) continue
    const first = termAt(sentence, at + words.length, /^up\s+to$/i.test(words))
    if (!first) continue
    let end = first.end, second: Term | null = null
    JOIN.lastIndex = end
    const j = JOIN.exec(sentence)!, next = j[0] ? termAt(sentence, end + j[0].length, false) : null
    const which = next ? WHICHEVER.exec(sentence.slice(next.end)) : null
    const greater = /\b(?:greater|higher|larger)\s+of\b/i.test(words) || !!which?.[2], lesser = /\b(?:lesser|lower|smaller)\s+of\b/i.test(words) || !!which?.[1]
    // The same ceiling in its other form: an amount beside a share, joined by a comma, a bracket, "being" or "or".
    if (next && 'dollars' in next !== 'dollars' in first && (j[1] || j[2] || j[3] || j[4]) && (!/and/i.test(j[3] ?? '') || greater || lesser)) {
      second = next
      end = next.end + (which?.[0].length ?? 0) + (j[2] ? /^\s*\)/.exec(sentence.slice(next.end))?.[0].length ?? 0 : 0)
    }
    const terms = second ? [first, second] : [first]
    const dollars = terms.find(t => 'dollars' in t)?.dollars ?? null, share = terms.find(t => 'share' in t)?.share ?? null, as = terms.find(t => 'other' in t)?.other ?? null
    const both = dollars != null && (share || as), same = both && !greater && !lesser && !j[3]
    if (same && share && dollars === price) shares.push({ ...share, price: dollars! })
    else if (same) amounts.push(dollars!)
    else if (both && greater) { if (share) shares.push({ ...share, atLeast: dollars! }); else other ??= `${as} or ${money(dollars!)}, whichever is greater` }
    else { if (dollars != null) amounts.push(dollars); if (share) shares.push(share); if (as) other ??= as }
    rest += `${sentence.slice(from, at)} `
    from = end
  }
  shares.sort((a, b) => a.percent - b.percent)
  return { cap: amounts.length ? Math.min(...amounts) : null, ...(shares.length ? { capPercent: shares[0] } : {}), ...(other ? { capOther: other } : {}), rest: rest + sentence.slice(from) }
}
/** A rate written as a share of the price: "0.1% of the Contract Price per day". */
const percentRate = (rest: string) => /%|\bper\s?cent\b/i.test(rest) && LOOSE_UNIT.test(rest)
const SHARE_OF_PRICE = new RegExp(String.raw`(\d\s*(?:%|\)?\s*per\s?cent\b)\s*\)?(?:\s*per\s?cent\b)?|\bper\s?cent)\s+of\s+(?:the\s+)?${PRICE}(?:\s+of\s+${DOLLARS})?`, 'gi')
/** True when the sentence says its rate changes over time. */
function steps(s: string): boolean {
  if ((s.match(/\$\s?\d/g) ?? []).length > 1) return TIERED.test(s) || FIRST_DAY.test(s)
  return TIERED.test(s.replace(EACH_AFTER, ' '))
}

/** Read the rate, its unit, tiers and cap from one sentence. `price`: the contract price, where the passage states it. */
export function readDamages(sentence: string, price: number | null = null): DamagesClause {
  const { rest, ...caps } = capsIn(sentence, price)
  // "0.1% of the Contract Price of $2,000,000 per day": the price is not the daily amount.
  const s = rest.replace(SHARE_OF_PRICE, '$1')
  const rates = [...s.matchAll(RATE)].map(m => ({ text: m[0].trim(), amount: value(m[1], m[2]), unit: unitOf(m[3], m[4] ?? m[5]), stated: !!m[3] })).filter(r => r.amount != null)
  const distinct = new Set(rates.map(r => `${r.amount}|${r.unit}`))
  if (distinct.size > 1 || (rates.length && steps(s))) return { amount: null, unit: rates[0].unit, unitStated: rates[0].stated, tiers: rates.map(r => r.text), ...caps }
  if (rates.length) {
    const r = rates[0]
    // "$5,000 per day for each working day of delay": the days that count are the working ones.
    const working = r.unit === 'calendar' && !r.stated && WORKING_AFTER.test(s)
    return { amount: r.amount, unit: working ? 'working' : r.unit, unitStated: r.stated || working, tiers: null, ...caps }
  }
  // The unit stands apart from the amount: the first figure after the words "liquidated damages", else the first one.
  const loose = LOOSE_UNIT.exec(s)
  if (!loose) return { amount: null, unit: 'calendar', unitStated: false, tiers: null, ...caps }
  const first = (t: string) => { const m = new RegExp(AMOUNT, 'i').exec(t); return m ? value(m[1], m[2]) : null }
  return { amount: first(s.slice(LD.exec(s)?.index ?? 0)) ?? first(s), unit: unitOf(loose[1], loose[2] ?? loose[3]), unitStated: !!loose[1], tiers: null, ...caps }
}

const hasCap = (c: Caps) => c.cap != null || !!c.capPercent || !!c.capOther
/** A sentence that only sets the ceiling ("The total of liquidated damages shall not exceed 10% of the Contract Price"), with no rate of its own. */
export function isCapOnly(sentence: string): boolean {
  const c = readDamages(sentence)
  return !c.tiers && !c.amount && hasCap(c) && !percentRate(capsIn(sentence).rest)
}

/** The cap stated in the sentence right after `sentence`, when that one is about these damages and has no rate. */
function followingCap(text: string, sentence: string, price: number | null): Caps | null {
  const flat = text.replace(/\s+/g, ' '), at = flat.indexOf(sentence)
  if (at < 0) return null
  const next = /^\s*(.{10,400}?[.;])(?=\s|$)/.exec(flat.slice(at + sentence.length).replace(/(\d)\.(\d)/g, '$1\u0001$2'))?.[1].replace(/\u0001/g, '.')
  // A limit on property damage, or on "actual damages other than delay", is not a limit on these.
  if (!next || !THESE_DAMAGES.test(next) || OTHER_SUMS.test(next.replace(IN_LIEU, ' '))) return null
  const { rest, ...caps } = capsIn(next, price)
  return hasCap(caps) && !new RegExp(RATE.source, 'i').test(rest) && !percentRate(rest) ? caps : null
}

export interface DamagesFinding { key: string; perDay: number | null; rate: string | null; exposure: number | null; exposureBasis: string | null; text: string }

/** What the clause means at today's forecast, in one or two sentences. */
export function damagesFinding(sentence: string, ctx: {
  /** Calendar days behind the required date (0 when on time) */
  behind: number
  /** The same period in work days, and the calendar they were counted on (null: not known) */
  workDays: number | null
  calendarName: string | null
  /** The other milestone the clause names, when it is not the one the forecast is measured against */
  appliesTo: string | null
  target: string | null
  /** The passage the sentence stands in: where a price or a cap in the next sentence is looked for */
  nearby?: string | null
}): DamagesFinding {
  const passage = `${sentence} ${ctx.nearby ?? ''}`, prices = { main: statedPrice(passage), sub: statedPrice(passage, true) }
  const own = readDamages(sentence, prices.main ?? prices.sub)
  // A cap often follows in its own sentence. It counts only when that sentence is about these damages.
  const after = ctx.nearby && !hasCap(own) ? followingCap(ctx.nearby, sentence, prices.main ?? prices.sub) : null
  const c: DamagesClause = after ? { ...own, ...after } : own
  const { behind, appliesTo } = ctx
  if (c.tiers) {
    return { key: `tiers:${c.tiers.join('|')}`, perDay: null, rate: null, exposure: null, exposureBasis: null,
      text: `Liquidated damages change over time in this clause (${c.tiers.join('; then ')}), so no single amount is given.${behind ? ` The forecast is ${plural(behind, 'day')} behind the required date: work the amount out from the quoted clause.` : ''}` }
  }
  if (!c.amount) {
    const limit = c.cap != null ? money(c.cap) : c.capPercent ? `${c.capPercent.percent}% of the ${c.capPercent.of}` : c.capOther
    if (limit && !percentRate(capsIn(sentence).rest)) return { key: `cap:${limit}`, perDay: null, rate: null, exposure: null, exposureBasis: null,
      text: `The contract limits liquidated damages to ${limit}. This sentence does not state the daily amount.` }
    return { key: 'x', perDay: null, rate: null, exposure: null, exposureBasis: null,
      text: `The contract carries liquidated damages${behind ? `; the forecast is ${plural(behind, 'day')} behind the required date` : ''}. The daily amount could not be read from this sentence.` }
  }
  const per = c.unit === 'week' ? 'per week' : c.unit === 'working' ? 'per working day' : 'per day'
  const rate = `${money(c.amount)} ${per}`
  const out = (exposure: number | null, exposureBasis: string | null, text: string): DamagesFinding => ({ key: `${c.amount}:${c.unit}`, perDay: c.unit === 'week' ? null : c.amount, rate, exposure, exposureBasis, text })
  if (appliesTo) return out(null, null, `Liquidated damages are ${rate} if ${appliesTo} is late. The forecast here is measured against ${ctx.target ?? 'the project finish'}, so no amount is estimated: check that milestone's date.`)
  if (!behind) return out(null, null, `Liquidated damages are ${rate}. The forecast meets the required date today, so there is no exposure.`)
  // A percentage cap needs the price; without one the reader is told the cap exists and was left out.
  const pc = c.capPercent ?? null, price = pc ? pc.price ?? (isSub(pc.of) ? prices.sub : prices.main) : null
  const share = pc && price ? Math.max((price * pc.percent) / 100, pc.atLeast ?? 0) : null
  const left = pc && share == null ? `The clause also caps the total at ${pc.percent}% of the ${pc.of}${pc.atLeast ? ` or ${money(pc.atLeast)}, whichever is greater` : ''}; no single price is stated near it, so that cap is not applied here. `
    : c.capOther ? `The clause also sets a limit of ${c.capOther}; that amount cannot be worked out from the text, so that cap is not applied here. ` : ''
  const check = `${left}Check the quoted clause for the milestone it names`
  const limits = [...(c.cap != null ? [{ at: c.cap, note: `the stated cap of ${money(c.cap)}` }] : []), ...(share != null ? [{ at: share, note: share === pc!.atLeast ? `the stated cap of ${money(share)}` : `the stated cap of ${pc!.percent}% of the ${pc!.of} (${money(share)} of ${money(price!)})` }] : [])].sort((a, b) => a.at - b.at)
  const capped = (n: number) => (limits.length && n > limits[0].at ? { n: limits[0].at, note: `, limited by ${limits[0].note}` } : { n, note: '' })
  if (c.unit === 'working') {
    if (ctx.workDays == null) return out(null, null, `Liquidated damages are ${rate}. The forecast is ${plural(behind, 'calendar day')} behind; the work days in that period are not known here, so no amount is given.`)
    const x = capped(c.amount * ctx.workDays)
    return out(x.n, plural(ctx.workDays, 'work day'), `Liquidated damages are ${rate}. ${plural(behind, 'calendar day')} behind is ${plural(ctx.workDays, 'work day')}${ctx.calendarName ? ` on the ${ctx.calendarName} calendar` : ''}, about ${money(x.n)}${x.note}. ${check} and for its own definition of a working day.`)
  }
  if (c.unit === 'week') {
    const weeks = Math.floor(behind / 7)
    if (!weeks) return out(null, null, `Liquidated damages are ${rate}. ${plural(behind, 'day')} behind is less than a full week. ${check} and for how it treats a part week.`)
    const x = capped(c.amount * weeks)
    return out(x.n, plural(weeks, 'full week'), `Liquidated damages are ${rate}. ${plural(behind, 'day')} behind is ${plural(weeks, 'full week')}, about ${money(x.n)}${x.note}; a part week is not counted. ${check} and for how it treats a part week.`)
  }
  const x = capped(c.amount * behind)
  return out(x.n, plural(behind, 'day'), `Liquidated damages are ${rate}. If they run from the required finish, ${plural(behind, 'day')} behind is about ${money(x.n)}${x.note}. ${check}.`)
}
