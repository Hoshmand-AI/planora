// Gathers what the Daily Brief needs for one project (org-scoped) and builds it: the living schedule
// (the upload with the edits made in RunF9), the register, signals from correspondence, recent changes,
// the previous update, logic findings and the day's what-if runs.

import { getScheduleSeries } from '@/lib/db'
import { compareSchedules, orderSeries, pickDefaultBase } from '@/lib/analysis/compare'
import { buildDailyBrief, missingScope, pathSettingFinish, type BriefChange, type BriefWhatIf, type DailyBrief, type SiteObservation } from '@/lib/analysis/daily-brief'
import { extractSignals, SIGNAL_DOC_TYPES } from '@/lib/analysis/correspondence'
import { finishMove, finishPosition, finishWho, missedBy } from '@/lib/analysis/finish-position'
import { projectWatch, type BriefAlert, type ProjectWatch, type WatchChunk } from '@/lib/analysis/project-watch'
import { compareSide } from '@/lib/planning/compare-service'
import { isDay } from '@/lib/planning/calendar'
import { loadScheduleData, networkOf } from '@/lib/planning/service'
import { evaluateNetwork, uploadedRecoveryOptions } from '@/lib/planning/uploaded-recovery'
import { remainingOf } from '@/lib/planning/uploaded-edits'
import { outOfSequenceLines } from '@/lib/analysis/logic-lines'
import { suggestLogic } from '@/lib/logic-assist'
import { scopedChunks } from '@/lib/rag/store'
import { currentWorkspaceAccess } from '@/lib/server/workspace-scope'
import { log } from '@/lib/server/log'
import { listRegister, registerKey } from './register'
import { listCaptures } from './site-captures'
import { placeLabel, type SiteCapture } from '@/lib/site/capture'

/** A site capture as the brief reads it: its words, status, activities and place. Never its photo or audio. */
export const toObservation = (c: SiteCapture): SiteObservation => ({
  id: c.id, text: c.note, takenAt: c.takenAt, takenBy: c.createdByName || 'A member', activityCodes: c.activityCodes, location: placeLabel(c), status: c.status,
  photos: c.media.filter(m => m.kind === 'photo').length, voiceNote: c.media.some(m => m.kind === 'audio'),
})

