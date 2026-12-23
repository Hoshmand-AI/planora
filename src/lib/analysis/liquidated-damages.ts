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
const CAP_AMOUNT = String.raw`(?:\s*\$\s?([\d,]*\d(?:\.\d+)?)(?![\d,]*\d)(?:\s*(k|thousand|million|m)\b)?)`
/** "not exceed", also with a few words between ("in no event shall the total exceed"), never across a day, a week or an amount. */
const NOT_EXCEED = String.raw`(?:not|never|cannot|no\s+(?:event|case))\b(?:(?!\b(?:days?|daily|weeks?|weekly|not)\b)[^.;$]){0,80}?\bexceed(?:ing)?`
/** A ceiling on the damages ("not to exceed $500,000", "shall not exceed", "in no event exceeding"). With a day or week right after the amount it is a rate: see `capsIn`. */
const CAP = new RegExp(String.raw`\b(?:${NOT_EXCEED}|up to|maximum(?: of)?|capped at|cap of|limit(?:ed to| of)|aggregate(?: of)?|in no event (?:more|greater) than)\b(?:[\s,]+(?:in|an?|the|of|total|aggregate|cumulative|combined|maximum|sum|amount)\b){0,8},?(?:\s+[a-z][a-z\s-]{0,60}\bdollars\s*\()?${CAP_AMOUNT}`, 'gi')
const PRICE = String.raw`(?:(?:total|original|initial|adjusted|final|current|full)\s+){0,2}(?:contract\s+(?:price|sum|amount|value)|guaranteed\s+maximum\s+price|GMP|price\s+of\s+the\s+contract|value\s+of\s+the\s+contract)\b`
/** A ceiling as a share of the price: "shall not exceed 10% of the Contract Price", "capped at ten percent (10%) of the total Contract Sum". */
const PERCENT_CAP = new RegExp(String.raw`\b(?:${NOT_EXCEED}|up to|maximum(?: of)?|capped at|cap of|limit(?:ed to| of)|aggregate(?: of)?|in no event (?:more|greater) than)\b(?:[\s,]+(?:in|an?|the|of|total|aggregate|cumulative|combined|maximum|sum|amount)\b){0,8},?\s+(?:[a-z][a-z-]*(?:\s+percent)?\s*\(\s*)?(\d{1,3}(?:\.\d+)?)\s*(?:%|per\s?cent\b)\s*\)?(?:\s*percent)?\s+of\s+(?:the\s+)?(${PRICE})`, 'gi')
/** The price as the contract states it: "Contract Price is $12,000,000", "Contract Sum of Twelve Million Dollars ($12,000,000)". Never "reduce the Contract Price by $5,000". */
const PRICE_STATED = new RegExp(String.raw`\b(${PRICE})\s*(?:\([^)$]{0,60}\)\s*)?(?:(?:,|:|=|is|of|shall\s+be|equals|being|means|in\s+the\s+amount\s+of|the\s+(?:sum|amount)\s+of|a\s+(?:sum|amount)\s+of)\s*){1,3}(?:[a-z][a-z\s-]{0,80}\bdollars\s*)?\(?\s*${AMOUNT}`, 'gi')
const UNIT_NEXT = new RegExp(`^(?:${UNIT}|\\s*\\)?\\s+(?:daily|weekly)\\b)`, 'i')
/** "Where the Contract Price does not exceed $1,000,000": a size of contract, not a ceiling on the damages. */
const THRESHOLD = /\b(?:if|where|when|whose)\b[^.;,]*\b(?:does|do)\s*$|\bcontracts\s*$/i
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
  /** A cap written as a share of the contract price; it limits the damages only once the price is known */
  capPercent?: { percent: number; of: string } | null
}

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

