// The project's documents read against its schedule, by rules (no AI model):
//  - contract watch: notice periods, liquidated damages and update duties, quoted from the contract and
//    the scheduling specification, and what they mean today;
//  - documents against the schedule: systems the drawings and specifications name that no activity covers;
//  - the field against the schedule: work the daily reports describe that the schedule shows differently.
// Every finding carries the sentence it rests on and where that sentence is. Pure.

import { BUILDING_SCOPE, DATA_CENTER_SCOPE, localDay, type SiteObservation } from './daily-brief'
import { CIVIL_PROJECT_TYPES, type WorkCalendar } from '@/lib/planning/types'
import { addCalendarDays, workDaysBetween } from '@/lib/planning/calendar'
import { damagesFinding, isCapOnly } from './liquidated-damages'

export interface WatchChunk { documentId: string; title: string; docType: string; citation: string; text: string }
export interface WatchActivity { id: string; code: string; name: string; wbs?: string | null; started: boolean; done: boolean; actualStart?: string | null; actualFinish?: string | null }
interface Source { quote: string; title: string; citation: string; documentId: string }

export interface ContractItem extends Source {
  kind: 'notice' | 'damages' | 'update' | 'float'
  /** What the clause means for the project today, in one sentence */
  text: string
  /** True when something on the project today triggers the clause */
  active: boolean
  days?: number | null
  /** The clause counts `days` as working or business days */
  dayKind?: 'working'
  /** Liquidated damages per day (see `rate` for the kind of day), and the exposure at the current forecast */
  perDay?: number | null
  exposure?: number | null
  /** The rate as the clause states it: "$5,000 per working day", "$70,000 per week"; null when tiered or unreadable */
  rate?: string | null
  /** How the exposure was counted, in a few words ("10 work days"); null without an exposure */
  exposureBasis?: string | null
  /** The milestone the damages clause names, when it is not the one the forecast is measured against */
  appliesTo?: string | null
}
export interface ScopeGap extends Source { label: string }
export interface FieldMismatch extends Source { activity: { id: string; code: string; name: string }; reported: 'working' | 'finished' | 'not started'; schedule: 'not started' | 'in progress' | 'complete'; text: string }
export interface ProjectWatch { contract: ContractItem[]; notInSchedule: ScopeGap[]; field: FieldMismatch[]; read: { contract: number; design: number; field: number } }

export const CONTRACT_DOC_TYPES: readonly string[] = ['contract', 'scheduling_spec', 'owner_requirement', 'change_order']
export const DESIGN_DOC_TYPES: readonly string[] = ['drawing', 'specification', 'owner_requirement', 'contract']
export const FIELD_DOC_TYPES: readonly string[] = ['daily_report']
const MAX = 8

