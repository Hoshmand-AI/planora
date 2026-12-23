'use client'

// The daily brief for one project, shown on the Overview under the finish answer. It is laid out like the picture
// of it on the public page (src/components/landing/Sections.tsx, LiveBrief): a header with the RunF9 logo, the
// project and the date; four figures; then five tabs. Three tabs are the brief written for one reader (project
// manager, field, client) with the detail that reader works from in folded cards; one holds what the project
// records say; one holds the day's what-if runs. A card with nothing in it is not shown. Everything is calculated
// from the schedule and the project's own records.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, Camera, FileText, HardHat, CalendarCheck, CalendarClock, CheckCircle2, ChevronDown, ClipboardCopy, Flag, GitBranch, Loader2, Mail, PlayCircle, Route, ShieldAlert } from 'lucide-react'
import { Disclosure } from '@/components/Disclosure'
import { Logo } from '@/components/Logo'
import { Alert, postJson, buttonClass } from '@/components/ui'
import { Markdown } from '@/components/Markdown'
import { fmtDate, fmtDay, fmtDates } from '@/lib/format'
import type { BriefRow, DailyBrief, RegisterItem, RegisterKind } from '@/lib/analysis/daily-brief'
import type { BriefAlert, ProjectWatch } from '@/lib/analysis/project-watch'
import { briefFigures } from '@/lib/analysis/brief-figures'
import { changedMeta, sinceText } from '@/lib/analysis/brief-changes'
import { useApp } from '@/app/dashboard/layout'


type Audience = 'pm' | 'field' | 'client'
interface BriefData { brief: DailyBrief; watch: ProjectWatch; alerts: BriefAlert[]; email?: { available: boolean; everyMorning: Audience | null }; schedule: { id: string; name: string; version: string; editsApplied: number; sourceType: string }; activities: { id: string; code: string; name: string }[] }
const AUDIENCES: { id: Audience; label: string; hint: string }[] = [
  { id: 'pm', label: 'Project manager', hint: 'Decisions, drivers and exposure' },
  { id: 'field', label: 'Field', hint: 'What to start, finish and protect today' },
  { id: 'client', label: 'Client', hint: 'Status against the required date' },
]
// The card behind each kind of attention item.
const ALERT_CARD: Record<string, string> = { deadline: 'driving', overdue: 'overdue', contract: 'contract', field: 'field', register: 'register', signals: 'signals', today: 'today', lookahead: 'lookahead', documents: 'field', site: 'site' }
// The brief has the same five tabs as the picture of it on the public page: three readers, then what it read and what it ran.
type TabId = Audience | 'records' | 'whatif'
const TABS: { id: TabId; label: string }[] = [
  { id: 'pm', label: 'Project manager' },
  { id: 'field', label: 'Field' },
  { id: 'client', label: 'Client' },
  { id: 'records', label: 'Email and meetings' },
  { id: 'whatif', label: 'What-ifs' },
]
// The tab each folded card sits in, so "Details" in the attention list can open it.
const CARD_TAB: Record<string, TabId> = { driving: 'pm', register: 'pm', today: 'field', overdue: 'field', lookahead: 'field', site: 'field', signals: 'records', contract: 'records', field: 'records' }
// A two-word subject in front of each attention item, so the list can be scanned before it is read.
const ALERT_SUBJECT: Record<string, string> = { deadline: 'Deadline', overdue: 'Overdue', contract: 'Contract', field: 'Field report', register: 'Register', signals: 'Reported delays', documents: 'Scope', today: 'Today', lookahead: 'Coming up', site: 'Site' }
const KIND_LABEL: Record<RegisterKind, string> = { risk: 'Risk', issue: 'Issue', pco: 'PCO', change_request: 'Change request', change_order: 'Change order', amendment: 'Amendment' }
const input = 'border border-warm-300 rounded-lg px-2.5 py-1.5 bg-white text-body text-warm-700'
const btn = buttonClass.secondary
const btnPrimary = buttonClass.primary
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