const us = (d: string | null | undefined) => (d ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}` : '—')
const diff = (a: string, b: string) => Math.round((Date.parse(b.slice(0, 10) + 'T00:00:00Z') - Date.parse(a.slice(0, 10) + 'T00:00:00Z')) / 86_400_000)
/** Edits made in the last this-many days are "recent changes". */
export const RECENT_CHANGE_DAYS = 7

export interface BriefOptions { asOf?: string | null; whatIf?: { activity: string; days: number } | null; /** Minutes the reader's clock is behind UTC */ tzOffsetMinutes?: number
  /** Only the attention list is wanted: the what-if runs, the logic findings and the previous update, which it does not use, are left out */ alertsOnly?: boolean }

type LoadedBrief = { brief: DailyBrief; watch: ProjectWatch; alerts: BriefAlert[]; schedule: { id: string; name: string; version: string; editsApplied: number; sourceType: string }; activities: { id: string; code: string; name: string }[] }

/** Most passages one brief reads. */
const MAX_PASSAGES = 3000

export async function loadDailyBrief(scheduleId: string, orgId: string, o: BriefOptions = {}): Promise<LoadedBrief | null> {
  const data = await loadScheduleData(scheduleId, orgId, { basis: 'scenario' })
  if (!data) return null
  const s = data.schedule
  const today = isDay(o.asOf) ? o.asOf : new Date().toISOString().slice(0, 10)
  const net = networkOf(data)
  const base = data.cpm ? evaluateNetwork(net, []) : null
  // The one source of the forecast, the required date and the days between them (also the Overview, Projects and reports).
  const pos = finishPosition(data.analysis)
  const theFinish = pos.beside && pos.lead ? finishWho(pos.lead) : 'the finish'
  const byCode = new Map(data.activities.map(a => [a.activityId.toLowerCase(), a]))
  const byId = new Map(data.activities.map(a => [a.id, a]))
  const openTask = (a: (typeof data.activities)[number] | undefined) => !!a && a.activityType === 'task' && a.status !== 'complete' && !a.actualFinish

  const register = await listRegister(orgId, registerKey(s)).catch(err => { log('warn', 'register unavailable', { error: (err as Error).message }); return [] })
  // Site captures of the last two weeks: what people recorded on site, with the status and activities they picked.
  const observations: SiteObservation[] = await listCaptures(orgId, registerKey(s), { limit: 200, since: new Date(Date.parse(today + 'T00:00:00Z') - 14 * 86_400_000).toISOString() })
    .then(list => list.map(toObservation)).catch(err => { log('warn', 'site captures unavailable', { error: (err as Error).message }); return [] })

  // Signals: unflagged passages of the project's correspondence (never passages that read like instructions).
  let signals: ReturnType<typeof extractSignals> = []
  let docChunks: WatchChunk[] = []
  try {
    const scope = { orgId, scheduleId: s.id, access: await currentWorkspaceAccess() }
    const read = (docTypes?: readonly string[]) => scopedChunks(scope, { includeUnreviewed: true, limit: MAX_PASSAGES, docScope: 'project', docTypes })
    const every = await read()
    // When the limit is reached, correspondence is read by its own query: a large specification book cannot
    // crowd the emails, minutes and daily reports (the newest passages) out of it.
    const correspondence = every.length < MAX_PASSAGES ? every.filter(c => SIGNAL_DOC_TYPES.includes(c.docType)) : await read(SIGNAL_DOC_TYPES)
    const [all, chunks] = [every, correspondence].map(list => list.filter(c => !c.flagged && c.scope === 'project'))
    const seenChunk = new Set(all.map(c => c.chunkId))
    docChunks = [...all, ...chunks.filter(c => !seenChunk.has(c.chunkId))].map(c => ({ documentId: c.documentId, title: c.title, docType: c.docType, citation: c.citation, text: c.text }))
    signals = extractSignals(chunks.map(c => ({ documentId: c.documentId, title: c.title, docType: c.docType, citation: c.citation, text: c.text })),
      data.activities.filter(a => a.activityType === 'task' || a.activityType === 'milestone').map(a => ({ id: a.id, code: a.activityId, name: a.name, open: a.status !== 'complete' && !a.actualFinish })))
  } catch (err) { log('warn', 'correspondence signals unavailable', { error: (err as Error).message }) }

  // Recent changes made in RunF9 (the override layer), newest first.
  const since = Date.now() - RECENT_CHANGE_DAYS * 86_400_000
  const changes: BriefChange[] = data.edits.filter(e => e.status === 'applied' && Date.parse(e.at) >= since).reverse().slice(0, 20)
    .map(e => ({ what: e.label, before: e.before, after: e.after, by: e.byName || 'Member', at: e.at, reason: e.reason, source: e.source ?? 'manual' }))

  // The day's what-if runs: all on the real network, nothing saved.
  const whatIfs: BriefWhatIf[] = []
  // Why the finish did not move, from the activity's own float: "enough float" is only said when it has it.
  const absorbed = (a: (typeof data.activities)[number], days: number): string => {
    const f = Number.isFinite(a.totalFloat) ? Math.round(a.totalFloat) : null
    if (f == null) return 'other work sets that date.'
    if (f >= days) return `it has ${f} work day${f === 1 ? '' : 's'} of float, enough to absorb it.`
    if (f > 0) return `other work sets that date. This activity has only ${f} work day${f === 1 ? '' : 's'} of float, so the work that follows it moves.`
    return `other work sets that date. This activity has no float left (${f} work day${f === -1 ? '' : 's'}), so a date it must meet itself slips further.`
  }
  // A title cut for a heading ends on a whole word.
  const short = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n).replace(/\s+\S*$/, '')}…`)
  const slip = (a: (typeof data.activities)[number], days: number, lead: string): BriefWhatIf | null => {
    if (!base?.measured) return null
    const r = evaluateNetwork(net, [{ kind: 'duration', activityId: a.id, remaining: remainingOf(a) + days }])
    if (!r.measured) return null
    const d = diff(base.measured, r.measured)
    return {
      title: `${lead}: ${a.activityId} ${a.name} +${days} work days`, finishBefore: base.measured, finishAfter: r.measured, days: d,
      text: d > 0 ? `If ${a.activityId} ${a.name} takes ${days} work days longer, ${theFinish} moves from ${us(base.measured)} to ${us(r.measured)} (${d} calendar day${d === 1 ? '' : 's'} later).`
        : `If ${a.activityId} ${a.name} takes ${days} work days longer, ${theFinish} stays ${us(base.measured)}: ${absorbed(a, days)}`,
    }
  }
  if (base && !o.alertsOnly) {
    const pathIds = data.analysis.drivingPath?.ids?.length ? pathSettingFinish(data.analysis.drivingPath) : base.longestPath
    const driver = pathIds.map(id => byId.get(id)).find(a => openTask(a) && remainingOf(a!) > 0)
    if (o.whatIf) {
      const a = byCode.get(o.whatIf.activity.trim().toLowerCase())
      const days = Math.max(1, Math.min(365, Math.round(o.whatIf.days)))
      const w = a && openTask(a) ? slip(a, days, 'Your what-if') : null
      whatIfs.push(w ?? { title: 'Your what-if', text: `No open activity "${o.whatIf.activity.slice(0, 40)}" in this schedule; use an activity ID from the Schedule tab.`, finishBefore: null, finishAfter: null, days: null })
    }
    if (driver) { const w = slip(driver, 5, 'Default what-if'); if (w) whatIfs.push(w) }
    // The same activity and slip is run once: a signal already added to the register is not repeated as correspondence.
    const ran = new Set<string>()
    // What the open change items and the correspondence would do, where they name an activity and a number of days.
    for (const r of register.filter(x => x.status === 'open' && (x.impactDays ?? 0) > 0 && x.activityCodes?.length).slice(0, 2)) {
      const a = r.activityCodes!.map(c => byCode.get(c.toLowerCase())).find(openTask)
      const w = a ? slip(a, r.impactDays!, `Register: ${short(r.title, 60)}`) : null
      if (w) { whatIfs.push(w); ran.add(`${a!.id}:${r.impactDays}`) }
    }
    for (const sg of signals.filter(x => x.activity && x.days && (x.kind === 'delay' || x.kind === 'change')).slice(0, 2)) {
      const a = byId.get(sg.activity!.id)
      if (a && ran.has(`${a.id}:${Math.min(365, sg.days!)}`)) continue
      const w = openTask(a) ? slip(a!, Math.min(365, sg.days!), `Correspondence: ${short(sg.title, 50)}`) : null
      if (w) whatIfs.push(w)
    }
    try {
      const plan = uploadedRecoveryOptions({ ...net, projectType: s.projectType ?? null })
      const best = plan?.options.filter(x => x.daysSaved > 0).sort((x, y) => y.daysSaved - x.daysSaved)[0]
      if (plan && best) whatIfs.push({
        title: `Best recovery option: ${best.title}`, finishBefore: plan.finish, finishAfter: best.newFinish, days: -best.daysSaved,
        text: `${best.title}: ${theFinish} moves from ${us(plan.finish)} to ${us(best.newFinish)} (${best.daysSaved} calendar day${best.daysSaved === 1 ? '' : 's'} earlier). Trade-off: ${best.tradeoff}`,
      })
    } catch (err) { log('warn', 'recovery what-if unavailable', { error: (err as Error).message }) }
  }

  // Logic findings (deterministic; the same engine as Quality → Logic suggestions).
  const lg = o.alertsOnly ? null : suggestLogic(data.activities, data.relationships)
  const logic = !lg ? { looseEnds: 0, outOfSequence: [], proposals: [] } : {
    looseEnds: lg.summary.looseEnds,
    outOfSequence: outOfSequenceLines(lg),
    proposals: lg.suggestions.filter(x => x.action === 'add_link').map(x => ({ text: `Link ${x.predecessor.code} ${x.predecessor.name} → ${x.successor.code} ${x.successor.name}`, reason: `${x.problem} ${x.reason}` })),
  }

  // Since the previous update of the same project.
  let sinceLastUpdate: DailyBrief['changed']['sinceLastUpdate'] = null
  if (s.projectKey && !o.alertsOnly) {
    try {
      const series = orderSeries(await getScheduleSeries(orgId, s.projectKey, s.workspaceId ?? null))
      const idx = series.findIndex(x => x.id === s.id)
      // The same previous update as the reports: the latest with an earlier data date, else the upload before this one.
      const prev = pickDefaultBase(series, s) ?? (idx > 0 ? series[idx - 1] : undefined)
      const p = prev ? await loadScheduleData(prev.id, orgId) : null
      if (p) {
        const after = new Map(data.activities.map(a => [a.activityId, a]))
        // The compare engine's own reading of the pair (the same one Analysis tools shows), not a second count here.
        const c = compareSchedules(compareSide(p), compareSide(data))
        const finish = c.finishActivity ? after.get(c.finishActivity) : undefined
        sinceLastUpdate = {
          version: `${p.schedule.name} (${p.schedule.version})`,
          finishMovedDays: c.finishMovement, finishOf: finish && pos.separate ? `${finish.activityId} ${finish.name}` : null,
          added: c.added.length, deleted: c.deleted.length,
          logicChanges: c.logicAdded.length + c.logicDeleted.length + c.lagChanged.length,
          durationChanges: c.changes.filter(x => x.field === 'duration').length,
          actualsRewritten: c.actualsRewritten.length,
        }
      }
    } catch (err) { log('warn', 'previous update unavailable', { error: (err as Error).message }) }
  }

  const brief = buildDailyBrief({
    today, dataDate: s.dataDate, activities: data.activities, relationships: data.relationships,
    forecastFinish: data.analysis.forecastFinish,
    required: pos.required ? { date: pos.required.date, source: pos.required.source, milestone: pos.lead?.activity ?? null } : null,
    milestoneForecast: pos.lead?.date ?? null, measured: pos.lead?.activity ?? null, measuredLast: pos.lead?.last, beside: pos.beside, projectMissed: pos.projectMissed,
    drivingPathIds: data.analysis.drivingPath?.ids?.length ? pathSettingFinish(data.analysis.drivingPath) : base?.longestPath ?? [],
    register, signals, changes, finishMove: data.editsApplied && data.submittedAnalysis ? finishMove(data.submittedAnalysis, data.analysis, data.activities) : null,
    whatIfs, logic, missingScope: missingScope(data.activities, s.projectType, s.name), sinceLastUpdate, observations, tzOffsetMinutes: o.tzOffsetMinutes ?? 0,
  })
  // The project's documents read against the schedule: contract clauses, drawings and specifications, field reports.
  const watch = projectWatch(docChunks, data.activities.filter(a => a.activityType === 'task' || a.activityType === 'milestone').map(a => ({ id: a.id, code: a.activityId, name: a.name, wbs: a.wbs, actualStart: a.actualStart ?? null, actualFinish: a.actualFinish ?? null, started: !!a.actualStart || a.status === 'in_progress', done: a.status === 'complete' || !!a.actualFinish })), {
    daysBehind: brief.headline.daysBehind, target: brief.headline.milestone, required: pos.required?.date ?? null, calendar: s.calendars?.find(c => c.id === s.defaultCalendarId) ?? s.calendars?.[0] ?? null, staleDays: brief.staleDays, projectType: s.projectType,
    // A delay that has been put in the register has been dealt with as far as the reminder goes.
    delaysReported: signals.filter(x => (x.kind === 'delay' || x.kind === 'change') && !register.some(r => r.sourceQuote === x.quote)).map(x => ({ title: x.title, activity: x.activity ? `${x.activity.code} ${x.activity.name}` : null })),
    openChangeItems: brief.changeItems.filter(c => !register.find(r => r.id === c.id)?.sourceQuote).length,
  }, observations, o.tzOffsetMinutes ?? 0)

  // What needs someone's attention today, most pressing first.
  const alerts: BriefAlert[] = []
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`
  // The short line names the milestone or the activity, so the list does not repeat the count shown beside it.
  const asOf = brief.staleDays ? ` (data date ${us(brief.dataDate)})` : ''
  const late = (rows: typeof brief.overdue.shouldHaveFinished, count: number, verb: string): string | undefined => {
    const r = rows[0]
    if (!r) return undefined
    const first = `${r.code} ${r.name} should have ${verb}${r.date ? ` ${r.date}` : ''}${r.daysLate ? `, ${n(r.daysLate, 'day')} late` : ''}`
    return count > 1 ? `${first}; ${n(count - 1, 'more activity', 'more activities')} also late${asOf}.` : `${first}${asOf}.`
  }
  // Late work with float to spare is worth watching, not acting on today: only late work that is critical, or has used
  // up its float, is an "Act". This is what ranks the list.
  const urgent = (rows: typeof brief.overdue.shouldHaveFinished): 'act' | 'watch' => rows.some(r => r.critical || (r.float ?? 0) <= (r.daysLate ?? 0)) ? 'act' : 'watch'
  // An old file is no evidence of what is late today: its age is the first thing to act on, in place of the late work.
  if (brief.staleNote) alerts.push({ level: 'act', section: 'deadline', text: brief.staleNote })
  // A milestone achieved late is a fact to keep in view; there is nothing left to do about its date today.
  if (brief.headline.status === 'behind' && brief.headline.finished) alerts.push({ level: 'watch', section: 'deadline', text: `${brief.headline.milestone ?? 'The project'} finished ${n(brief.headline.daysBehind!, 'day')} after the required date.`,
    short: `${brief.headline.milestone ?? 'The project'} finished ${brief.headline.forecast}, required ${brief.headline.required}.` })
  else if (brief.headline.status === 'behind') alerts.push({ level: 'act', section: 'deadline', text: `The forecast is ${n(brief.headline.daysBehind!, 'day')} behind the required date.`,
    // A forecast on or before the required date, yet behind: the required date has passed with the work unfinished.
    // Saying "forecast X, required X" there reads as on time, so the line says what is true.
    short: brief.headline.forecast && brief.headline.required
      ? brief.headline.forecast <= brief.headline.required
        ? `${brief.headline.milestone ?? 'The project finish'} was required ${brief.headline.required} and is not finished: ${n(brief.headline.daysBehind!, 'day')} overdue.`
        : `${brief.headline.milestone ?? 'The project finish'} is forecast ${brief.headline.forecast}, required ${brief.headline.required}.`
      : undefined })
  // The milestone's own date says nothing of the project's: a missed Must Finish By is its own alert.
  const pm = pos.projectMissed
  if (pm) alerts.push({ level: pm.finish.finished ? 'watch' : 'act', section: 'deadline', text: `The project ${pm.finish.finished ? 'finished' : 'is forecast to finish'} ${missedBy(pm)}.`,
    short: `${pm.finish.activity ? `${pm.finish.activity.code} ${pm.finish.activity.name}` : 'The last activity'} ${pm.finish.finished ? 'finished' : 'is forecast'} ${pm.finish.date}, ${pm.source} ${pm.date}.` })
  if (brief.overdue.finishCount && !brief.staleNote) alerts.push({ level: urgent(brief.overdue.shouldHaveFinished), section: 'overdue', text: `${n(brief.overdue.finishCount, 'activity', 'activities')} should have finished by now with no actual finish${asOf}.`, short: late(brief.overdue.shouldHaveFinished, brief.overdue.finishCount, 'finished') })
  if (brief.overdue.startCount && !brief.staleNote) alerts.push({ level: urgent(brief.overdue.shouldHaveStarted), section: 'overdue', text: `${n(brief.overdue.startCount, 'activity', 'activities')} should have started by now with no actual start${asOf}.`, short: late(brief.overdue.shouldHaveStarted, brief.overdue.startCount, 'started') })
  // The attention list shows one line per item: the fact and its number. The full sentence stays in `text`.
  const usd = (v: number) => '$' + Math.round(v).toLocaleString('en-US')
  const contractShort = (c: (typeof watch.contract)[number]): string | undefined =>
    c.kind === 'damages' && c.rate && c.appliesTo ? 'Damages of ' + c.rate + ' if ' + c.appliesTo + ' is late.'
      : c.kind === 'damages' && c.rate ? 'Damages of ' + c.rate + (c.exposure ? ': about ' + usd(c.exposure) + ' if they run from the required finish' + (c.exposureBasis && !/^\d+ days?$/.test(c.exposureBasis) ? ' (' + c.exposureBasis + ')' : '') : '') + '.'
      : c.kind === 'notice' && c.days ? 'Written notice is due within ' + c.days + (c.dayKind ? ` ${c.dayKind}` : '') + ' days of a delay or change.'
        : undefined
  for (const c of watch.contract.filter(x => x.active)) alerts.push({ level: 'act', section: 'contract', text: c.text, short: contractShort(c) })
  for (const f of watch.field) alerts.push({ level: 'act', section: 'field', text: f.text, short: f.activity.code + ' ' + f.activity.name + ': reported ' + f.reported + ' on site, ' + f.schedule + ' in the schedule.' })
  // A problem someone recorded on site since the previous working day is for someone to act on.
  for (const o of brief.site.observations.filter(x => x.status === 'issue').slice(0, 3)) {
    const what = o.text ? o.text.split('\n')[0].slice(0, 160) : o.photos ? 'see the photo' : 'listen to the voice note'
    alerts.push({ level: 'act', section: 'site', text: `Problem recorded on site${o.location ? ` in ${o.location}` : ''} by ${o.by}: ${what}`, short: `${o.location ? `${o.location}: ` : ''}${what}` })
  }
  const overdueItems = register.filter(r => r.status === 'open' && r.dueDate && r.dueDate < today)
  if (overdueItems.length) alerts.push({ level: 'act', section: 'register', text: `${n(overdueItems.length, 'register item')} past due: ${overdueItems.slice(0, 2).map(r => r.title).join('; ')}.` })
  const newDelays = signals.filter(x => x.kind === 'delay')
  if (newDelays.length) alerts.push({ level: 'watch', section: 'signals', text: `${n(newDelays.length, 'delay')} reported in emails, minutes or field reports${newDelays[0].activity ? `, including ${newDelays[0].activity.code} ${newDelays[0].activity.name}` : ''}.` })
  if (!brief.staleNote && (brief.today.starting.length || brief.today.finishing.length)) alerts.push({ level: 'watch', section: 'today', text: `Today: ${n(brief.today.starting.length, 'start')} and ${n(brief.today.finishing.length, 'finish', 'finishes')} are scheduled${[...brief.today.starting, ...brief.today.finishing].some(r => r.critical) ? ', some on the critical path' : ''}.` })
  if (brief.lookahead.becomingCritical.length) alerts.push({ level: 'watch', section: 'lookahead', text: `${n(brief.lookahead.becomingCritical.length, 'activity is', 'activities are')} within ${10} work days of becoming critical.` })
  if (watch.notInSchedule.length) alerts.push({ level: 'watch', section: 'documents', text: `The project documents name ${n(watch.notInSchedule.length, 'kind')} of work that no activity covers: ${watch.notInSchedule.slice(0, 3).map(x => x.label).join('; ')}.` })
  if (!brief.staleNote && brief.staleDays != null && brief.staleDays > 10) alerts.push({ level: 'watch', section: 'deadline', text: `Progress is ${brief.staleDays} days old. Record progress or upload an update.` })

  // What to act on comes first; within each level the order above (deadline, late work, contract, field) stands.
  alerts.sort((a, b) => (a.level === 'act' ? 0 : 1) - (b.level === 'act' ? 0 : 1))

  return {
    brief, watch, alerts,
    schedule: { id: s.id, name: s.name, version: s.version, editsApplied: data.editsApplied, sourceType: s.sourceType },
    activities: data.activities.filter(a => (a.activityType === 'task' || a.activityType === 'milestone') && a.status !== 'complete' && !a.actualFinish).map(a => ({ id: a.id, code: a.activityId, name: a.name })),
  }
}