const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 }
/** "ten", "forty-five"; NaN for a word that is not a number. */
const wordNumber = (w: string): number => { const [a, b] = w.toLowerCase().split('-'); return b === undefined ? NUM[a] ?? NaN : NUM[a] >= 20 && NUM[b] < 10 ? NUM[a] + NUM[b] : NaN }
const WITHIN = /\b(?:within|no later than|not later than)\s+(?:\(?(\d{1,3})\)?|([a-z-]+)(?:\s*\((\d{1,3})\))?)\s+(calendar\s+|working\s+|business\s+|work\s+)?days?\b/i
const NOTICE = /\b(notice|notif(?:y|ication)|claim)\b/i
const DELAY_WORD = /\b(delay|time extension|extension of time|impact|change|differing)\b/i
const LD = /liquidated damages|\bLDs\b/i
const UPDATE = /\b(?:update|updated|updates|submit|submittal of)\b.{0,60}\bschedule\b|\bschedule\b.{0,60}\b(?:update|updated|updates)\b/i
const PERIOD = /\b(monthly|each month|every month|weekly|each week|every week|bi-?weekly|every two weeks)\b/i
const FLOAT = /\bfloat\b.{0,80}\b(belongs?|owned|ownership|exclusive|shared|jointly|project)\b/i
const WORKING = /\b(continued|continu(?:es|ing)|started|began|commenced|underway|under way|in progress|installing|pouring|pulling|setting|erecting|placing|crew (?:is|was) on)\b/i
const FINISHED = /\b(completed?|finished|wrapped up|signed off|100\s?%)\b/i
/** Part done: a percentage under 100, or "nearly", "partially". */
const PARTIAL = /\b\d{1,2}(?:\.\d+)?\s?%|\b(?:partial(?:ly)?|nearly|almost|mostly|about half|halfway)\b/i
const NOT_DONE = /\b(not (?:yet )?(?:complete|completed|finished|started)|will (?:complete|finish|start)|to (?:be )?complet|remaining|behind)\b/i
/** Sentences that say work did not happen: never evidence that it did. */
const NO_WORK = /\bno (?:work|progress|activity|crew)\b|\b(?:did|could|was|were) not\b|\bnot (?:yet )?(?:started|begun|commenced)\b|\bunable to\b|\bcancell?ed\b|\brained out\b|\bwill (?:start|begin|commence)\b|\bscheduled to (?:start|begin)\b/i
const STOP = new Set(['the', 'and', 'for', 'with', 'level', 'area', 'install', 'installation', 'work', 'phase', 'building', 'complete', 'start', 'finish', 'new', 'all', 'set', 'data', 'hall', 'system', 'systems', 'units'])

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const stem = (w: string) => w.replace(/(ing|es|s)$/, '')
const words = (s: string) => norm(s).split(' ').filter(w => w.length > 2 && !STOP.has(w)).map(stem)
// Lines first (reports are often one fact per line), then sentences.
const sentences = (text: string) => text.split(/[\r\n•]+/).flatMap(line => line.replace(/\s+/g, ' ').split(/(?<=[.!?;])\s+(?=[A-Z0-9"“(])/)).map(s => s.trim()).filter(s => s.length >= 20 && s.length <= 500)
const src = (c: WatchChunk, quote: string): Source => ({ quote: quote.slice(0, 320), title: c.title, citation: c.citation, documentId: c.documentId })

function daysWithin(s: string): { n: number; working: boolean } | null {
  const m = WITHIN.exec(s)
  if (!m) return null
  const n = m[1] ? Number(m[1]) : m[3] ? Number(m[3]) : wordNumber(m[2])
  return n && n <= 365 ? { n, working: !!m[4] && !/^calendar/i.test(m[4]) } : null
}

export interface WatchContext {
  /** Calendar days the forecast is behind the required date (0 or less when on time) */
  daysBehind: number | null
  /** Delay or change sentences found in the correspondence, newest documents first */
  delaysReported: { title: string; activity: string | null }[]
  /** Open change items in the register without a decision */
  openChangeItems: number
  /** Days since the schedule's data date */
  staleDays: number | null
  projectType?: string | null
  /** The required date, and the calendar work days are counted on (damages stated per working day) */
  required?: string | null
  calendar?: WorkCalendar | null
  /** The milestone the days behind are measured against ("T8040 Substantial Completion"), or null for the project finish */
  target?: string | null
}

/**
 * `observations` are the project's site captures. Each carries its status and its activities as data (the person
 * picked them), so nothing is guessed from its words: a capture that says an activity is under way, done or not
 * started is compared with what the schedule records for that activity.
 */
export function projectWatch(chunks: WatchChunk[], activities: WatchActivity[], ctx: WatchContext, observations: SiteObservation[] = [], tzOffsetMinutes = 0): ProjectWatch {
  const contractChunks = chunks.filter(c => CONTRACT_DOC_TYPES.includes(c.docType))
  const designChunks = chunks.filter(c => DESIGN_DOC_TYPES.includes(c.docType))
  const fieldChunks = chunks.filter(c => FIELD_DOC_TYPES.includes(c.docType))

  /* Contract watch */
  const contract: ContractItem[] = []
  const have = new Set<string>()
  const push = (key: string, item: ContractItem) => { if (!have.has(key)) { have.add(key); contract.push(item) } }
  for (const c of contractChunks) for (const s of sentences(c.text)) {
    const period = daysWithin(s)
    if (period && NOTICE.test(s) && DELAY_WORD.test(s)) {
      const hit = ctx.delaysReported[0]
      const active = ctx.delaysReported.length > 0 || ctx.openChangeItems > 0
      const within = `within ${period.n} ${period.working ? 'working ' : ''}days`
      push(`notice:${period.n}${period.working ? ':working' : ''}`, { ...src(c, s), kind: 'notice', days: period.n, ...(period.working ? { dayKind: 'working' as const } : {}), active,
        text: hit ? `Written notice is due ${within} of a delay or change. A delay is reported in ${hit.title}${hit.activity ? ` (about ${hit.activity})` : ''}: confirm the notice has gone out, then add it to the register to clear this reminder.`
          : ctx.openChangeItems > 0 ? `Written notice is due ${within} of a delay or change. ${ctx.openChangeItems} change item${ctx.openChangeItems === 1 ? ' is' : 's are'} open in the register: confirm notice was given for each.`
          : `Written notice is due ${within} of a delay or change. Nothing new on the project triggers it today.` })
    }
    // A sentence that only sets the ceiling is read with the rate it follows, not as a clause of its own.
    if (LD.test(s) && !(isCapOnly(s) && sentences(c.text).some(x => x !== s && LD.test(x) && !isCapOnly(x) && /\$\s?\d/.test(x)))) {
      // The exposure multiplies the daily amount by the days behind the required finish. A clause can tie damages to
      // another milestone ("Ready for Service of Data Hall 1"), so the sentence says what it assumed and points at the quote.
      const behind = Math.max(0, ctx.daysBehind ?? 0)
      // "If Ready for Service of Data Hall 1 is not achieved by …": the clause names its own milestone. When that is not
      // the milestone the forecast is measured against, the days behind are not the days of damages, so no amount is given.
      const named = /\bif\s+(?:the\s+)?(.{3,80}?)\s+(?:is|are|has|have)\s+not\s+(?:been\s+)?(?:achieved|reached|completed|attained)\b/i.exec(s)?.[1]?.trim() ?? null
      const words = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [])
      const sameAsTarget = !named || (ctx.target ? [...words(named)].filter(w => words(ctx.target!).has(w)).length >= 2 : /substantial completion|final completion|the work|the project/i.test(named))
      const appliesTo = sameAsTarget ? null : named
      const end = ctx.required && behind ? addCalendarDays(ctx.required.slice(0, 10), behind) : null
      const f = damagesFinding(s, { behind, workDays: end && ctx.calendar ? workDaysBetween(ctx.required!.slice(0, 10), end, ctx.calendar) : null, calendarName: ctx.calendar?.name ?? null, appliesTo, target: ctx.target ?? null, nearby: c.text })
      push(`ld:${f.key}`, { ...src(c, s), kind: 'damages', perDay: f.perDay, exposure: f.exposure, rate: f.rate, exposureBasis: f.exposureBasis, appliesTo, active: behind > 0, text: f.text })
    }
    if (UPDATE.test(s) && PERIOD.test(s) && !/look[- ]?ahead/i.test(s)) {
      const weekly = /week/i.test(PERIOD.exec(s)![1]) && !/bi-?weekly|two weeks/i.test(s)
      const limit = weekly ? 7 : /bi-?weekly|two weeks/i.test(s) ? 14 : 31
      const late = ctx.staleDays != null && ctx.staleDays > limit
      push('update', { ...src(c, s), kind: 'update', days: limit, active: late,
        text: late ? `Schedule updates are due ${weekly ? 'weekly' : limit === 14 ? 'every two weeks' : 'monthly'}. The schedule's data date is ${ctx.staleDays} days old: an update is overdue.`
          : `Schedule updates are due ${weekly ? 'weekly' : limit === 14 ? 'every two weeks' : 'monthly'}.${ctx.staleDays != null ? ` The data date is ${ctx.staleDays} day${ctx.staleDays === 1 ? '' : 's'} old.` : ''}` })
    }
    if (FLOAT.test(s)) push('float', { ...src(c, s), kind: 'float', active: false, text: 'The contract says who owns float. Read it before spending float on a change or a delay.' })
  }
  contract.sort((a, b) => Number(b.active) - Number(a.active))

  /* Documents against the schedule: systems named in the drawings and specifications that no activity covers */
  const work = activities
  const scheduleText = work.map(a => `${a.name} ${a.wbs ?? ''}`).join('\n')
  const notInSchedule: ScopeGap[] = []
  if (work.length >= 10 && designChunks.length) {
    const dc = ctx.projectType === 'data_center' || /data ?(center|hall)|\bUPS\b|CRAH|\bIST\b/i.test(scheduleText)
    const civil = (CIVIL_PROJECT_TYPES as readonly string[]).includes(ctx.projectType ?? '')
    for (const check of [...(civil ? [] : BUILDING_SCOPE), ...(dc ? DATA_CENTER_SCOPE : [])]) {
      if (check.words.test(scheduleText)) continue
      let found: ScopeGap | null = null
      for (const c of designChunks) {
        const s = sentences(c.text).find(x => check.words.test(x)) ?? (check.words.test(c.text) ? c.text.replace(/\s+/g, ' ').slice(0, 240) : null)
        if (s) { found = { ...src(c, s), label: check.label }; break }
      }
      if (found) notInSchedule.push(found)
    }
  }

  /* The field against the schedule */
  const acts = activities.map(a => ({ a, w: new Set(words(a.name)) })).filter(x => x.w.size >= 2)
  const codes = new Map(activities.map(a => [a.code.toLowerCase(), a]))
  const field: FieldMismatch[] = []
  const seen = new Set<string>()
  // Site captures first, newest first: the latest thing seen on an activity is the one finding it gets.
  for (const o of [...observations].sort((x, y) => y.takenAt.localeCompare(x.takenAt))) {
    if (o.status === 'issue') continue
    const where = o.location ? ` in ${o.location}` : ''
    const source: Source = { quote: (o.text || (o.photos ? 'Photo, no note.' : 'Voice note.')).slice(0, 320), title: `Site capture by ${o.takenBy}${o.location ? `, ${o.location}` : ''}`, citation: localDay(o.takenAt, tzOffsetMinutes) ?? o.takenAt.slice(0, 10), documentId: o.id }
    for (const code of o.activityCodes) {
      const a = codes.get(code.toLowerCase())
      if (!a || seen.has(a.id)) continue
      const ref = { id: a.id, code: a.code, name: a.name }
      const label = `${a.code} ${a.name}`
      if (o.status === 'not_started') {
        // Seen not started, while the schedule had it under way or done ON THAT DAY. Work that began after the
        // capture was taken does not contradict it, and leaves the activity open to newer evidence.
        const on = localDay(o.takenAt, tzOffsetMinutes) ?? o.takenAt.slice(0, 10)
        const startedAfter = !!a.actualStart && a.actualStart.slice(0, 10) > on, finishedAfter = !!a.actualFinish && a.actualFinish.slice(0, 10) > on
        if (a.done && !finishedAfter && !startedAfter) { seen.add(a.id); field.push({ ...source, activity: ref, reported: 'not started', schedule: 'complete', text: `A site capture${where} shows ${label} not started; the schedule shows it complete. Check the actual dates.` }) }
        else if (!a.done && a.started && !startedAfter) { seen.add(a.id); field.push({ ...source, activity: ref, reported: 'not started', schedule: 'in progress', text: `A site capture${where} shows ${label} not started; the schedule shows it in progress. Check the actual start.` }) }
        else if (!a.started && !a.done) seen.add(a.id)
      } else if (a.done) seen.add(a.id)
      else if (!a.started) { seen.add(a.id); field.push({ ...source, activity: ref, reported: o.status === 'complete' ? 'finished' : 'working', schedule: 'not started', text: `A site capture${where} shows ${o.status === 'complete' ? 'finished work' : 'work under way'} on ${label}; the schedule shows it not started. Record the actual start.` }) }
      else if (o.status === 'complete') { seen.add(a.id); field.push({ ...source, activity: ref, reported: 'finished', schedule: 'in progress', text: `A site capture${where} shows ${label} finished; the schedule shows it in progress. Confirm and record the actual finish.` }) }
      // Seen under way and under way in the schedule: they agree, and that is the newest word on this activity.
      else seen.add(a.id)
    }
  }
  for (const c of fieldChunks) for (const s of sentences(c.text)) {
    if (NO_WORK.test(s)) continue
    const partial = PARTIAL.test(s) && !/\b100\s?%/.test(s)
    const finished = FINISHED.test(s) && !NOT_DONE.test(s) && !partial
    const working = WORKING.test(s) || partial
    if (!finished && !working) continue
    let a: WatchActivity | null = null
    for (const t of s.split(/[^A-Za-z0-9._-]+/)) { const x = codes.get(t.toLowerCase()); if (x && /\d/.test(t)) { a = x; break } }
    if (!a) {
      const sw = new Set(words(s))
      let best = 0
      for (const x of acts) { let n = 0; for (const w of x.w) if (sw.has(w)) n++; const share = n / x.w.size; if (n >= 2 && share >= 0.6 && share > best) { best = share; a = x.a } }
    }
    if (!a || a.done || seen.has(a.id)) continue
    const ref = { id: a.id, code: a.code, name: a.name }
    if (!a.started) { seen.add(a.id); field.push({ ...src(c, s), activity: ref, reported: finished ? 'finished' : 'working', schedule: 'not started', text: `The field report describes work on ${a.code} ${a.name}; the schedule shows it not started. Record the actual start.` }) }
    else if (finished) { seen.add(a.id); field.push({ ...src(c, s), activity: ref, reported: 'finished', schedule: 'in progress', text: `The field report reads as if ${a.code} ${a.name} is finished; the schedule shows it in progress. Confirm and record the actual finish.` }) }
  }

  return { contract: contract.slice(0, MAX), notInSchedule: notInSchedule.slice(0, MAX), field: field.slice(0, MAX), read: { contract: new Set(contractChunks.map(c => c.documentId)).size, design: new Set(designChunks.map(c => c.documentId)).size, field: new Set(fieldChunks.map(c => c.documentId)).size } }
}

/** `short` is the one-line form for the attention list (the fact and the number); `text` is the full sentence. */
export interface BriefAlert { level: 'act' | 'watch'; text: string; section: string; short?: string }