/** The one contract price the text states, or null when it states none or several different ones. */
export function statedPrice(text: string): number | null {
  const found = new Set([...text.matchAll(PRICE_STATED)].filter(m => !UNIT_NEXT.test(text.slice(m.index + m[0].length))).map(m => value(m[2], m[3])).filter((n): n is number => n != null))
  return found.size === 1 ? [...found][0] : null
}

/** The lowest cap in the sentence, and the sentence without its caps. */
function capsIn(source: string): { cap: number | null; capPercent: DamagesClause['capPercent']; rest: string } {
  let capPercent: DamagesClause['capPercent'] = null
  const sentence = source.replace(PERCENT_CAP, (m: string, pct: string, of: string, at: number) => {
    const percent = Number(pct)
    // "0.5% of the Contract Price per week" is a rate.
    if (!(percent > 0 && percent <= 100) || UNIT_NEXT.test(source.slice(at + m.length))) return m
    if (!capPercent || percent < capPercent.percent) capPercent = { percent, of: of.replace(/\s+/g, ' ') }
    return ' '
  })
  const caps: number[] = []
  const rest = sentence.replace(CAP, (m: string, num: string, scale: string | undefined, at: number) => {
    const n = value(num, scale)
    if (n == null || UNIT_NEXT.test(sentence.slice(at + m.length)) || (/exceed/i.test(m) && THRESHOLD.test(sentence.slice(0, at)))) return m
    caps.push(n)
    return ' '
  })
  return { cap: caps.length ? Math.min(...caps) : null, capPercent, rest }
}
/** True when the sentence says its rate changes over time. */
function steps(s: string): boolean {
  if ((s.match(/\$\s?\d/g) ?? []).length > 1) return TIERED.test(s) || FIRST_DAY.test(s)
  return TIERED.test(s.replace(EACH_AFTER, ' '))
}

/** Read the rate, its unit, tiers and cap from one sentence. */
export function readDamages(sentence: string): DamagesClause {
  const { cap, capPercent, rest: s } = capsIn(sentence)
  const rates = [...s.matchAll(RATE)].map(m => ({ text: m[0].trim(), amount: value(m[1], m[2]), unit: unitOf(m[3], m[4] ?? m[5]), stated: !!m[3] })).filter(r => r.amount != null)
  const distinct = new Set(rates.map(r => `${r.amount}|${r.unit}`))
  if (distinct.size > 1 || (rates.length && steps(s))) return { amount: null, unit: rates[0].unit, unitStated: rates[0].stated, tiers: rates.map(r => r.text), cap, ...(capPercent ? { capPercent } : {}) }
  if (rates.length) {
    const r = rates[0]
    // "$5,000 per day for each working day of delay": the days that count are the working ones.
    const working = r.unit === 'calendar' && !r.stated && WORKING_AFTER.test(s)
    return { amount: r.amount, unit: working ? 'working' : r.unit, unitStated: r.stated || working, tiers: null, cap, ...(capPercent ? { capPercent } : {}) }
  }
  // The unit stands apart from the amount: the first figure after the words "liquidated damages", else the first one.
  const loose = LOOSE_UNIT.exec(s)
  if (!loose) return { amount: null, unit: 'calendar', unitStated: false, tiers: null, cap, ...(capPercent ? { capPercent } : {}) }
  const first = (t: string) => { const m = new RegExp(AMOUNT, 'i').exec(t); return m ? value(m[1], m[2]) : null }
  return { amount: first(s.slice(LD.exec(s)?.index ?? 0)) ?? first(s), unit: unitOf(loose[1], loose[2] ?? loose[3]), unitStated: !!loose[1], tiers: null, cap, ...(capPercent ? { capPercent } : {}) }
}

/** A sentence that only sets the ceiling ("The total of liquidated damages shall not exceed 10% of the Contract Price"), with no rate of its own. */
export function isCapOnly(sentence: string): boolean {
  const c = readDamages(sentence)
  return !c.tiers && !c.amount && (c.cap != null || !!c.capPercent)
}