export function ProjectBrief({ onHeadline, refresh = 0 }: { /** Changes when the page saved something the brief is calculated from */ refresh?: number; /** The deadline position, for the finish answer above: undefined while loading, null when it could not be loaded */ onHeadline?: (h: DailyBrief['headline'] | null | undefined) => void }) {
  const { selectedSchedule, can, openUpload, refreshMetrics, refreshSchedules, reportAlerts } = useApp()
  const sid = selectedSchedule?.id
  const [data, setData] = useState<BriefData | null>(null)
  const [items, setItems] = useState<RegisterItem[]>([])
  const [impact, setImpact] = useState<{ moved: { id: string; code: string; name: string; startDays: number; finishDays: number }[]; movedCount: number } | null>(null)
  const [err, setErr] = useState('')
  const [showWatch, setShowWatch] = useState(false)
  const [asOf, setAsOf] = useState(todayIso)
  // The open tab. Not kept in storage: every visit starts on the project manager's version.
  const [tab, setTab] = useState<TabId>('pm')
  const [whatIf, setWhatIf] = useState<{ activity: string; days: string }>({ activity: '', days: '5' })
  const [ranWhatIf, setRanWhatIf] = useState<{ activity: string; days: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [mailed, setMailed] = useState('')
  const [busy, setBusy] = useState('')
  // Detail cards start folded, except the ones with work to do today; a person's own choice wins after that.
  const [openCards, setOpenCards] = useState<Record<string, boolean>>({})
  // The what-if answer last brought into view (so it is scrolled to once, when it arrives).
  const shownWhatIf = useRef('')
  // Without an AI model, a clause cannot be explained: the button says so instead of returning a readout.
  const [aiOff, setAiOff] = useState(false)
  useEffect(() => { fetch('/api/system').then(r => r.json()).then(d => setAiOff(d.llm?.mode === 'offline')).catch(() => {}) }, [])
  const canWrite = can('schedule.write')

  // Only the newest request may land: a slow answer for one project must never show under another.
  const seq = useRef(0)
  const load = useCallback(async () => {
    if (!sid) return
    const mine = ++seq.current
    setErr('')
    const q = new URLSearchParams({ asOf, tz: String(new Date().getTimezoneOffset()) })
    if (ranWhatIf?.activity) { q.set('whatIfActivity', ranWhatIf.activity); q.set('whatIfDays', ranWhatIf.days) }
    try {
      const [b, r] = await Promise.all([fetch(`/api/schedules/${encodeURIComponent(sid)}/brief?${q}`), fetch(`/api/schedules/${encodeURIComponent(sid)}/register`)])
      const bd = await b.json().catch(() => ({}))
      if (mine !== seq.current) return
      if (!b.ok) { setErr(bd.error || 'The brief could not be loaded.'); return }
      setData(bd)
      if (asOf === todayIso()) reportAlerts(sid, bd.alerts ?? [])
      const rd = await r.json().catch(() => ({}))
      if (mine !== seq.current) return
      setItems(r.ok ? rd.items : [])
      // What the recent changes moved (also marked on the Gantt chart).
      fetch(`/api/schedules/${encodeURIComponent(sid)}/changes`).then(x => (x.ok ? x.json() : null)).then(d => { if (mine === seq.current) setImpact(d) }).catch(() => {})
    } catch { if (mine === seq.current) setErr('Network error. Check your connection and try again.') }
  // `refresh` is not read: a new value means the brief must be read again.
  }, [sid, asOf, ranWhatIf, refresh, reportAlerts])
  // A new project starts clean; a new date or what-if keeps the page on screen while it recalculates.
  useEffect(() => { setData(null); setItems([]); setImpact(null); setRanWhatIf(null); setWhatIf({ activity: '', days: '5' }); setMailed(''); setErr(''); setOpenCards({}); setTab('pm') }, [sid])
  useEffect(() => { load() }, [load])
  useEffect(() => { onHeadline?.(data ? data.brief.headline : err ? null : undefined) }, [data, err, onHeadline])

  const progress = async (row: BriefRow, kind: 'start' | 'finish') => {
    if (!sid || busy) return
    setBusy(row.id + kind); setErr('')
    const day = asOf > todayIso() ? todayIso() : asOf
    const r = await postJson(`/api/schedules/${encodeURIComponent(sid)}/edits`, { change: { kind: 'progress', activityId: row.id, actualStart: day, actualFinish: kind === 'finish' ? day : null }, reason: `Progress reported on the Daily Brief (${kind === 'finish' ? 'finished' : 'started'} ${fmtDate(day)})` })
    setBusy('')
    if (!r.ok) { setErr(r.data.error || 'Progress was not recorded.'); return }
    // The other tabs read the project's numbers and its list of edits from the shared state: bring them up to date too.
    await Promise.all([load(), refreshMetrics().catch(() => {}), refreshSchedules().catch(() => {})])
  }

  // The four figures under the header: the same ones, from the same function, as the email.
  const figures = useMemo(() => (data ? briefFigures(data.brief, data.alerts) : []), [data])
  /** One reader's version as plain text, for "Copy to send". */
  const versionText = (audience: Audience) => {
    if (!data) return ''
    const title = AUDIENCES.find(a => a.id === audience)!.label
    return [`${data.schedule.name}: daily brief for ${fmtDate(data.brief.asOf)} (${title})`, '', ...data.brief.audiences[audience].map(l => `• ${fmtDates(l)}`)].join('\n')
  }

  if (!selectedSchedule) return null
  if (!data) return (
    <div className="text-body text-warm-600" role="status">
      {err ? <><p className="mb-3 text-status-at-risk">{err}</p><button type="button" className={btn} onClick={load}>Try again</button></> : <span className="flex items-center gap-2"><Loader2 size={14} className="animate-spin" aria-hidden /> Reading what needs attention…</span>}
    </div>
  )

  const b = data.brief
  const openItems = items.filter(i => i.status === 'open')
  // Every card starts folded with its count showing; "Details" in the attention list opens the one behind an item.
  const defaultOpen: Record<string, boolean> = {}
  const isOpen = (id: string) => openCards[id] ?? !!defaultOpen[id]
  const toggle = (id: string) => setOpenCards(o => ({ ...o, [id]: !(o[id] ?? !!defaultOpen[id]) }))
  // From the attention list: open the card behind an item and bring it into view.
  const show = (id: string) => {
    setTab(CARD_TAB[id] ?? 'pm')
    setOpenCards(o => ({ ...o, [id]: true }))
    requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(`card-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })))
  }
  const count = (n: number, one: string, many = one + 's') => (n === 0 ? 'None' : `${n} ${n === 1 ? one : many}`)
  // A card with nothing in it is not shown; a group with no cards has no heading.
  const has = {
    today: b.today.starting.length + b.today.finishing.length + b.today.inProgressCount > 0,
    overdue: b.overdue.finishCount + b.overdue.startCount > 0,
    since: b.yesterday.completed.length + b.yesterday.started.length > 0,
    site: (b.site?.count ?? 0) > 0,
    lookahead: b.lookahead.week.length + b.lookahead.month.length + b.lookahead.becomingCritical.length + b.lookahead.milestones.length > 0,
    risks: b.risks.length > 0, issues: b.issues.length > 0,
    signals: b.signals.length > 0, contract: data.watch.contract.length > 0, field: data.watch.field.length + data.watch.notInSchedule.length > 0,
    changed: b.changed.edits.length > 0 || !!b.changed.sinceLastUpdate,
    missing: b.missing.scope.length + b.missing.proposals.length + (b.missing.looseEnds ? 1 : 0) > 0, logic: b.logic.length > 0,
  }

      const attention = data.alerts.length > 0 && (() => {
        // What to act on is listed; what only needs watching is one press away, unless there is nothing to act on.
        const act = data.alerts.filter(a => a.level === 'act'), watch = data.alerts.filter(a => a.level !== 'act')
        const listed = act.length && !showWatch ? act : [...act, ...watch]
        return (
        <section aria-labelledby="alerts-h" className="rounded-[14px] border border-warm-200 bg-white p-4 md:p-5">
          <h3 id="alerts-h" className="text-subhead font-semibold text-ink">Needs attention today <span className="ml-1 text-body font-normal text-warm-600">{act.length ? `${act.length} to act on` : `${watch.length} to watch`}</span></h3>
          <ul className="mt-2 divide-y divide-warm-200 [&>li]:py-2 [&>li]:text-body">
            {listed.map((a, i) => (
              <li key={i} className="flex items-start gap-2.5 text-body text-warm-700">
                <span className={`mt-0.5 h-fit w-[56px] text-center flex-shrink-0 rounded-full px-2 py-0.5 text-caption font-semibold ${a.level === 'act' ? 'bg-status-at-risk-bg text-status-at-risk' : 'bg-status-attention-bg text-status-attention'}`}>{a.level === 'act' ? 'Act' : 'Watch'}</span>
                {/* The kind of item is its own column on a wide screen, so the list can be scanned down its left edge. */}
                <span className="hidden md:block flex-shrink-0 w-[112px] font-semibold text-ink">{ALERT_SUBJECT[a.section] ?? ''}</span>
                <span className="flex-1 min-w-0" title={a.short ? fmtDates(a.text) : undefined}>{ALERT_SUBJECT[a.section] && <span className="md:hidden font-semibold text-ink">{ALERT_SUBJECT[a.section]}. </span>}{fmtDates(a.short ?? a.text)}</span>
                {ALERT_CARD[a.section] && <button type="button" onClick={() => show(ALERT_CARD[a.section])} className="flex-shrink-0 inline-flex items-center gap-0.5 text-body font-semibold text-accent-600 hover:underline">Details<span aria-hidden="true">›</span></button>}
              </li>
            ))}
          </ul>
          {act.length > 0 && watch.length > 0 && <button type="button" aria-expanded={showWatch} onClick={() => setShowWatch(v => !v)} className="mt-2 text-body font-semibold text-accent-600 hover:underline">{showWatch ? 'Show only what to act on' : `Show ${watch.length} more to watch`}</button>}
        </section>
        )
      })()

      const siteGroup = (has.today || has.overdue || has.since || has.site || has.lookahead) && (
        <section aria-label="Today on site" className="space-y-3">
        <h3 className="text-subhead font-semibold text-ink pt-1">Today on site</h3>
        <div className="rounded-[14px] border border-warm-200 bg-white divide-y divide-warm-200">
          {has.today && <Card id="today" open={isOpen('today')} onToggle={() => toggle('today')} meta={`${b.today.starting.length} to start · ${b.today.finishing.length} to finish · ${b.today.inProgressCount} under way`} icon={<CalendarCheck size={15} />} title="Today" sub="What the schedule says happens today">
          <List title="Starts today" rows={b.today.starting} empty="Nothing is scheduled to start." action={canWrite ? r => <RowBtn busy={busy === r.id + 'start'} disabled={!!busy} onClick={() => progress(r, 'start')} label="Mark started" /> : undefined} />
          <List title="Finishes today" rows={b.today.finishing} empty="Nothing is scheduled to finish." action={canWrite ? r => <RowBtn busy={busy === r.id + 'finish'} disabled={!!busy} onClick={() => progress(r, 'finish')} label="Mark finished" /> : undefined} />
          <List title={`Under way (${b.today.inProgressCount})`} rows={b.today.inProgress.slice(0, 6)} empty="Nothing is in progress." dateLabel="finish" action={canWrite ? r => <RowBtn busy={busy === r.id + 'finish'} disabled={!!busy} onClick={() => progress(r, 'finish')} label="Mark finished" /> : undefined} />
          {b.today.inProgressCount > 6 && <p className="text-caption text-warm-600">and {b.today.inProgressCount - 6} more under way; the Gantt chart lists them all.</p>}
        </Card>}
          {has.overdue && <Card id="overdue" open={isOpen('overdue')} onToggle={() => toggle('overdue')} meta={b.overdue.finishCount + b.overdue.startCount ? `${b.overdue.finishCount + b.overdue.startCount} overdue` : 'None'} icon={<AlertTriangle size={15} />} title="Should have happened by now" sub={`${b.overdue.finishCount} finish${b.overdue.finishCount === 1 ? '' : 'es'} and ${b.overdue.startCount} start${b.overdue.startCount === 1 ? '' : 's'} without actual dates`}>
          <List title="Should have finished" rows={b.overdue.shouldHaveFinished} empty="Nothing is past its finish." late action={canWrite ? r => <RowBtn busy={busy === r.id + 'finish'} disabled={!!busy} onClick={() => progress(r, 'finish')} label="Mark finished" /> : undefined} />
          <List title="Should have started" rows={b.overdue.shouldHaveStarted} empty="Nothing is past its start." late action={canWrite ? r => <RowBtn busy={busy === r.id + 'start'} disabled={!!busy} onClick={() => progress(r, 'start')} label="Mark started" /> : undefined} />
          {canWrite && (b.overdue.finishCount + b.overdue.startCount > 0) && <p className="text-caption text-warm-600">“Mark started / finished” records the date above as the actual date, as a RunF9 edit with your name (More, Analysis tools, Edits made in RunF9, where it can be reverted). Update P6 at the next update.</p>}
        </Card>}
          {has.since && <Card id="since" open={isOpen('since')} onToggle={() => toggle('since')} meta={`${b.yesterday.completed.length} finished · ${b.yesterday.started.length} started`} icon={<CheckCircle2 size={15} />} title={`Since ${fmtDate(b.yesterday.date)}`} sub="Completed and started, from actual dates">
          <List title="Completed" rows={b.yesterday.completed} empty="No actual finishes recorded." plain />
          <List title="Started" rows={b.yesterday.started} empty="No actual starts recorded." plain />
        </Card>}
          {has.site && <Card id="site" open={isOpen('site')} onToggle={() => toggle('site')} meta={`${b.site.count} ${b.site.count === 1 ? 'capture' : 'captures'}${b.site.problems ? ` · ${b.site.problems} ${b.site.problems === 1 ? 'problem' : 'problems'}` : ''}`} icon={<Camera size={15} />} title={`Recorded on site since ${fmtDate(b.site.since)}`} sub="What people on site photographed and noted, with the place and the activity.">
          <ul className="space-y-2">{b.site.observations.map(o => (
            <li key={o.id} className="text-body text-warm-700">
              <span className="font-medium text-ink">{o.status === 'issue' ? 'Problem' : o.status === 'complete' ? 'Done' : o.status === 'not_started' ? 'Not started' : 'In progress'}{o.location ? ` · ${o.location}` : ''}</span>
              {o.text ? <span className="block whitespace-pre-line">{o.text}</span> : <span className="block text-warm-600">{o.photos ? 'Photo, no note.' : 'Voice note.'}</span>}
              <span className="block text-caption text-warm-600">{o.activities.map(a => `${a.code} ${a.name}`).join('; ')}{o.activities.length ? ' · ' : ''}{o.by}</span>
            </li>
          ))}</ul>
          <Link href={`/dashboard/site?schedule=${encodeURIComponent(sid!)}`} className="inline-block text-body font-semibold text-accent-600 hover:underline">Open the photos on the Site page</Link>
        </Card>}
          {has.lookahead && <Card id="lookahead" open={isOpen('lookahead')} onToggle={() => toggle('lookahead')} meta={`${b.lookahead.week.length} this week · ${b.lookahead.month.length} this month`} icon={<CalendarClock size={15} />} title="At risk in the next week and month" sub="Critical and near-critical work, and float that is running out">
          <List title="Next 7 days" rows={b.lookahead.week} empty="No critical or near-critical work in the next 7 days." showNote />
          <List title="Next 30 days" rows={b.lookahead.month.slice(0, 8)} empty="None." showNote />
          <List title="About to become critical" rows={b.lookahead.becomingCritical.slice(0, 8)} empty="No work is within 10 work days of becoming critical." showNote dateLabel="start" />
          <List title="Milestones" rows={b.lookahead.milestones} empty="No milestones in the next 30 days." late />
        </Card>}
        </div>
      </section>
      )

      const finishGroup = (
      <section aria-label="What moves the finish" className="space-y-3">
        <h3 className="text-subhead font-semibold text-ink pt-1">What moves the finish</h3>
        <div className="rounded-[14px] border border-warm-200 bg-white divide-y divide-warm-200">
          <Card id="driving" open={isOpen('driving')} onToggle={() => toggle('driving')} meta={b.driving.today ? b.driving.today.code : 'No driving path'} icon={<Route size={15} />} title="What is driving the project" sub="The open activities that set the finish date, in order">
          {b.driving.today ? <p className="text-body text-ink"><strong>{b.staleNote && b.dataDate ? `Driving at the data date ${fmtDate(b.dataDate)}:` : 'Driving today:'}</strong> {b.driving.today.code} {b.driving.today.name}{b.driving.today.date ? `, finish ${fmtDate(b.driving.today.date)}` : ''}</p> : <p className="text-body text-warm-600">No driving path: the schedule has no logic RunF9 can calculate.</p>}
          {b.driving.path.length > 1 && <ol className="list-decimal pl-5 text-body text-warm-700 space-y-0.5">{b.driving.path.map(r => <li key={r.id}>{r.code} {r.name}{r.date ? ` · ${fmtDate(r.date)}` : ''}</li>)}</ol>}
          <Link href={`/dashboard/timeline?schedule=${encodeURIComponent(sid!)}${b.driving.today ? `&a=${encodeURIComponent(b.driving.today.code)}` : ''}`} className="text-body font-medium text-accent-600 hover:underline">Open on the Gantt chart</Link>
        </Card>
          {has.risks && <Card id="risks" open={isOpen('risks')} onToggle={() => toggle('risks')} meta={count(b.risks.length, 'risk')} icon={<ShieldAlert size={15} />} title="Risks the schedule shows" sub="Calculated from the schedule: what could move the finish">
          {b.risks.length === 0 ? <p className="text-body text-warm-600">No schedule risk today.</p> : <ul className="space-y-2">{b.risks.map((r, i) => (
            <li key={i} className="text-body text-warm-700"><span className={`mr-1.5 inline-block px-1.5 py-0.5 rounded text-caption font-semibold ${r.severity === 'high' ? 'bg-status-at-risk-bg text-status-at-risk' : 'bg-status-attention-bg text-status-attention'}`}>{r.severity === 'high' ? 'High' : 'Watch'}</span>{fmtDates(r.text)} <span className="text-caption text-warm-600">({r.source})</span></li>
          ))}</ul>}
        </Card>}
          {has.issues && <Card id="issues" open={isOpen('issues')} onToggle={() => toggle('issues')} meta={count(b.issues.length, 'issue')} icon={<Flag size={15} />} title="Issues the schedule shows" sub="Calculated from the schedule: what is already wrong">
          {b.issues.length === 0 ? <p className="text-body text-warm-600">No open issues.</p> : <ul className="space-y-2">{b.issues.map((r, i) => <li key={i} className="text-body text-warm-700">{fmtDates(r.text)} <span className="text-caption text-warm-600">({r.source})</span></li>)}</ul>}
        </Card>}
        </div>
      </section>
      )

      const whatIfBody = (
        <div className="space-y-3">
          <p className="text-body text-warm-600">Recalculated on the real network; nothing is saved.</p>
          {b.whatIfs.length === 0 ? <p className="text-body text-warm-600">No what-if could be calculated (the schedule has no logic).</p> : <ul className="space-y-2.5">{b.whatIfs.filter(w => !w.title.startsWith('Your what-if')).map((w, i) => (
            <li key={i} className="text-body text-warm-700"><span className="block text-caption font-semibold text-ink">{w.title}</span>{fmtDates(w.text)}</li>
          ))}</ul>}
          {b.whatIfs.some(w => w.title.startsWith('Correspondence') || w.title.startsWith('Register')) && <p className="text-caption text-warm-600">These lengthen the named activity only. If the change adds new work, model it as a fragnet under Health, Delays: the result can differ, because added work sits where the document ties it.</p>}
          <form className="flex flex-wrap items-end gap-2 pt-1" onSubmit={e => { e.preventDefault(); if (whatIf.activity.trim()) setRanWhatIf({ ...whatIf }) }}>
            <datalist id="wi-acts">{data.activities.slice(0, 2000).map(a => <option key={a.id} value={a.code}>{a.name}</option>)}</datalist>
            <label className="text-caption text-warm-600">If this activity<input list="wi-acts" value={whatIf.activity} onChange={e => setWhatIf(w => ({ ...w, activity: e.target.value }))} placeholder="Activity ID" className={`${input} block mt-0.5 w-36`} /></label>
            <label className="text-caption text-warm-600">takes longer by (work days)<input type="number" min={1} max={365} value={whatIf.days} onChange={e => setWhatIf(w => ({ ...w, days: e.target.value }))} className={`${input} block mt-0.5 w-24`} /></label>
            <button type="submit" className={btnPrimary} disabled={!whatIf.activity.trim()}>Run what-if</button>
          </form>
          <div aria-live="polite">
            {b.whatIfs.filter(w => w.title.startsWith('Your what-if')).map((w, i) => (
              <p key={i} ref={el => { if (el && shownWhatIf.current !== w.text) { shownWhatIf.current = w.text; el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) } }} className="rounded-lg border border-accent-600/40 bg-white p-3 text-body text-warm-700"><span className="block text-caption font-semibold text-ink">{w.title}</span>{fmtDates(w.text)}</p>
            ))}
          </div>
        </div>
      )

      const recordsGroup = (has.signals || has.contract || has.field) ? (
      <section aria-label="From the project records" className="space-y-3">
        <h3 className="text-subhead font-semibold text-ink pt-1">From the project records</h3>
        <div className="rounded-[14px] border border-warm-200 bg-white divide-y divide-warm-200">
          {has.signals && <Card id="signals" open={isOpen('signals')} onToggle={() => toggle('signals')} meta={count(b.signals.length, 'sentence')} icon={<Mail size={15} />} title="From emails, meetings and field reports" sub="Sentences in this project’s correspondence that affect the schedule, quoted with their source">
        {b.signals.length === 0 ? (
          <p className="text-body text-warm-600">Nothing yet. Add emails, meeting minutes or transcripts and daily field reports under <Link href="/dashboard/documents" className="font-medium text-accent-600 hover:underline">Project records</Link> (type “Email / letter”, “Meeting minutes / transcript” or “Daily field report”); RunF9 reads them for delays, changes, risks and commitments and ties them to activities.</p>
        ) : (
          <ul className="space-y-2">{b.signals.slice(0, 10).map((s, i) => (
            <li key={i} className="rounded-lg border border-warm-200 p-3 text-body">
              <span className={`mr-1.5 inline-block px-1.5 py-0.5 rounded-full text-caption font-semibold capitalize ${s.kind === 'delay' ? 'bg-status-at-risk-bg text-status-at-risk' : s.kind === 'commitment' ? 'bg-status-on-track-bg text-status-on-track' : 'bg-status-attention-bg text-status-attention'}`}>{s.kind}</span>
              <q className="text-warm-700">{s.quote}</q>
              <span className="block text-caption text-warm-600 mt-1">{s.citation.includes(s.title) ? s.citation : `${s.title} ${s.citation}`}{s.activity ? ` · about ${s.activity.code} ${s.activity.name}` : ''}{s.days ? ` · ${s.days} work day${s.days === 1 ? '' : 's'}` : ''}</span>
              {canWrite && s.kind !== 'commitment' && (items.some(it => it.sourceQuote === s.quote) ? <span className="mt-1.5 block text-caption text-warm-600">In the register</span> : <button type="button" disabled={busy === `sig${i}`} className="mt-1.5 text-caption font-medium text-accent-600 hover:underline" onClick={async () => {
                setBusy(`sig${i}`)
                const r = await postJson(`/api/schedules/${encodeURIComponent(sid!)}/register`, { kind: s.kind === 'change' ? 'pco' : s.kind === 'delay' ? 'issue' : 'risk', title: s.quote.slice(0, 180), impactDays: s.days, activityCodes: s.activity ? [s.activity.code] : [], sourceDocumentId: s.documentId, sourceQuote: s.quote })
                setBusy('')
                if (!r.ok) setErr(r.data.error || 'The item was not added.'); else await load()
              }}>Add to the register</button>)}
            </li>
          ))}</ul>
        )}
      </Card>}
          {has.contract && <Card id="contract" open={isOpen('contract')} onToggle={() => toggle('contract')} meta={data.watch.contract.length ? `${data.watch.contract.filter(c => c.active).length} active of ${data.watch.contract.length}` : 'None found'} icon={<FileText size={15} />} title="Contract watch" sub="Notice periods, damages and update duties, read from the contract and what they mean today">
          {data.watch.contract.length === 0 ? (
            <p className="text-body text-warm-600">{data.watch.read.contract ? 'No notice period, liquidated damages or update duty was found in the contract documents of this project.' : <>Add the contract and the scheduling specification under <Link href="/dashboard/documents" className="font-medium text-accent-600 hover:underline">Project records</Link>. RunF9 will watch the notice periods, the liquidated damages and the update duties against the schedule every day.</>}</p>
          ) : (
            <ul className="space-y-2.5">{data.watch.contract.map((c, i) => (
              <li key={i} className={`rounded-lg border p-3 text-body ${c.active ? 'border-status-at-risk bg-status-at-risk-bg' : 'border-warm-200'}`}>
                <span className="font-medium text-ink">{fmtDates(c.text)}</span>
                <q className="mt-1 block text-warm-700">{c.quote}</q>
                <span className="mt-1 block text-caption text-warm-600">{c.citation.includes(c.title) ? c.citation : `${c.title} ${c.citation}`}</span>
                {(can('ai.use') || aiOff) && <ExplainClause key={`${sid}:${c.title}:${c.quote.slice(0, 40)}`} scheduleId={sid!} title={c.title} quote={c.quote} aiOff={aiOff} />}
              </li>
            ))}</ul>
          )}
          {data.watch.read.contract > 0 && (
            <p className="text-caption text-warm-600">These are the clauses that state a number of days, an amount or a frequency. For obligations worded less directly, <Link href={`/dashboard/ask?schedule=${encodeURIComponent(sid!)}&docs=1&unreviewed=1&q=${encodeURIComponent('List every obligation in the contract documents that carries a deadline, a notice requirement, a submittal or a penalty, with the clause each comes from, and say which ones the current schedule status triggers.')}`} className="font-medium text-accent-600 hover:underline">ask AI to read the contract</Link>; its answer cites each clause.</p>
          )}
        </Card>}
          {has.field && <Card id="field" open={isOpen('field')} onToggle={() => toggle('field')} meta={count(data.watch.field.length + data.watch.notInSchedule.length, 'mismatch', 'mismatches')} icon={<HardHat size={15} />} title="The field and the drawings against the schedule" sub="What the daily reports and the design documents say that the schedule does not">
          <div>
            <h4 className="text-body font-semibold text-ink">In the ground, not in the schedule</h4>
            {data.watch.field.length === 0 ? <p className="text-body text-warm-600">{data.watch.read.field ? 'The daily reports agree with the schedule.' : 'Add daily field reports under Project records to compare the work on site with the schedule.'}</p> : (
              <ul className="space-y-2">{data.watch.field.map((f, i) => (
                <li key={i} className="text-body text-warm-700"><span className="font-medium text-ink">{f.text}</span><q className="block">{f.quote}</q><span className="block text-caption text-warm-600">{f.citation.includes(f.title) ? f.citation : `${f.title} ${f.citation}`}</span></li>
              ))}</ul>
            )}
          </div>
          <div>
            <h4 className="text-body font-semibold text-ink">In the drawings and specifications, not in the schedule</h4>
            {data.watch.notInSchedule.length === 0 ? <p className="text-body text-warm-600">{data.watch.read.design ? 'Every kind of work the design documents name has an activity.' : 'Add drawings and specifications under Project records to check that their scope is in the schedule.'}</p> : (
              <ul className="space-y-2">{data.watch.notInSchedule.map((g, i) => (
                <li key={i} className="text-body text-warm-700"><span className="font-medium text-ink">{g.label}: no activity covers it.</span><q className="block">{g.quote}</q><span className="block text-caption text-warm-600">{g.citation.includes(g.title) ? g.citation : `${g.title} ${g.citation}`}</span></li>
              ))}</ul>
            )}
          </div>
        </Card>}
        </div>
      </section>
      ) : (
        <section aria-label="From the project records" className="space-y-3">
          <h3 className="text-subhead font-semibold text-ink pt-1">From the project records</h3>
          <Link href={`/dashboard/documents?schedule=${encodeURIComponent(sid!)}&add=1`} className="flex items-center gap-3 rounded-[14px] border border-warm-200 bg-white px-4 md:px-5 py-2.5 min-h-[48px] hover:bg-warm-50">
            <span aria-hidden className="inline-flex flex-shrink-0 items-center justify-center w-5 text-warm-600"><Mail size={15} /></span>
            <span className="flex-1 min-w-0 text-subhead font-medium text-ink">No records yet</span>
            <span className="text-body font-semibold text-accent-600">Add emails, minutes or the contract</span>
          </Link>
        </section>
      )

      const registerGroup = (
      <section aria-label="Register and changes" className="space-y-3">
        <h3 className="text-subhead font-semibold text-ink pt-1">Register and changes</h3>
        <div className="rounded-[14px] border border-warm-200 bg-white divide-y divide-warm-200">
          <Card id="register" open={isOpen('register')} onToggle={() => toggle('register')} meta={`${openItems.length} open`} icon={<Flag size={15} />} title="Register: risks, issues and changes">
            <Register sid={sid!} items={items} canWrite={canWrite} activities={data.activities} onChanged={load} today={b.asOf} />
          </Card>
          {has.changed && <Card id="changed" open={isOpen('changed')} onToggle={() => toggle('changed')} meta={changedMeta(b.changed)} icon={<GitBranch size={15} />} title="What changed" sub="Changes made in RunF9 in the last 7 days, and since the previous update">
        {b.changed.finishMovedDays != null && <p className="text-body text-ink">With all RunF9 edits, {b.changed.finishOf ? `${b.changed.finishOf} finishes` : 'the finish is'} <strong>{Math.abs(b.changed.finishMovedDays)} day{Math.abs(b.changed.finishMovedDays) === 1 ? '' : 's'} {b.changed.finishMovedDays > 0 ? 'later' : 'earlier'}</strong> than in the schedule as submitted.</p>}
        {b.changed.edits.length === 0 ? <p className="text-body text-warm-600">No changes were made in RunF9 in the last 7 days.</p> : (
          <ul className="space-y-1.5">{b.changed.edits.map((c, i) => (
            <li key={i} className="rounded-lg border-l-2 border-accent-500 bg-accent-100 px-3 py-2 text-body text-warm-700">
              <span className="font-semibold text-ink">{fmtDates(c.what)}</span>: {fmtDates(c.before)} → {fmtDates(c.after)}
              <span className="block text-caption text-warm-600">{c.by}, {fmtDay(c.at)} · {c.reason}</span>
            </li>
          ))}</ul>
        )}
        {impact && impact.movedCount > 0 && b.changed.edits.length > 0 && (
          <div>
            <p className="text-caption font-semibold text-ink">What these changes move ({impact.movedCount} open {impact.movedCount === 1 ? 'activity' : 'activities'})</p>
            <ul className="text-body text-warm-700">{impact.moved.slice(0, 6).map(m => <li key={m.id}><span className="font-mono text-caption text-warm-600">{m.code}</span> {m.name}: finish {m.finishDays === 0 ? 'unchanged' : `${Math.abs(m.finishDays)} day${Math.abs(m.finishDays) === 1 ? '' : 's'} ${m.finishDays > 0 ? 'later' : 'earlier'}`}</li>)}</ul>
            <Link href={`/dashboard/timeline?schedule=${encodeURIComponent(sid!)}&f=changed`} className="text-body font-medium text-accent-600 hover:underline">See them marked on the schedule</Link>
          </div>
        )}
        {b.changed.sinceLastUpdate
          ? <p className="text-body text-warm-700">Since {b.changed.sinceLastUpdate.version}: {sinceText(b.changed.sinceLastUpdate)}. <Link href={`/dashboard/tools?schedule=${encodeURIComponent(sid!)}#compare`} className="font-medium text-accent-600 hover:underline">See the full comparison</Link></p>
          : <p className="text-body text-warm-600">There is no earlier update of this project to compare with.</p>}
      </Card>}
          {has.missing && <Card id="missing" open={isOpen('missing')} onToggle={() => toggle('missing')} meta={count(b.missing.scope.length + b.missing.proposals.length + (b.missing.looseEnds ? 1 : 0), 'item')} icon={<PlayCircle size={15} />} title="What is missing" sub="Scope and logic the schedule should probably have">
          {b.missing.scope.length > 0 && <div><p className="text-caption font-semibold text-ink">Not found in any activity name or WBS (confirm it is covered):</p><ul className="list-disc pl-5 text-body text-warm-700">{b.missing.scope.map(x => <li key={x}>{x}</li>)}</ul></div>}
          {b.missing.looseEnds > 0 && <p className="text-body text-warm-700">{b.missing.looseEnds} open activit{b.missing.looseEnds === 1 ? 'y has' : 'ies have'} no predecessor or no successor, so a delay there cannot reach the finish date.</p>}
          {b.missing.proposals.length > 0 && <ul className="space-y-1.5">{b.missing.proposals.map((p, i) => <li key={i} className="text-body text-warm-700"><span className="font-medium text-ink">{p.text}</span><span className="block text-caption text-warm-600">{p.reason}</span></li>)}</ul>}
          {b.missing.scope.length === 0 && b.missing.looseEnds === 0 && <p className="text-body text-warm-600">Nothing obvious is missing.</p>}
          <Link href={`/dashboard/quality?schedule=${encodeURIComponent(sid!)}&tab=fix`} className="text-body font-medium text-accent-600 hover:underline">Review and add the links in Quality</Link>
        </Card>}
          {has.logic && <Card id="logic" open={isOpen('logic')} onToggle={() => toggle('logic')} meta={count(b.logicTotal?.links ?? b.logic.length, 'link')} icon={<GitBranch size={15} />} title="Links to double-check" sub="Links that run against the usual order of work. Many are right for the job; look at the ones that are not.">
          <ul className="space-y-1.5">{b.logic.map((p, i) => <li key={i} className="text-body text-warm-700"><span className="font-medium text-ink">{p.text}</span><span className="block text-caption text-warm-600">{p.reason}</span></li>)}</ul>
          <p className="text-body text-warm-600">{b.logicTotal && b.logicTotal.lines > b.logic.length ? `${b.logic.length} of ${b.logicTotal.lines} shown. ` : ''}<Link href={`/dashboard/quality?schedule=${encodeURIComponent(sid!)}&tab=fix`} className="font-medium text-accent-600 hover:underline">Review them in Health</Link></p>
        </Card>}
        </div>
      </section>
      )

  // One reader's version of the brief, with the ways to send it. The tab chooses the reader.
  const version = (audience: Audience) => (
    <div className="space-y-3">
      <p className="text-caption text-warm-600">{AUDIENCES.find(a => a.id === audience)!.hint}. Calculated from the schedule, the register and the records of this project; no AI model writes it, so every line traces to an activity, an item or a quoted passage.</p>
      <ul className="divide-y divide-warm-200 border-y border-warm-200">
        {b.audiences[audience].map((l, i) => <li key={i} className="py-2.5 text-body text-warm-700">{fmtDates(l)}</li>)}
      </ul>
      <div className="flex flex-wrap gap-2 print:hidden">
        <button type="button" className={btn} onClick={async () => { try { await navigator.clipboard.writeText(versionText(audience)); setCopied(true); setTimeout(() => setCopied(false), 2500) } catch { setErr('Copy is not available in this browser; select the text instead.') } }}>
          <ClipboardCopy size={13} className="inline mr-1 -mt-0.5" aria-hidden />{copied ? 'Copied' : 'Copy to send'}
        </button>
        <button type="button" className={btn} disabled={busy === 'mail'} onClick={async () => {
          setBusy('mail'); setMailed('')
          const r = await postJson(`/api/schedules/${encodeURIComponent(sid!)}/brief`, { audience, asOf, tz: new Date().getTimezoneOffset() })
          setBusy(''); setMailed(r.ok ? 'Sent to your email.' : r.data.error || 'The email could not be sent.')
        }}><Mail size={13} className="inline mr-1 -mt-0.5" aria-hidden />{busy === 'mail' ? 'Sending…' : 'Email it to me'}</button>
      </div>
      {mailed && <p role="status" className="text-body text-warm-700">{mailed}</p>}
      {data.email?.available && (
        <label className="flex items-start gap-2 text-body text-warm-700 print:hidden">
          <input type="checkbox" className="mt-0.5" checked={!!data.email.everyMorning} disabled={busy === 'sub'} onChange={async e => {
            setBusy('sub'); setMailed('')
            const r = await postJson(`/api/schedules/${encodeURIComponent(sid!)}/brief`, { audience }, e.target.checked ? 'PUT' : 'DELETE')
            setBusy('')
            if (!r.ok) setMailed(r.data.error || 'The setting was not saved.'); else await load()
          }} />
          <span>Email me this brief every working morning ({AUDIENCES.find(a => a.id === (data.email!.everyMorning ?? audience))!.label} version)</span>
        </label>
      )}
    </div>
  )

  // Arrow keys, Home and End move between the tabs and take the focus with them (WAI-ARIA tabs pattern).
  const onTabKey = (e: React.KeyboardEvent) => {
    const i = TABS.findIndex(t => t.id === tab)
    const n = e.key === 'ArrowRight' ? (i + 1) % TABS.length : e.key === 'ArrowLeft' ? (i + TABS.length - 1) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1
    if (n < 0) return
    e.preventDefault()
    setTab(TABS[n].id)
    document.getElementById(`brief-tab-${TABS[n].id}`)?.focus()
  }
  const panels: Record<TabId, React.ReactNode> = {
    pm: <>{version('pm')}{attention}{finishGroup}{registerGroup}</>,
    field: <>{version('field')}{siteGroup}</>,
    client: version('client'),
    records: recordsGroup,
    whatif: whatIfBody,
  }

  return (
    <section aria-labelledby="brief-h" className="rounded-[14px] border border-warm-200 bg-white">
      {/* The header: the logo, what this is, and the day it is for. The band keeps its colour on paper. */}
      <div className="flex items-center justify-between gap-4 rounded-t-[13px] bg-navy-950 px-4 md:px-5 py-3 [print-color-adjust:exact] [-webkit-print-color-adjust:exact]">
        <Logo variant="light" size="h-[22px]" />
        <div className="min-w-0 text-right leading-tight">
          <h2 id="brief-h" className="text-heading font-semibold text-white">Daily Brief</h2>
          <p className="text-caption text-navy-200 tabular-nums">{fmtDate(b.asOf)}</p>
        </div>
      </div>
      <div className="p-4 md:p-5 space-y-4">
        {err && <Alert tone="error">{err}</Alert>}
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            <p className="text-subhead font-medium text-ink break-words">{data.schedule.name}</p>
            <p className="text-caption text-warm-600">{b.dataDate ? `Data date ${fmtDate(b.dataDate)}` : 'No data date in the schedule'}{data.schedule.editsApplied ? ` · with ${data.schedule.editsApplied} ${data.schedule.editsApplied === 1 ? 'edit' : 'edits'} made in RunF9` : ''}</p>
          </div>
          <label className="text-caption text-warm-600 print:hidden"><span>Brief for</span>
            <input type="date" value={asOf} onChange={e => e.target.value && setAsOf(e.target.value)} className={`${input} block mt-0.5 min-h-[36px]`} />
          </label>
        </div>

        {/* The four figures a reader looks for first, value over caption. A figure that does not exist says so. */}
        <dl className="grid grid-cols-2 lg:grid-cols-4 gap-px overflow-hidden rounded-lg border border-warm-200 bg-warm-200">
          {figures.map(f => (
            <div key={f.id} className="flex flex-col-reverse justify-end bg-white px-3.5 py-3">
              <dt className="mt-0.5 text-caption text-warm-600">{f.label}{f.note ? <span className="block">{f.note}</span> : null}</dt>
              <dd className={`text-heading font-semibold tabular-nums ${f.missing ? 'text-warm-600' : 'text-ink'}`}>{f.value}</dd>
            </div>
          ))}
        </dl>

        {/* The row scrolls sideways inside itself on a narrow screen, so the page never does. */}
        <div role="tablist" aria-label="Who the brief is for, and what it read" onKeyDown={onTabKey} className="-m-1 flex gap-1.5 overflow-x-auto whitespace-nowrap p-1 [&>button]:flex-shrink-0 print:hidden">
          {TABS.map(t => (
            <button key={t.id} id={`brief-tab-${t.id}`} role="tab" type="button" aria-selected={tab === t.id} aria-controls={`brief-panel-${t.id}`} tabIndex={tab === t.id ? 0 : -1}
              onClick={() => setTab(t.id)}
              className={`pressable rounded-lg px-3 min-h-[36px] text-body font-semibold border ${tab === t.id ? 'border-navy-950 bg-navy-950 text-white' : 'border-warm-300 bg-white text-warm-700 hover:text-ink'}`}>
              {t.label}
            </button>
          ))}
        </div>
        {/* Every panel stays in the page, so what was typed or opened in one is kept; on paper all five print, each under its name. */}
        {TABS.map(t => (
          <div key={t.id} id={`brief-panel-${t.id}`} role="tabpanel" aria-labelledby={`brief-tab-${t.id}`} className={`space-y-4 ${tab === t.id ? '' : 'hidden print:block'}`}>
            <h3 className="hidden print:block text-subhead font-semibold text-ink">{t.label}</h3>
            {panels[t.id]}
          </div>
        ))}
      </div>
    </section>
  )
}


function Card({ id, icon, title, sub, meta, open, onToggle, children }: { id: string; icon: React.ReactNode; title: string; sub?: string; meta?: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <section id={`card-${id}`} className="min-w-0 scroll-mt-32 first:rounded-t-[14px] last:rounded-b-[14px]">
      <h3>
        <button type="button" aria-expanded={open} aria-controls={`card-${id}-body`} onClick={onToggle} className="w-full flex items-center gap-3 text-left px-4 md:px-5 py-2.5 min-h-[48px] rounded-[inherit] hover:bg-warm-50 focus-visible:[outline-offset:-2px]">
          <span aria-hidden className="inline-flex flex-shrink-0 items-center justify-center w-5 text-warm-600">{icon}</span>
          <span className="flex-1 min-w-0 text-subhead font-medium text-ink">{title}</span>
          {meta && <span className="text-body text-warm-600 tabular-nums text-right">{meta}</span>}
          <ChevronDown size={16} aria-hidden className={`flex-shrink-0 text-warm-600 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </h3>
      {open && (
        <div id={`card-${id}-body`} className="px-4 md:px-5 pb-5 space-y-3">
          {sub && <p className="text-body text-warm-600">{sub}</p>}
          {children}
        </div>
      )}
    </section>
  )
}

function RowBtn({ label, onClick, busy, disabled }: { label: string; onClick: () => void; busy: boolean; disabled?: boolean }) {
  // One save at a time: every row waits while another row's progress is being recorded.
  return <button type="button" onClick={onClick} disabled={busy || disabled} className="flex-shrink-0 px-1 min-h-[32px] text-body font-semibold text-accent-600 hover:underline disabled:text-warm-600 disabled:no-underline">{busy ? 'Saving…' : label}</button>
}

function List({ title, rows, empty, late, showNote, dateLabel, plain, action }: { title: string; rows: BriefRow[]; empty: string; late?: boolean; showNote?: boolean; dateLabel?: string; /** Dates only: no float (work that is already done) */ plain?: boolean; action?: (r: BriefRow) => React.ReactNode }) {
  return (
    <div>
      <h4 className="text-body font-semibold text-ink">{title}</h4>
      {rows.length === 0 ? <p className="text-body text-warm-600">{empty}</p> : (
        <ul className="divide-y divide-warm-200">
          {rows.map(r => (
            <li key={r.id} className="py-1.5 flex items-start justify-between gap-3 text-body">
              <span className="min-w-0"><span className="font-mono text-caption text-warm-600">{r.code}</span> <span className="text-warm-700">{r.name}</span>
                {r.critical && <span className="ml-1.5 text-caption font-semibold text-status-at-risk">CRITICAL</span>}
                <span className="block text-caption text-warm-600">{r.date ? `${showNote && r.note && !/float/.test(r.note) ? `${r.note} ` : dateLabel ? `${dateLabel} ` : ''}${fmtDate(r.date)}` : ''}{late && r.daysLate ? ` · ${r.daysLate} day${r.daysLate === 1 ? '' : 's'} late` : ''}{showNote && r.note && /float/.test(r.note) ? ` · ${r.note}` : ''}{!plain && !r.critical && r.float != null && !showNote ? ` · float ${r.float}d` : ''}</span>
              </span>
              {action?.(r)}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Register({ sid, items, canWrite, activities, onChanged, today }: { sid: string; items: RegisterItem[]; canWrite: boolean; activities: { id: string; code: string; name: string }[]; onChanged: () => Promise<void>; today: string }) {
  const [f, setF] = useState({ kind: 'risk' as RegisterKind, title: '', owner: '', dueDate: '', impactDays: '', activity: '' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [showClosed, setShowClosed] = useState(false)
  const [all, setAll] = useState(false)
  const add = async () => {
    setBusy(true); setErr('')
    const r = await postJson(`/api/schedules/${encodeURIComponent(sid)}/register`, { kind: f.kind, title: f.title, owner: f.owner || null, dueDate: f.dueDate || null, impactDays: f.impactDays === '' ? null : Number(f.impactDays), activityCodes: f.activity.trim() ? [f.activity.trim()] : [] })
    setBusy(false)
    if (!r.ok) { setErr(r.data.error || 'The item was not added.'); return }
    setF({ ...f, title: '', owner: '', dueDate: '', impactDays: '', activity: '' })
    await onChanged()
  }
  // The item being closed or reopened: its button waits, so a double click cannot close it and reopen it.
  const [pending, setPending] = useState('')
  const setStatus = async (i: RegisterItem, status: 'open' | 'closed') => {
    if (pending) return
    setPending(i.id); setErr('')
    const r = await postJson(`/api/schedules/${encodeURIComponent(sid)}/register?itemId=${encodeURIComponent(i.id)}`, { status }, 'PATCH')
    if (!r.ok) setErr(r.data.error || 'The item was not updated.'); else await onChanged()
    setPending('')
  }
  const shown = items.filter(i => showClosed || i.status === 'open')
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-caption text-warm-600">Entered by your team, separate from what RunF9 calculates above: risks, issues, PCOs, change requests, change orders and contract amendments. Give an item an activity and a number of days and it joins tomorrow’s what-if runs.</p>
        </div>
        {items.some(i => i.status === 'closed') && <label className="text-caption text-warm-700"><input type="checkbox" checked={showClosed} onChange={e => setShowClosed(e.target.checked)} /> Show closed</label>}
      </div>
      {err && <Alert tone="error">{err}</Alert>}
      {shown.length === 0 ? <p className="text-body text-warm-600">No items yet.</p> : (
        <ul className="divide-y divide-warm-200">
          {(all ? shown : shown.slice(0, 3)).map(i => (
            <li key={i.id} className="py-2 flex items-start justify-between gap-3 text-body">
              <span className="min-w-0">
                <span className="mr-1.5 inline-block px-2 py-0.5 rounded-full bg-warm-100 text-caption font-semibold text-ink">{KIND_LABEL[i.kind]}</span>
                <span className={i.status === 'closed' ? 'text-warm-600 line-through' : 'text-warm-700'}>{i.title}</span>
                <span className="block text-caption text-warm-600">{[i.owner && `owner ${i.owner}`, i.dueDate && `due ${fmtDate(i.dueDate)}${i.status === 'open' && i.dueDate < today ? ' (overdue)' : ''}`, i.impactDays != null && `${i.impactDays} work day${Math.abs(i.impactDays) === 1 ? '' : 's'}`, i.activityCodes?.length ? i.activityCodes.join(', ') : null, i.sourceDocumentId ? 'from a project document' : null, `added ${fmtDay(i.createdAt)}${i.createdByName ? ` by ${i.createdByName}` : ''}`].filter(Boolean).join(' · ')}</span>
              </span>
              {canWrite && <button type="button" disabled={!!pending} onClick={() => setStatus(i, i.status === 'open' ? 'closed' : 'open')} className="flex-shrink-0 text-caption font-medium text-accent-600 hover:underline disabled:opacity-60">{i.status === 'open' ? 'Close' : 'Reopen'}</button>}
            </li>
          ))}
        </ul>
      )}
      {shown.length > 3 && <button type="button" aria-expanded={all} onClick={() => setAll(v => !v)} className="text-body font-semibold text-accent-600 hover:underline">{all ? 'Show fewer' : `Show all ${shown.length} items`}</button>}
      {canWrite && (
        <Disclosure title="Add an item">
          <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); add() }}>
            <datalist id="reg-acts">{activities.slice(0, 2000).map(a => <option key={a.id} value={a.code}>{a.name}</option>)}</datalist>
            <label className="text-caption text-warm-600">Type<select value={f.kind} onChange={e => setF({ ...f, kind: e.target.value as RegisterKind })} className={`${input} block mt-0.5`}>{(Object.keys(KIND_LABEL) as RegisterKind[]).map(k => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}</select></label>
            <label className="text-caption text-warm-600 flex-1 min-w-[220px]">What<input value={f.title} onChange={e => setF({ ...f, title: e.target.value })} maxLength={200} placeholder="e.g. Switchgear delivery slips to January" className={`${input} block mt-0.5 w-full`} /></label>
            <label className="text-caption text-warm-600">Owner<input value={f.owner} onChange={e => setF({ ...f, owner: e.target.value })} maxLength={120} className={`${input} block mt-0.5 w-32`} /></label>
            <label className="text-caption text-warm-600">Due<input type="date" value={f.dueDate} onChange={e => setF({ ...f, dueDate: e.target.value })} className={`${input} block mt-0.5`} /></label>
            <label className="text-caption text-warm-600">Impact (work days)<input type="number" value={f.impactDays} onChange={e => setF({ ...f, impactDays: e.target.value })} className={`${input} block mt-0.5 w-24`} /></label>
            <label className="text-caption text-warm-600">Activity<input list="reg-acts" value={f.activity} onChange={e => setF({ ...f, activity: e.target.value })} placeholder="Activity ID" className={`${input} block mt-0.5 w-32`} /></label>
            <button type="submit" disabled={busy || f.title.trim().length < 3} className={btnPrimary}>{busy ? 'Adding…' : 'Add'}</button>
          </form>
        </Disclosure>
      )}
    </div>
  )
}

/**
 * One contract clause explained by the AI model against the project's documents and today's schedule:
 * what it requires, by when, what happens if it is missed, and what to do this week. The answer cites
 * the passages it used. It goes through /api/ask, so the same permission, rate limit and CUI rules apply.
 */
function ExplainClause({ scheduleId, title, quote, aiOff }: { scheduleId: string; title: string; quote: string; aiOff: boolean }) {
  const [state, setState] = useState<{ busy: boolean; answer: string; error: string }>({ busy: false, answer: '', error: '' })
  const question = `In ${title}, this clause reads: "${quote.slice(0, 280)}". In plain language, what does it require of us, by when, and what happens if we miss it? Given where the schedule stands today, what should we do this week? Cite the clause and any related clause.`
  const ask = async () => {
    if (state.busy) return
    setState({ busy: true, answer: '', error: '' })
    try {
      const r = await postJson('/api/ask', { question, scheduleId, useDocuments: true, includeUnreviewed: true })
      const answer = typeof r.data.answer === 'string' ? r.data.answer : ''
      setState({ busy: false, answer, error: r.ok && answer ? '' : String(r.data.error || 'The clause could not be explained. Try again in a moment.') })
    } catch { setState({ busy: false, answer: '', error: 'Could not reach RunF9. Check your connection and try again.' }) }
  }
  if (aiOff) return <p className="mt-1 text-caption text-warm-600">AI is turned off, so this clause is quoted but not explained. An admin can turn AI on under Organization.</p>
  return (
    <div className="mt-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button type="button" onClick={ask} disabled={state.busy} className="text-caption font-medium text-accent-600 hover:underline disabled:opacity-60">
          {state.busy ? <><Loader2 size={12} className="inline animate-spin -mt-0.5 mr-1" aria-hidden />Reading the contract…</> : state.answer ? 'Explain again' : 'Explain this clause'}
        </button>
        <Link className="text-caption text-warm-600 hover:underline" href={`/dashboard/ask?schedule=${encodeURIComponent(scheduleId)}&docs=1&unreviewed=1&q=${encodeURIComponent(question)}`}>Ask a follow-up in Ask AI</Link>
      </div>
      <div aria-live="polite">
        {state.error && <p className="mt-1 text-caption text-status-at-risk">{state.error}</p>}
        {state.answer && (
          <div className="mt-2 rounded-md border border-warm-200 bg-white p-3 text-body text-warm-700">
            <p className="mb-1 text-caption font-semibold text-warm-600">What this means for the project (AI, from your documents)</p>
            <Markdown text={state.answer} />
            <p className="mt-2 text-caption text-warm-600">Written by an AI model from the cited passages. Read the clause itself before acting on it; this is not legal advice.</p>
          </div>
        )}
      </div>
    </div>
  )
}