/** The cap stated in the sentence right after `sentence`, when that one is about the same damages and has no rate. */
function followingCap(text: string, sentence: string): Pick<DamagesClause, 'cap' | 'capPercent'> | null {
  const flat = text.replace(/\s+/g, ' '), at = flat.indexOf(sentence)
  if (at < 0) return null
  const next = /^\s*(.{10,400}?[.;])(?=\s|$)/.exec(flat.slice(at + sentence.length).replace(/(\d)\.(\d)/g, '$1\u0001$2'))?.[1].replace(/\u0001/g, '.')
  if (!next || !/\bdamages\b|\bLDs\b/i.test(next)) return null
  const { cap, capPercent, rest } = capsIn(next)
  return (cap != null || capPercent) && !new RegExp(RATE.source, 'i').test(rest) ? { cap, capPercent } : null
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
  const own = readDamages(sentence)
  // A cap often follows in its own sentence. It counts only when that sentence is about damages.
  const after = ctx.nearby && own.cap == null && !own.capPercent ? followingCap(ctx.nearby, sentence) : null
  const c = after ? { ...own, cap: after.cap, capPercent: after.capPercent } : own
  const { behind, appliesTo } = ctx
  if (c.tiers) {
    return { key: `tiers:${c.tiers.join('|')}`, perDay: null, rate: null, exposure: null, exposureBasis: null,
      text: `Liquidated damages change over time in this clause (${c.tiers.join('; then ')}), so no single amount is given.${behind ? ` The forecast is ${plural(behind, 'day')} behind the required date: work the amount out from the quoted clause.` : ''}` }
  }
  if (!c.amount) {
    if (c.cap != null || c.capPercent) return { key: `cap:${c.cap ?? `${c.capPercent!.percent}%`}`, perDay: null, rate: null, exposure: null, exposureBasis: null,
      text: `The contract limits liquidated damages to ${c.cap != null ? money(c.cap) : `${c.capPercent!.percent}% of the ${c.capPercent!.of}`}. This sentence does not state the daily amount.` }
    return { key: 'x', perDay: null, rate: null, exposure: null, exposureBasis: null,
      text: `The contract carries liquidated damages${behind ? `; the forecast is ${plural(behind, 'day')} behind the required date` : ''}. The daily amount could not be read from this sentence.` }
  }
  const per = c.unit === 'week' ? 'per week' : c.unit === 'working' ? 'per working day' : 'per day'
  const rate = `${money(c.amount)} ${per}`
  const out = (exposure: number | null, exposureBasis: string | null, text: string): DamagesFinding => ({ key: `${c.amount}:${c.unit}`, perDay: c.unit === 'week' ? null : c.amount, rate, exposure, exposureBasis, text })
  if (appliesTo) return out(null, null, `Liquidated damages are ${rate} if ${appliesTo} is late. The forecast here is measured against ${ctx.target ?? 'the project finish'}, so no amount is estimated: check that milestone's date.`)
  if (!behind) return out(null, null, `Liquidated damages are ${rate}. The forecast meets the required date today, so there is no exposure.`)
  // A percentage cap needs the price; without one the reader is told the cap exists and was left out.
  const pc = c.capPercent ?? null, price = pc ? statedPrice(`${sentence} ${ctx.nearby ?? ''}`) : null
  const share = pc && price ? (price * pc.percent) / 100 : null
  const check = `${pc && share == null ? `The clause also caps the total at ${pc.percent}% of the ${pc.of}; no single price is stated near it, so that cap is not applied here. ` : ''}Check the quoted clause for the milestone it names`
  const limits = [...(c.cap != null ? [{ at: c.cap, note: `the stated cap of ${money(c.cap)}` }] : []), ...(share != null ? [{ at: share, note: `the stated cap of ${pc!.percent}% of the ${pc!.of} (${money(share)} of ${money(price!)})` }] : [])].sort((a, b) => a.at - b.at)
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
