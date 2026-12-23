'use client'

import { askText } from '@/components/AskText'
import { Suspense, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import {
  ArrowLeft, Loader2, Lock, Download, Send, ChevronDown, ChevronRight,
  AlertTriangle, CheckCircle2, Trash2, Link2, X, RefreshCw, Check, Plus, MessageSquareText,
} from 'lucide-react'
import { Robot, type RobotMood } from '@/components/Robot'
import { MoreNumbers, type NumberRow } from '@/components/plan/MoreNumbers'
import { FinishDistribution } from '@/components/FinishDistribution'
import type { RiskCurve } from '@/lib/planning/risk-curve'
import { RecoveryPanel } from '@/components/plan/RecoveryPanel'
import { MoreMenu } from '@/components/MoreMenu'
import { useDownload } from '@/components/ExportMenu'
import { phaseLabelsFor } from '@/lib/export/wbs'
import { PHASES } from '@/lib/planning/types'
import type {
  Answer, ElicitationResult, GeneratedSchedule, PlanActivity, PlanLink, SourceRef,
} from '@/lib/planning/types'
import type { Evaluation } from '@/lib/planning/evaluation'
import type { EditImpact } from '@/lib/planning/overrides'
import type { RecoveryPlan } from '@/lib/planning/recovery'
import type { CheckGuidance } from '@/lib/analysis/dcma-guidance'
import { projectMissedLine, type FinishPosition } from '@/lib/analysis/finish-position'
import { fmtDate, fmtDates, fmtDateTime } from '@/lib/format'
import { usePageTitle } from '@/components/usePageTitle'
import { useUrlTab } from '@/components/useUrlTab'
import { useApp } from '../../layout'
import type { AdaptiveInterview } from '@/lib/planning/adaptive'
import { SmartInterview } from '@/components/interview/SmartInterview'
import { DocumentPrefill } from '@/components/interview/DocumentPrefill'
import { PlainEnglishEdit, type EditPreview } from '@/components/PlainEnglishEdit'
import { PROVIDER_LABEL, type ProviderName } from '@/lib/llm/gateway'
import { Disclosure } from '@/components/Disclosure'
import { ResourcesPanel } from '@/components/ResourcesPanel'

interface Review { id: string; reviewer: string; verdict: string; comment: string; at: string }
interface Plan {
  id: string; name: string; answers: Record<string, Answer>; generated: GeneratedSchedule | null
  reviews: Review[]; audit: { at: string; by: string; action: string; detail?: string }[]; scheduleId: string | null
  version: number
}
interface View {
  plan: Plan; elicitation: ElicitationResult; adaptive: AdaptiveInterview; evaluation: Evaluation | null
  llm: { mode: 'cloud' | 'local' | 'offline'; airgapped: boolean; provider?: ProviderName | null; model: string | null; certified?: boolean; error?: string; cuiWarning?: string }
  history: { projectCount: number; similarCount: number } | null
  answered: { id: string; prompt: string; section: string; label: string; status: string; value: Answer['value'] | null; note: string | null; custom: boolean }[]
  recovery: RecoveryPlan | null
  /** The milestone, required date and days late (src/lib/analysis/finish-position.ts); null before there is a schedule */
  finish: FinishPosition | null
  guidance: (CheckGuidance & { decision: { decision: 'accept' | 'fix'; note: string; by: string; at: string } | null })[]
  /** The latest scheduler change, which can be undone */
  undo?: { at: string; by: string; summary: string } | null
}

type Tab = 'interview' | 'schedule' | 'evaluation' | 'audit'

const SOURCE_LABEL: Record<SourceRef['kind'], string> = {
  user: 'Your answer', file: 'Uploaded file', catalog: 'Regional catalog', firm_history: 'Firm history', template: 'Template',
  model: 'AI suggestion', override: 'Override', assumption: 'Assumption',
}
export default function PlanPage() {
  // The open tab is in the address, and reading it on the client needs a boundary.
  return <Suspense fallback={null}><Plan /></Suspense>
}

function Plan() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const [view, setView] = useState<View | null>(null)
  const [wanted, setTab, setDefaultTab] = useUrlTab<Tab>(['interview', 'schedule', 'evaluation', 'audit'], 'interview')
  // Without a schedule only the interview and the audit log have anything to show.
  const tab: Tab = view?.plan.generated || wanted === 'audit' ? wanted : 'interview'
  const opened = useRef(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [publishedId, setPublishedId] = useState('')
  const [dateAlerts, setDateAlerts] = useState<string[]>([])
  const [focusCodes, setFocusCodes] = useState<string[] | null>(null)
  const [conflict, setConflict] = useState(false)
  // Monte Carlo result for the plan version on screen; when present it is THE forecast shown everywhere.
  // Fetched as soon as the plan version has a schedule (not only when the Evaluation tab opens), so
  // the header shows the same Monte Carlo P50/P80 as the Basis of Schedule and the PDF.
  const [sra, setSra] = useState<Sra | null>(null)
  const [sraState, setSraState] = useState<SraState>('idle')
  const planVersion = view?.plan.version
  const hasCpm = !!view?.plan.generated?.cpm
  const versionRef = useRef(planVersion)
  versionRef.current = planVersion
  const runSra = useCallback(async () => {
    const forVersion = versionRef.current
    setSraState('running')
    try {
      const res = await fetch(`/api/plans/${id}/risk`)
      // Not in the organization's plan (402): say so instead of "could not run, try again".
      if (res.status === 402) { setSraState('locked'); return }
      if (!res.ok) throw new Error()
      const data = await res.json()
      // A result for an older version must never be shown as this version's forecast.
      if (versionRef.current === forVersion) setSra(data)
      setSraState('idle')
    } catch { setSraState('error') }
  }, [id])
  useEffect(() => {
    setSra(null)
    setSraState('idle')
    if (hasCpm) runSra()
  }, [planVersion, hasCpm, runSra])
  const { can, refreshSchedules, setSelectedSchedule } = useApp()
  usePageTitle(view ? ['Plan', view.plan.name] : null)
  const stickyRef = useRef<HTMLDivElement>(null)
  const [stickyTop, setStickyTop] = useState(0)
  useEffect(() => {
    // On a phone this header scrolls away, and what is above a section is the app's own top bar.
    const measure = () => setStickyTop(document.querySelector('header')?.getBoundingClientRect().height ?? 0)
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  const load = useCallback(async () => {
    const res = await fetch(`/api/plans/${id}`).catch(() => null)
    const data = res ? await res.json().catch(() => ({})) : {}
    if (!res?.ok || !data.plan) { setError(data.error || (res ? 'Could not load plan.' : 'Network error. Check your connection and reload the page.')); return }
    // A plan that already has a schedule opens on it; a new one opens on the interview.
    if (!opened.current) { opened.current = true; if (data.plan?.generated) setDefaultTab('schedule') }
    setView(data)
  }, [id, setDefaultTab])
  useEffect(() => { load() }, [load])

  const [pendingEdits, setPendingEdits] = useState<unknown[]>([])
  const impactText = (im: EditImpact) => `Finish ${fmtDate(im.finishBefore)} → ${fmtDate(im.finishAfter)} (${im.finishDeltaDays >= 0 ? '+' : ''}${im.finishDeltaDays} days)${im.criticalAdded.length ? `; now critical: ${im.criticalAdded.slice(0, 6).join(', ')}` : ''}${im.criticalRemoved.length ? `; no longer critical: ${im.criticalRemoved.slice(0, 6).join(', ')}` : ''}.`
  const previewText = async (instruction: string): Promise<EditPreview | { error: string }> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (view?.plan.version) headers['x-plan-version'] = String(view.plan.version)
    const res = await fetch(`/api/plans/${id}/edit/interpret`, { method: 'POST', headers, body: JSON.stringify({ instruction }) }).catch(() => null)
    const d = res ? await res.json().catch(() => ({})) : { error: 'Network error.' }
    if (!res?.ok) return { error: String(d.error || 'The change could not be read.') }
    setPendingEdits(d.edits)
    const im = d.impact as EditImpact
    const details = [
      ...(im.criticalAdded.length ? [`Now critical: ${im.criticalAdded.slice(0, 12).join(', ')}.`] : []),
      ...(im.criticalRemoved.length ? [`No longer critical: ${im.criticalRemoved.slice(0, 12).join(', ')}.`] : []),
    ]
    return {
      clauses: (d.clauses as { text: string; method?: 'rules' | 'model'; summary?: string; error?: string }[]).map(c => ({ text: c.text, method: c.method, what: c.summary, error: c.error })),
      count: (d.edits as unknown[]).length, finishBefore: im.finishBefore, finishAfter: im.finishAfter, finishDeltaDays: im.finishDeltaDays, details, note: d.note ?? null,
    }
  }
  const applyText = async (reason: string) => {
    const edits = pendingEdits.map(e => ({ ...(e as Record<string, unknown>), reason }))
    const data = await call('edit', `/api/plans/${id}/edit`, { method: 'POST', body: JSON.stringify({ edits, source: 'instruction' }) })
    if (!data?.impact) return { error: 'The change was not applied; see the message above.' }
    setPendingEdits([])
    return { done: `${data.summary}. ${impactText(data.impact as EditImpact)}` }
  }
  const undoLast = async () => {
    const data = await call('edit', `/api/plans/${id}/edit/undo`, { method: 'POST', body: '{}' })
    if (!data?.impact) return { error: 'Nothing was undone; see the message above.' }
    return { done: `${data.summary}. ${impactText(data.impact as EditImpact)}` }
  }

  const call = async (key: string, url: string, init: RequestInit): Promise<Record<string, unknown> | null> => {
    setBusy(key); setError(''); setConflict(false)
    try {
      // Send the version this screen is showing; the server refuses the write if someone else changed the plan since.
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (view?.plan.version) headers['x-plan-version'] = String(view.plan.version)
      const res = await fetch(url, { headers, ...init })
      const data = await res.json()
      if (res.status === 409 && data.code === 'conflict') { setConflict(true); return null }
      // Publishing a late plan (or one without a matching template) needs an explicit confirmation.
      if (res.status === 409 && data.code === 'publish_confirmation_required') return { confirmRequired: true, warnings: data.warnings || [] }
      if (!res.ok) { setError(data.error || 'Request failed.'); return null }
      if (data.plan) setView(data as View)
      return data
    } catch {
      setError('Network error.')
      return null
    } finally {
      setBusy(null)
    }
  }

  const recover = async (optionId: string) => {
    const data = await call('recover', `/api/plans/${id}/recover`, { method: 'POST', body: JSON.stringify({ optionId }) })
    if (data) setNotice(`Applied: ${data.applied}. New finish ${(data.plan as Plan).generated?.cpm?.projectFinish}. Every change is in the audit trail and can be overridden.`)
  }
  const decide = async (key: string, decision: 'accept' | 'fix' | null, note: string) => {
    const data = await call('decide', `/api/plans/${id}/decide`, { method: 'POST', body: JSON.stringify({ key, decision, note }) })
    if (data) setNotice(decision === 'accept' ? 'Recorded as accepted with your justification (it appears in the Basis of Schedule).' : decision === 'fix' ? 'Marked to fix.' : 'Decision cleared.')
    return !!data
  }
  const showCodes = (codes: string[]) => { setFocusCodes(codes); setTab('schedule'); window.scrollTo({ top: 0 }) }
  const addNote = async (text: string) => {
    const data = await call('note', `/api/plans/${id}`, { method: 'PATCH', body: JSON.stringify({ addNote: text }) })
    if (data) setNotice(view?.plan.generated ? 'Added. Click Regenerate to include it in the Basis of Schedule; add it as an activity on the Schedule tab if it is work.' : 'Added to the project brief.')
    return !!data
  }
  const saveAnswers = async (answers: Record<string, Partial<Answer> | null>, key = 'answer:batch') => {
    const data = await call(key, `/api/plans/${id}`, { method: 'PATCH', body: JSON.stringify({ answers }) })
    const errs = data?.errors as Record<string, string> | undefined
    if (errs && Object.keys(errs).length) setError(Object.values(errs)[0])
    const issues = (data?.newDateIssues as { text: string }[] | undefined) || []
    if (issues.length) setDateAlerts(issues.map(i => i.text))
    if (typeof data?.markingNote === 'string') setNotice(data.markingNote)
  }
  const saveAnswer = (qid: string, a: Partial<Answer> | null) => saveAnswers({ [qid]: a }, `answer:${qid}`)
  const generate = async (fresh = false) => {
    const hadSchedule = !!view?.plan.generated
    const data = await call('generate', `/api/plans/${id}/generate`, { method: 'POST', body: JSON.stringify({ fresh }) })
    if (data) { setTab('schedule'); setNotice(fresh ? 'Rebuilt from scratch (overrides discarded).' : hadSchedule ? 'Schedule regenerated from the latest answers. Your overrides were kept.' : 'Schedule generated. Open any activity to see why it is there, or override it.') }
  }
  const publish = async () => {
    let data = await call('publish', `/api/plans/${id}/publish`, { method: 'POST', body: '{}' })
    if (data?.confirmRequired) {
      const warnings = (data.warnings as { text: string }[]).map(w => `• ${w.text}`).join('\n\n')
      if (!confirm(`Publish this plan as a baseline anyway?\n\n${warnings}`)) return
      data = await call('publish', `/api/plans/${id}/publish`, { method: 'POST', body: JSON.stringify({ confirm: true }) })
    }
    if (data) {
      // Make the published schedule the open project, so Overview and the other tabs work at once.
      await refreshSchedules().catch(() => {})
      if (data.schedule) { setSelectedSchedule(data.schedule as never); setPublishedId(String((data.schedule as { id: string }).id)) }
      setNotice(`Published. Overview, Health, the Gantt chart and Ask now work on this schedule; it is also the baseline for progress updates.${data.marking ? ` ${(data.marking as { note: string }).note}` : ''}`)
    }
  }
  const suggest = async () => {
    const data = await call('suggest', `/api/plans/${id}/suggest`, { method: 'POST', body: '{}' })
    if (data) setNotice(`${data.added} follow-up question(s) added by the AI model.`)
  }
  const remove = async () => {
    if (!confirm('Delete this plan? This cannot be undone.')) return
    const res = await fetch(`/api/plans/${id}`, { method: 'DELETE' }).catch(() => null)
    const d = res ? await res.json().catch(() => ({})) : {}
    if (res?.ok) { if (d.warning) alert(`Deleted. ${d.warning}`); router.push('/dashboard/plan'); return }
    setError(d.error || 'The plan was not deleted. Try again.')
  }

  if (!view) {
    return <div className="px-6 py-10 text-warm-400 text-body flex items-center gap-2">{error || <><Loader2 size={14} className="animate-spin" /> Loading plan…</>}</div>
  }
  const { plan, elicitation: el, evaluation: ev, llm } = view
  const g = plan.generated

  // The same milestone, dates and days as the Overview of the published schedule and the Projects row.
  const pos = view.finish
  const missed = Math.max(0, pos?.daysLate ?? 0)
  // The date the interview asks for is the project's, so the last activity must meet it; a date typed on the Overview is the milestone's.
  const lead = pos?.lead ?? null, beside = pos?.beside ?? null
  const finishName = beside && lead ? lead.activity?.name ?? 'the last activity' : null
  const required = pos?.required?.date ?? null
  const failing = ev ? ev.dcma.checks.filter(c => c.result === 'fail').length : 0
  const openDecisions = view.guidance.filter(x => !x.decision).length
  const fc = headline(ev, sra)
  const ad = view.adaptive
  // Scroll so a section lands just below the frozen header (whatever its height on this screen).
  const scrollToSection = (sid: string) => setTimeout(() => {
    const el = document.getElementById(sid)
    if (!el) return
    const sticky = stickyRef.current && getComputedStyle(stickyRef.current).position === 'sticky' ? stickyRef.current.getBoundingClientRect().bottom : stickyTop
    window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - sticky - 12, behavior: 'smooth' })
  }, 50)
  const goTab = (t: Tab) => { setTab(t); window.scrollTo({ top: 0 }) }
  const goEvaluation = () => goTab('evaluation')
  const goRecovery = () => { setTab('schedule'); scrollToSection('recovery') }
  const recoveryCount = view.recovery?.options.filter(o => o.id !== 'move_date' && o.daysSaved > 0).length ?? 0
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

  // One mood and one plain sentence for where this plan stands; the most urgent thing wins.
  const status: { mood: RobotMood; text: React.ReactNode; onClick?: () => void; action?: string; hasFinish?: boolean } =
    busy === 'generate' ? { mood: 'working', text: 'Building your schedule…' }
    : !g ? (ad.enoughToBuild
      ? { mood: 'waiting', text: 'Ready to build: nothing left would move your finish much', onClick: () => goTab('interview') }
      : { mood: 'waiting', text: `${plural(ad.remainingThatMatter, 'question')} could still move your finish — answer what you can, then build`, onClick: () => goTab('interview') })
    : missed > 0 ? { mood: 'worried', text: <>{plural(missed, 'day')} late: {finishName ?? 'forecast'} {fmtDate(lead?.date)}, required {fmtDate(required)}</>, action: recoveryCount ? `${plural(recoveryCount, 'way')} to recover` : view.recovery ? 'See your options' : 'See the evaluation', onClick: view.recovery ? goRecovery : goEvaluation, hasFinish: true }
    : pos?.projectMissed ? { mood: 'worried', text: `${projectMissedLine(pos.projectMissed)}`, action: view.recovery ? 'See your options' : 'See the evaluation', onClick: view.recovery ? goRecovery : goEvaluation, hasFinish: true }
    : !ad.enoughToBuild && ad.remainingThatMatter > 0 ? { mood: 'waiting', text: `${plural(ad.remainingThatMatter, 'question')} could still move your finish`, onClick: () => goTab('interview') }
    : openDecisions > 0 ? { mood: 'waiting', text: `On track — ${plural(openDecisions, 'quality check')} could use your decision`, onClick: goEvaluation }
    : { mood: 'done', text: required ? <>On track: {finishName ?? 'forecast finish'} {fmtDate(lead?.date)}, {pos?.daysLate === 0 ? 'the required date' : <>before the required {fmtDate(required)}</>}</> : <>Schedule built: {finishName ?? 'forecast finish'} {fmtDate(lead?.date)}</>, hasFinish: true }

  const aiLabel = llm.mode === 'cloud' ? 'Cloud AI' : llm.mode === 'local' ? 'On-prem AI' : 'Rules only'
  const numbers: NumberRow[] = [
    { key: 'questions', label: 'Questions that matter', value: ad.enoughToBuild ? 'none left' : String(ad.remainingThatMatter),
      explain: `Open interview questions whose answer could still move the finish by ${ad.thresholdDays} days or more. Answer them, then rebuild; your overrides are kept.`, go: { label: 'Interview', onClick: () => goTab('interview') } },
    ...(g?.cpm ? [{ key: 'finish', label: finishName ?? 'Finish', value: fmtDate(lead?.date ?? g.cpm.projectFinish),
      explain: finishName ? `The forecast for ${lead!.activity ? `${lead!.activity.code} ` : ''}${finishName}, ${lead!.last ? 'the last activity, which the required date applies to' : 'the milestone the finish is measured on'}, if every activity takes its planned duration.` : 'The critical-path finish if every activity takes its planned duration.', go: { label: 'Schedule', onClick: () => goTab('schedule') } }] : []),
    ...(beside ? [{ key: 'other', label: beside.last ? 'Last activity' : beside.activity?.name ?? 'Milestone', value: fmtDate(beside.date), explain: beside.last ? `When all the work is done, closeout included${beside.activity ? `: ${beside.activity.code} ${beside.activity.name}` : ''}.` : 'The contract milestone. The work after it, closeout included, must still meet the required date.' }] : []),
    ...(g ? [{ key: 'start', label: 'Start', value: fmtDate(g.projectStart), explain: 'The first day of the plan, from your interview answers.' }] : []),
    ...(g ? [{ key: 'activities', label: 'Activities', value: `${g.activities.length} · ${g.activities.filter(a => g.cpm?.times?.[a.id]?.critical).length} critical`,
      explain: 'Everything in the schedule, and how many of them are on the critical path (no float).', go: { label: 'Schedule', onClick: () => goTab('schedule') } }] : []),
    ...(g ? [{ key: 'overrides', label: 'Your overrides', value: String(g.activities.filter(a => a.overrides?.length).length + g.links.filter(l => l.overrides?.length).length + (g.removed?.length || 0)),
      explain: 'Activities and links you changed by hand. They are kept when the schedule is regenerated.' }] : []),
    ...(required ? [{ key: 'required', label: 'Required finish', value: fmtDate(required), explain: pos?.required?.entered ? 'The date entered on the Overview of the published schedule.' : 'The date the project must be complete by, from your interview answers.' }] : []),
    ...(missed > 0 ? [{ key: 'late', label: 'Behind the required date', value: plural(missed, 'day'), tone: 'bad' as const,
      explain: `Calendar days ${finishName ?? 'the forecast finish'} is after the required date.`, ...(view.recovery ? { go: { label: 'Ways to recover', onClick: goRecovery } } : {}) }] : []),
    ...(fc ? [{ key: 'p50p80', label: fc.method === 'monte_carlo' ? 'Monte Carlo P50/P80' : 'Rule-based P50/P80', value: `${fmtDate(fc.p50)} / ${fmtDate(fc.p80)}`,
      explain: <>P50 is a coin-flip date: half the likely outcomes finish by then. P80 is the date you can commit to with 80% confidence.{fc.method === 'monte_carlo' ? ' From simulating the whole network many times.' : ' A quick rule-based estimate until the simulation has run.'}</>, go: { label: 'Risk analysis', onClick: goEvaluation } }] : []),
    ...(ev ? [{ key: 'quality', label: 'Quality', value: `${ev.grade} · ${ev.score}`,
      explain: 'Overall grade (0–100) from the DCMA checks, interview readiness, realism, coverage and expert review.', go: { label: 'Evaluation', onClick: goEvaluation } }] : []),
    ...(ev ? [{ key: 'dcma', label: 'DCMA', value: `${ev.dcma.passed}/${ev.dcma.applicable}`, tone: failing ? 'warn' as const : undefined,
      explain: 'The DCMA 14-point assessment, a standard schedule health check from the U.S. Defense Contract Management Agency: checks passing out of those that apply.', go: { label: failing ? `${failing} to fix` : 'Details', onClick: goEvaluation } }] : []),
    { key: 'ai', label: 'AI', value: <span className="inline-flex items-center gap-1">{llm.airgapped && <Lock size={11} aria-label="Air-gapped" />}{aiLabel}</span>,
      explain: llm.model ? `${llm.model}${llm.provider ? ` · ${PROVIDER_LABEL[llm.provider]}` : ''}${llm.certified === false ? ' · approved alternate (not certified)' : ''}` : 'No AI model is used: questions, durations and logic come from RunF9’s rules and your firm’s data.' },
  ]

  // One obvious next step; everything else is quieter.
  const canPublish = !!g && can('plan.publish')
  // Before there is a schedule the one next step is in the interview itself (answer, then build), so this header carries no button.
  const primary: 'publish' | 'export' | null = !g ? null : canPublish && !plan.scheduleId ? 'publish' : 'export'
  // Answers given after the schedule was last built: the interview says so and offers the rebuild.
  const changedSinceBuild = g ? Object.values(plan.answers).filter(a => !!a?.answeredAt && a.answeredAt > g.generatedAt).length : 0
  const headerLoud = !(missed > 0 && recoveryCount > 0) && !(tab === 'interview' && !!g)
  const quiet = 'pressable inline-flex items-center gap-1.5 rounded-lg border border-warm-300 bg-white px-3.5 h-9 text-body font-medium text-ink hover:bg-warm-100 disabled:opacity-50'
  const loud = 'pressable inline-flex items-center gap-1.5 rounded-lg bg-accent-600 hover:bg-accent-700 text-white px-4 h-9 text-body font-semibold disabled:opacity-50'

  return (
    <div className="px-4 md:px-6 pb-8">
      {/* Frozen summary: what this plan is, where it stands, and the tabs — stays visible while scrolling (on wider screens), under the app's 48px bar */}
      <div ref={stickyRef} className="relative md:sticky md:top-12 z-30 -mx-4 md:-mx-6 px-4 md:px-6 pt-4 pb-3 bg-white/95 backdrop-blur border-b border-warm-200 mb-5">
        <Link href="/dashboard" className="md:hidden inline-flex items-center gap-1 text-body text-warm-500 hover:text-ink"><ArrowLeft size={12} aria-hidden /> Projects</Link>
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-x-4 gap-y-2 mt-0.5">
          <h1 className="page-title min-w-0 truncate" title={plan.name}>{plan.name}</h1>
          <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
            {g && <ExportMenu id={plan.id} primary={primary === 'export' && headerLoud} />}
            {canPublish && <button onClick={publish} disabled={!!busy} className={primary === 'publish' && headerLoud ? loud : quiet}>
              {busy === 'publish' ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Send size={13} aria-hidden />} {primary === 'publish' ? 'Publish' : 'Publish update'}
            </button>}
            {g && can('plan.write') && <MoreMenu label="More plan actions" items={[
              { label: busy === 'generate' ? 'Regenerating…' : 'Regenerate from the interview', icon: <RefreshCw size={15} aria-hidden />, onSelect: () => { if (!busy) void generate(false) } },
              { label: 'Discard overrides and rebuild', danger: true, onSelect: () => { if (!busy && confirm('Rebuild from the interview and discard all overrides?')) void generate(true) } },
            ]} />}
          </div>
        </div>
        {(g || busy === 'generate') && (
        <div data-mood={status.mood} className="mood-tile mt-3 rounded-[14px] border px-2 py-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
          <Robot mood={status.mood} size={40} className="flex-shrink-0" />
          <div className="flex-1 min-w-[180px] text-heading font-medium text-ink leading-snug py-1">
            {status.onClick
              ? <button onClick={status.onClick} className="group text-left">{status.text}{' '}<span className="whitespace-nowrap font-semibold text-accent-600 group-hover:underline">{status.action ? <>· {status.action} </> : null}<span aria-hidden>→</span></span></button>
              : <span role="status">{status.text}</span>}
          </div>
          <div className="flex items-center gap-2 ml-auto">
            {/* The finish date is said once: here only when the sentence beside it does not already carry it. */}
            {g?.cpm && !status.hasFinish && <div className="whitespace-nowrap"><div className="text-subhead font-semibold text-ink tabular-nums">{fmtDate(lead?.date ?? g.cpm.projectFinish)}</div><div className="text-caption text-warm-600">{finishName ?? 'Forecast finish'}</div></div>}
            <MoreNumbers rows={numbers} />
          </div>
        </div>
        )}
        <div role="tablist" aria-label="Plan sections" className="mt-3 inline-flex max-w-full overflow-x-auto rounded-lg bg-warm-100 p-0.5 gap-0.5">
          {(['interview', 'schedule', 'evaluation', 'audit'] as Tab[]).map(t => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} disabled={t !== 'interview' && t !== 'audit' && !g}
              className={`pressable flex-shrink-0 px-3.5 py-1.5 rounded-md text-body font-medium whitespace-nowrap disabled:opacity-40 ${tab === t ? 'bg-white text-ink shadow-[0_1px_2px_rgba(29,33,37,0.12)]' : 'text-warm-600 hover:text-ink'}`}>
              {t === 'interview' ? <>Interview{g && !ad.enoughToBuild && ad.remainingThatMatter > 0 ? <span className="ml-1.5 rounded-full bg-warm-200 text-warm-700 px-1.5 py-px text-caption font-semibold"><span className="sr-only">, </span>{ad.remainingThatMatter} open</span> : null}</> : t === 'schedule' ? 'Schedule' : t === 'evaluation' ? <>Evaluation{failing ? <span className="ml-1.5 rounded-full bg-status-attention-bg text-status-attention px-1.5 py-px text-caption font-semibold"><span className="sr-only">, </span>{failing} to fix</span> : null}</> : 'Audit trail'}
            </button>
          ))}
        </div>
      </div>

      {conflict && (
        <Banner kind="warn" onClose={() => setConflict(false)}>
          Someone else changed this plan since you opened it, so your last change was not saved (nothing was overwritten).{' '}
          <button onClick={() => { setConflict(false); load() }} className="underline font-semibold">Load the latest version</button>, then make your change again.
        </Banner>
      )}
      {!can('plan.write') && (
        <Banner kind="warn">
          You have read-only access to plans{can('plan.review') ? ' (you can record expert reviews on the Evaluation tab)' : ''}. Ask an admin of your organization if you need to make changes.
        </Banner>
      )}
      {notice && <Banner kind="ok" onClose={() => setNotice('')}>{fmtDates(notice)}{publishedId && notice.startsWith('Published') ? <> <Link href={`/dashboard/project?schedule=${publishedId}`} className="font-semibold underline">Open today’s brief</Link></> : null}</Banner>}
      {error && <Banner kind="error" onClose={() => setError('')}>{error}</Banner>}
      {dateAlerts.length > 0 && (
        <Banner kind="warn" onClose={() => setDateAlerts([])}>
          <span className="font-semibold">These dates don&apos;t fit together:</span>
          <ul className="list-disc ml-5 mt-1 space-y-0.5">{dateAlerts.map((t, i) => <li key={i}>{fmtDates(t)}</li>)}</ul>
        </Banner>
      )}

      {tab === 'interview' && (<>
        {llm.cuiWarning && ['cui', 'classified'].includes(String(plan.answers['security.classification']?.value ?? (plan.answers['security.classification']?.status === 'withheld' ? 'classified' : ''))) && (
          <p role="alert" className="mb-3 border-l-2 border-status-at-risk pl-3 text-body text-warm-700"><strong className="font-semibold text-ink">CUI or classified project.</strong> {llm.cuiWarning} RunF9 will not send this plan to a cloud AI model.</p>
        )}
        <div className="max-w-[760px] mx-auto"><DocumentPrefill planId={id} canWrite={can('plan.write')} onSave={saveAnswers} /></div>
        <SmartInterview el={el} adaptive={view.adaptive} answered={view.answered} hasSchedule={!!g} changedSinceBuild={changedSinceBuild} canWrite={can('plan.write')} busy={busy} llm={llm} history={view.history}
          onAnswer={saveAnswer} onAnswerMany={saveAnswers} onSuggest={suggest} onGenerate={() => generate(false)} onAddNote={addNote} />
      </>)}
      {tab === 'schedule' && g && <ScheduleTab plan={plan} textEdit={can('plan.write') ? (<>
        <PlainEnglishEdit id={id} examples="For example: “extend Spread Footings by 5 days”, “start A1070 3 days after A1060 starts”, “add &quot;Owner move-in&quot; (10 days) after A1300”, “rename A1050 to &quot;Roof membrane&quot;”."
          preview={previewText} apply={applyText} undo={undoLast} />
        {view.undo && <p className="text-caption text-warm-600 mt-2">Last change: {view.undo.summary} ({view.undo.by}, {fmtDateTime(view.undo.at)}). <button type="button" disabled={!!busy} onClick={() => { void undoLast().then(r => { if ('done' in r && r.done) setNotice(r.done) }) }} className="text-accent-600 underline">Undo it</button></p>}
      </>) : null} onEdit={async (edit) => {
        const data = await call('edit', `/api/plans/${id}/edit`, { method: 'POST', body: JSON.stringify({ edit }) })
        if (data?.impact) {
          const im = data.impact as EditImpact
          setNotice(`${data.summary}. Finish ${im.finishBefore} → ${im.finishAfter} (${im.finishDeltaDays >= 0 ? '+' : ''}${im.finishDeltaDays} days)${im.criticalAdded.length ? `; now critical: ${im.criticalAdded.slice(0, 6).join(', ')}` : ''}${im.criticalRemoved.length ? `; no longer critical: ${im.criticalRemoved.slice(0, 6).join(', ')}` : ''}.`)
          return true
        }
        return false
      }} busy={busy} recovery={view.recovery} onRecover={recover} onInterview={() => setTab('interview')} focusCodes={focusCodes} onClearFocus={() => setFocusCodes(null)} />}
      {tab === 'evaluation' && g && ev && <EvaluationTab ev={ev} plan={plan} sra={sra} sraState={sraState} onRunSra={runSra} busy={busy} guidance={view.guidance} onRecovery={goRecovery} onDecide={decide} onShowCodes={showCodes} onInterview={() => setTab('interview')} onReview={async (body) => { const d = await call('review', `/api/plans/${id}/review`, { method: 'POST', body: JSON.stringify(body) }); if (d) setNotice('Review recorded.'); return !!d }} />}
      {tab === 'audit' && <AuditTab plan={plan} onDelete={can('plan.write') ? remove : undefined} fullLog={can('audit.read')} />}
    </div>
  )
}

/* ─── Shared bits ────────────────────────────────────── */

/** A stored value ("on track", "missing") as a label: first letter capital, nothing shouted. */
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * The one P50/P80 forecast this page shows: Monte Carlo once it has run for this version, otherwise
 * the rule-based estimate, labeled as such (mirrors headlineForecast() in lib/planning/evaluation).
 */
function headline(ev: Evaluation | null, sra: Sra | null) {
  if (!ev) return null
  if (sra) {
    const required = sra.required?.date ?? ev.forecast.requiredFinish
    return { method: 'monte_carlo' as const, short: 'Monte Carlo', label: 'Monte Carlo', p50: sra.percentiles.p50, p80: sra.percentiles.p80, required, meets: required ? sra.percentiles.p80 <= required : undefined }
  }
  return { method: 'rule_based' as const, short: 'rule-based', label: 'Rule-based estimate', p50: ev.forecast.p50, p80: ev.forecast.p80, required: ev.forecast.requiredFinish, meets: ev.forecast.p80MeetsRequired }
}

function Banner({ kind, children, onClose }: { kind: 'ok' | 'error' | 'warn'; children: React.ReactNode; onClose?: () => void }) {
  const style = kind === 'ok' ? 'border-status-on-track bg-status-on-track-bg' : kind === 'error' ? 'border-status-at-risk bg-status-at-risk-bg' : 'border-status-attention bg-status-attention-bg'
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} className={`border-l-2 ${style} text-body text-warm-700 px-3 py-2 rounded-md mb-4 flex items-start gap-2`}>
      <div className="flex-1">{children}</div>
      {onClose && <button onClick={onClose} aria-label="Dismiss" className="text-warm-400 hover:text-warm-600"><X size={14} aria-hidden="true" /></button>}
    </div>
  )
}

function Sources({ sources }: { sources: SourceRef[] }) {
  return (
    <div className="flex flex-wrap gap-1.5 mt-2">
      {sources.map((s, i) => (
        <span key={i} title={s.detail} className="text-caption text-warm-600 bg-warm-50 border border-warm-200 rounded-md px-1.5 py-0.5">
          <span className="font-semibold">{SOURCE_LABEL[s.kind]}:</span> {s.label}
        </span>
      ))}
    </div>
  )
}

function ExportMenu({ id, primary = false }: { id: string; primary?: boolean }) {
  const [open, setOpen] = useState(false)
  const { busy, error, save } = useDownload()
  // The menu stays open while the file is made, and when it could not be made: the reason is shown in it.
  const item = (format: string, label: string, sub: string) => (
    <button key={format} type="button" disabled={!!busy} onClick={async () => { if (await save(format, `/api/plans/${id}/export?format=${format}`)) setOpen(false) }} className="block w-full px-3 py-2 text-left hover:bg-warm-100">
      <span className="flex items-center gap-2 text-ink">{label}{busy === format && <Loader2 size={13} className="animate-spin" aria-hidden />}</span><span className="block text-caption text-warm-400">{sub}</span>
    </button>
  )
  const group = (title: string) => <div className="px-3 pt-2 pb-1 text-caption font-semibold text-warm-400">{title}</div>
  return (
    <div className="relative">
      <button onClick={() => setOpen(o => !o)} aria-expanded={open} className={primary
        ? 'pressable flex items-center gap-1.5 rounded-lg bg-accent-600 hover:bg-accent-700 text-white px-4 h-9 text-body font-semibold'
        : 'pressable flex items-center gap-1.5 rounded-lg border border-warm-300 bg-white px-3.5 h-9 text-body font-medium text-ink hover:bg-warm-100'}>
        <Download size={13} aria-hidden /> Export <ChevronDown size={12} aria-hidden />
      </button>
      {open && <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />}
      {open && (
        <div className="rise-in absolute left-0 md:left-auto md:right-0 mt-1 w-[min(calc(100vw-2rem),20rem)] bg-white border border-warm-200 rounded-2xl shadow-[0_12px_40px_-12px_rgba(29,33,37,0.25)] z-20 py-1.5 text-body overflow-hidden">
          {error && <p role="alert" className="px-3 py-2 text-status-at-risk">{error}</p>}
          {group('Scheduling software')}
          {item('xer', 'Primavera P6 (.xer)', 'Native P6 file: WBS, calendars, logic, constraints')}
          {item('xml', 'MS Project (.xml)', 'Opens in MS Project; P6 can import it too')}
          {group('Excel')}
          {item('xlsx-p6', 'Excel — P6-style layout', 'WBS bands, colors, indentation, Gantt bars')}
          {item('xlsx-import', 'Excel — for import into P6 / MS Project', 'Import-ready sheets and instructions')}
          {item('csv', 'CSV activity table', 'Flat table with rationale and sources')}
          {group('Documents')}
          {item('pdf', 'PDF schedule report', 'Summary page + P6-style Gantt, 11×17')}
          {item('bos-pdf', 'Basis of Schedule (PDF)', 'Assumptions, sources, critical path, review')}
          {item('docx', 'Basis of Schedule (Word)', 'The same narrative, for editing')}
          {item('md', 'Basis of Schedule (Markdown)', 'Plain text')}
        </div>
      )}
    </div>
  )
}

/* ─── Schedule (explainable + overridable) ───────────── */

type EditBody = Record<string, unknown>

function ScheduleTab({ plan, textEdit, onEdit, busy, recovery, onRecover, onInterview, focusCodes, onClearFocus }: {
  plan: Plan; textEdit: React.ReactNode; onEdit: (e: EditBody) => Promise<boolean>; busy: string | null
  recovery: RecoveryPlan | null; onRecover: (id: string) => void; onInterview: () => void
  focusCodes: string[] | null; onClearFocus: () => void
}) {
  // Changing a plan needs plan.write: read-only roles see the schedule and its reasons, without the controls.
  const canWrite = useApp().can('plan.write')
  const g = plan.generated!
  const t = g.cpm?.times || {}
  const [open, setOpen] = useState<string | null>(null)
  const [filter, setFilter] = useState<'all' | 'critical' | 'low' | 'overridden'>('all')
  // One editing tool open at a time, and none until it is asked for: the schedule itself comes first.
  const [tool, setTool] = useState<'text' | 'add' | null>(null)
  const [openPhases, setOpenPhases] = useState<Set<string>>(new Set())
  const byId = useMemo(() => new Map(g.activities.map(a => [a.id, a])), [g])
  const start = Date.parse(g.projectStart)
  const span = Math.max(1, Date.parse(g.cpm?.projectFinish || g.projectStart) - start)
  const is = {
    all: () => true,
    critical: (a: PlanActivity) => !!t[a.id]?.critical,
    low: (a: PlanActivity) => a.rationale.confidence === 'low',
    overridden: (a: PlanActivity) => !!a.overrides?.length,
  }
  const scoped = g.activities.filter(a => !focusCodes || focusCodes.includes(a.code))
  const rows = scoped.filter(is[filter])
    .sort((a, b) => (t[a.id]?.earlyStart || '').localeCompare(t[b.id]?.earlyStart || '') || a.code.localeCompare(b.code))
  // A long schedule opens as its phases, each a summary row; a short or filtered one is shown in full.
  const labels = phaseLabelsFor(String(plan.answers['project.type']?.value ?? '') || null, g.activities.map(a => a.category))
  const narrowed = filter !== 'all' || !!focusCodes || g.activities.length <= 30
  const groups = PHASES.map(ph => ({ ph, rows: rows.filter(a => a.phase === ph) })).filter(x => x.rows.length)
  const allOpen = groups.every(x => openPhases.has(x.ph))
  // When the whole plan is critical (it is late), "critical" on every row says nothing.
  const allCritical = g.activities.every(a => t[a.id]?.critical)
  const togglePhase = (ph: string) => setOpenPhases(prev => { const n = new Set(prev); if (n.has(ph)) n.delete(ph); else n.add(ph); return n })
  const pos = (from?: string, to?: string) => from && to
    ? { left: `${((Date.parse(from) - start) / span) * 100}%`, width: `${Math.max(0.6, ((Date.parse(to) - Date.parse(from) + 86_400_000) / span) * 100)}%` } : { left: '0%', width: '0%' }
  const chip = (on: boolean) => `pressable inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-body font-semibold border ${on ? 'bg-accent-100 text-accent-700 border-accent-500' : 'bg-white text-ink border-warm-300 hover:border-navy-900'}`
  const toolButton = (on: boolean) => `pressable inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-body font-medium ${on ? 'border-accent-500 bg-accent-100 text-accent-700' : 'border-warm-300 bg-white text-ink hover:bg-warm-100'}`

  return (
    <div>
      {recovery && <RecoveryPanel r={recovery} busy={canWrite ? busy : 'read-only'} onRecover={onRecover} onInterview={onInterview} />}
      {focusCodes && (
        <div className="border-l-2 border-accent-500 bg-accent-100 text-body text-warm-700 px-3 py-2 rounded-md mb-3 flex items-center gap-3">
          <span className="flex-1">Showing the {focusCodes.length} activities flagged by the quality check.</span>
          <button onClick={onClearFocus} className="text-body font-medium text-ink underline">Show all</button>
        </div>
      )}
      {(g.cpm?.warnings?.length ?? 0) > 0 && <Banner kind="warn">{g.cpm!.warnings.slice(0, 3).join(' · ')}</Banner>}

      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
          {(['all', 'critical', 'low', 'overridden'] as const).map(f => {
            const n = scoped.filter(is[f]).length
            // A filter with nothing behind it, or with everything behind it, is not offered.
            return (f === 'all' || filter === f || (n > 0 && n < scoped.length)) && (
              <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)} className={chip(filter === f)}>
                {filter === f && <Check size={14} aria-hidden="true" />}{f === 'all' ? 'All' : f === 'critical' ? 'Critical path' : f === 'low' ? 'Low confidence' : 'Overridden'} <span className={`tabular-nums font-medium ${filter === f ? 'text-accent-700' : 'text-warm-600'}`}>{n}</span>
              </button>
            )
          })}
        </div>
        <span className="flex-1" />
        {!narrowed && <button type="button" onClick={() => setOpenPhases(allOpen ? new Set() : new Set(groups.map(x => x.ph)))} className="text-body font-medium text-accent-600 hover:underline px-1">{allOpen ? 'Collapse all' : 'Expand all'}</button>}
        {canWrite && textEdit && <button type="button" aria-expanded={tool === 'text'} onClick={() => setTool(v => v === 'text' ? null : 'text')} className={toolButton(tool === 'text')}><MessageSquareText size={14} aria-hidden="true" /> Describe a change</button>}
        {canWrite && <button type="button" aria-expanded={tool === 'add'} onClick={() => setTool(v => v === 'add' ? null : 'add')} className={toolButton(tool === 'add')}><Plus size={14} aria-hidden="true" /> Add activity</button>}
      </div>
      {tool === 'text' && textEdit && <div className="mb-4">{textEdit}</div>}
      {tool === 'add' && canWrite && <AddActivity activities={g.activities.slice().sort((a, b) => (t[a.id]?.earlyStart || '').localeCompare(t[b.id]?.earlyStart || ''))} onEdit={onEdit} busy={busy} onClose={() => setTool(null)} />}

      <div tabIndex={0} role="region" aria-label="Activities (scrolls sideways on small screens)" className="bg-white border border-warm-200 rounded-[14px] overflow-x-auto">
        <table className="w-full text-body min-w-[760px]">
          <caption className="sr-only">Activities by phase. Open a phase to list its activities; open an activity to see why it is there and how it is sequenced{canWrite ? ', or to override it' : ''}.</caption>
          <thead>
            <tr className="text-left text-caption font-medium text-warm-500 border-b border-warm-200">
              <th className="px-3 py-2.5 w-6"><span className="sr-only">Open</span></th><th className="px-2 py-2.5 font-medium">ID</th><th className="px-2 py-2.5 font-medium">Activity</th><th className="px-2 py-2.5 font-medium text-right"><abbr title="Duration in work days (cd = calendar days)" className="no-underline">Days</abbr></th>
              <th className="px-2 py-2.5 font-medium">Start</th><th className="px-2 py-2.5 font-medium">Finish</th><th className="px-2 py-2.5 font-medium text-right"><abbr title="Total float: work days this activity can slip before it delays the finish" className="no-underline">Float</abbr></th><th className="px-2 py-2.5 font-medium">Confidence</th><th className="px-3 py-2.5 font-medium w-[22%]">Timeline</th>
            </tr>
          </thead>
          <tbody>
            {groups.map(({ ph, rows: list }) => {
              const shown = narrowed || openPhases.has(ph)
              const from = list.map(a => t[a.id]?.earlyStart).filter(Boolean).sort()[0]
              const to = list.map(a => t[a.id]?.earlyFinish).filter(Boolean).sort().at(-1)
              const critical = list.filter(a => t[a.id]?.critical).length
              return (
                <Fragment key={ph}>
                  <tr onClick={narrowed ? undefined : () => togglePhase(ph)} className={`border-b border-warm-200 bg-warm-50 ${narrowed ? '' : 'cursor-pointer hover:bg-warm-100'}`}>
                    <th scope="rowgroup" colSpan={4} className="px-3 py-2.5 text-left font-normal whitespace-nowrap">
                      {narrowed
                        ? <span className="font-semibold text-ink">{labels[ph] || ph}</span>
                        : <button type="button" aria-expanded={shown} onClick={e => { e.stopPropagation(); togglePhase(ph) }} className="inline-flex items-center gap-2 font-semibold text-ink">
                            <ChevronRight size={14} aria-hidden="true" className={`text-warm-600 transition-transform ${shown ? 'rotate-90' : ''}`} />{labels[ph] || ph}
                          </button>}
                      <span className="ml-2 text-caption text-warm-600">{list.length} {list.length === 1 ? 'activity' : 'activities'}{critical && !allCritical ? ` · ${critical === list.length ? 'all' : critical} critical` : ''}</span>
                    </th>
                    <td className="px-2 py-2.5 tabular-nums text-warm-700 whitespace-nowrap">{fmtDate(from)}</td>
                    <td className="px-2 py-2.5 tabular-nums text-warm-700 whitespace-nowrap">{fmtDate(to)}</td>
                    <td colSpan={2} />
                    <td className="px-3 py-2.5">
                      <div className="relative h-1.5 bg-warm-200/60 rounded-sm"><div className="absolute top-0 h-full rounded-sm bg-bar-todo/50" style={pos(from, to)} /></div>
                    </td>
                  </tr>
                  {shown && list.map(a => {
                    const tm = t[a.id]
                    const bar = pos(tm?.earlyStart, tm?.earlyFinish)
                    return (
                      <ActivityRows key={a.id} a={a} tm={tm} left={parseFloat(bar.left)} width={parseFloat(bar.width)} open={open === a.id} onToggle={() => setOpen(o => o === a.id ? null : a.id)}
                        links={g.links} byId={byId} onEdit={onEdit} busy={busy} canWrite={canWrite} />
                    )
                  })}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>

      {(g.notes?.length ?? 0) > 0 && (
        <div className="mt-4">
          <Disclosure title="Notes about how this schedule was built" meta={g.notes!.length}>
            <ul className="space-y-1.5">{g.notes!.map((n, i) => <li key={i} className="text-body text-warm-600">{fmtDates(n)}</li>)}</ul>
          </Disclosure>
        </div>
      )}
      {(g.removed?.length ?? 0) > 0 && (
        <div className="mt-4 text-body text-warm-500">
          <div className="font-semibold text-warm-600 mb-1">Removed by scheduler</div>
          {g.removed!.map(r => <div key={r.id}>· {r.name} — {r.override.reason} ({r.override.by})</div>)}
        </div>
      )}
    </div>
  )
}

function AddActivity({ activities, onEdit, busy, onClose }: { activities: PlanActivity[]; onEdit: (e: EditBody) => Promise<boolean>; busy: string | null; onClose: () => void }) {
  const [name, setName] = useState('')
  const [dur, setDur] = useState('10')
  const [after, setAfter] = useState('')
  const [before, setBefore] = useState('')
  const [reason, setReason] = useState('')
  const opt = (a: PlanActivity) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>
  return (
    <div className="border border-warm-200 rounded-lg p-4 mb-4 bg-white">
      <div className="text-subhead font-semibold text-ink mb-2">Add an activity the tool doesn&apos;t know about</div>
      <div className="grid grid-cols-1 md:grid-cols-6 gap-2">
        <input value={name} onChange={e => setName(e.target.value)} aria-label="Activity name" placeholder="Activity name, e.g. Owner kitchen equipment install" maxLength={200} className="md:col-span-4 bg-warm-50 border border-warm-300 rounded-lg px-2.5 py-1.5 text-body" />
        <div className="md:col-span-2 flex items-center gap-2">
          <input type="number" min={0} value={dur} onChange={e => setDur(e.target.value)} aria-label="Duration in work days (0 for a milestone)" className="w-20 bg-warm-50 border border-warm-300 rounded-lg px-2.5 py-1.5 text-body" />
          <span className="text-caption text-warm-500">work days (0 = milestone)</span>
        </div>
        <select value={after} onChange={e => setAfter(e.target.value)} aria-label="Starts after" className="md:col-span-3 bg-warm-50 border border-warm-300 rounded-lg px-2 py-1.5 text-body">
          <option value="">Starts after…</option>{activities.map(opt)}
        </select>
        <select value={before} onChange={e => setBefore(e.target.value)} aria-label="Must finish before" className="md:col-span-3 bg-warm-50 border border-warm-300 rounded-lg px-2 py-1.5 text-body">
          <option value="">Must finish before… (default: substantial completion)</option>{activities.map(opt)}
        </select>
        <input value={reason} onChange={e => setReason(e.target.value)} aria-label="Reason for adding this activity" placeholder="Reason (required, kept in the audit trail)" className="md:col-span-4 bg-warm-50 border border-warm-300 rounded-lg px-2.5 py-1.5 text-body" />
        <div className="md:col-span-2 flex gap-2">
          <button disabled={!!busy || !name.trim() || !after || !reason.trim()} onClick={async () => {
            if (await onEdit({ kind: 'add_activity', name, duration: Number(dur) || 0, after, before: before || undefined, reason })) { setName(''); setReason(''); onClose() }
     }} className="flex-1 bg-accent-600 hover:bg-accent-700 text-white rounded-lg text-body font-semibold py-1.5 disabled:opacity-50">Add</button>
          <button onClick={onClose} className="px-3 border border-warm-300 rounded-lg text-body text-warm-700">Cancel</button>
        </div>
      </div>
    </div>
  )
}

function ActivityRows({ a, tm, left, width, open, onToggle, links, byId, onEdit, busy, canWrite }: {
  a: PlanActivity; tm?: { earlyStart: string; earlyFinish: string; lateStart: string; lateFinish: string; totalFloat: number; freeFloat: number; critical: boolean }
  left: number; width: number; open: boolean; onToggle: () => void
  links: PlanLink[]; byId: Map<string, PlanActivity>; onEdit: (e: EditBody) => Promise<boolean>; busy: string | null; canWrite: boolean
}) {
  const preds = links.filter(l => l.to === a.id)
  const succs = links.filter(l => l.from === a.id)
  const [dur, setDur] = useState(String(a.duration))
  const [reason, setReason] = useState('')
  const [linkTarget, setLinkTarget] = useState('')
  const [linkType, setLinkType] = useState('FS')
  const [linkLag, setLinkLag] = useState('0')

  return (
    <>
      <tr onClick={onToggle} className={`border-b border-warm-200 cursor-pointer hover:bg-warm-50 ${a.placeholder ? 'bg-warm-200/40' : ''}`}>
        <td className="px-3 py-2 text-warm-400">
          {/* The keyboard and screen-reader way to open the row (a click anywhere on the row does the same) */}
          <button type="button" aria-expanded={open} aria-label={`${a.code} ${a.name}: details`} onClick={e => { e.stopPropagation(); onToggle() }} className="grid place-items-center w-6 h-6 -m-1 rounded text-warm-600 hover:text-ink">
            {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>
        </td>
        <td className="px-2 py-2 font-mono text-body text-warm-500">{a.code}</td>
        <td className="px-2 py-2 text-ink">
          <div className="flex items-center gap-1.5">
            {a.placeholder && <Lock size={11} className="text-warm-500 flex-shrink-0" />}
            <span className={tm?.critical ? 'font-semibold' : ''}>{a.name}</span>
            {a.overrides?.length ? <span className="text-caption text-warm-600">· edited</span> : null}
          </div>
        </td>
        <td className="px-2 py-2 text-right tabular-nums">{a.type === 'milestone' ? '◆' : a.duration}{a.calendarId === 'cal-7d' && a.type !== 'milestone' ? <span className="text-warm-400">cd</span> : ''}</td>
        <td className="px-2 py-2 tabular-nums text-warm-600 whitespace-nowrap">{fmtDate(tm?.earlyStart)}</td>
        <td className="px-2 py-2 tabular-nums text-warm-600 whitespace-nowrap">{fmtDate(tm?.earlyFinish)}</td>
        <td className={`px-2 py-2 text-right tabular-nums ${tm?.critical ? 'text-ink font-medium' : 'text-warm-600'}`}>{tm?.totalFloat}</td>
        <td className="px-2 py-2 whitespace-nowrap">{a.rationale.confidence === 'low'
          ? <span className="inline-flex items-center gap-1.5 text-ink"><span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-status-attention" />Low</span>
          : <span className="text-warm-600">{a.rationale.confidence === 'high' ? 'High' : 'Medium'}</span>}</td>
        <td className="px-3 py-2">
          <div className="relative h-2.5 bg-warm-200/60 rounded-sm">
            <div className={`absolute top-0 h-full rounded-sm ${tm?.critical ? 'bg-bar-critical' : 'bg-bar-todo'}`} style={{ left: `${left}%`, width: `${width}%` }} />
          </div>
        </td>
      </tr>
      {open && (
        <tr className="border-b border-warm-200 bg-warm-50">
          <td />
          <td colSpan={8} className="px-2 py-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div>
                <div className="text-body font-semibold text-warm-400 mb-1">Why this duration</div>
                <p className="text-body text-warm-700">{fmtDates(a.rationale.summary)}</p>
                <Sources sources={a.rationale.sources} />
                {a.rationale.assumptions?.map((x, i) => <p key={i} className="text-caption text-warm-500 mt-1.5">Assumes: {fmtDates(x)}</p>)}
                {tm && <p className="text-caption text-warm-500 mt-2 tabular-nums">Late start {fmtDate(tm.lateStart)} · late finish {fmtDate(tm.lateFinish)} · free float {tm.freeFloat}d</p>}

                <div className="text-body font-semibold text-warm-400 mt-4 mb-1">Why it is sequenced here</div>
                {preds.length === 0 && <p className="text-body text-warm-500">No predecessors (project start).</p>}
                {preds.map(l => <LinkRow key={l.id} l={l} other={byId.get(l.from)} dir="after" onEdit={onEdit} busy={busy} canWrite={canWrite} />)}
                {succs.map(l => <LinkRow key={l.id} l={l} other={byId.get(l.to)} dir="before" onEdit={onEdit} busy={busy} canWrite={canWrite} />)}
              </div>

              <div className="space-y-3">
                {canWrite && <>
                <div className="text-body font-semibold text-warm-400">Override (your call wins)</div>
                <input value={reason} onChange={e => setReason(e.target.value)} aria-label={`Reason for changing ${a.code}`} placeholder="Reason (required, kept in the audit trail)"
                  className="w-full bg-warm-100 border border-warm-300 rounded-md px-2.5 py-1.5 text-body text-warm-700" />
                {a.type !== 'milestone' && (
                  <div className="flex gap-2 items-center">
                    <input type="number" min={0} value={dur} onChange={e => setDur(e.target.value)} aria-label={`Duration of ${a.code} in work days`} className="w-24 bg-warm-100 border border-warm-300 rounded-lg px-2.5 py-1.5 text-body" />
                    <span className="text-caption text-warm-500">work days</span>
                    <button disabled={!!busy || !reason.trim() || Number(dur) === a.duration} onClick={async () => { if (await onEdit({ kind: 'duration', activityId: a.id, value: Number(dur), reason })) setReason('') }}
           className="bg-accent-600 hover:bg-accent-700 text-white px-3.5 py-1.5 rounded-lg text-body font-semibold">Set duration</button>
                  </div>
                )}
                <div className="flex flex-wrap gap-2 items-center">
                  <Link2 size={13} className="text-warm-400" />
                  <select value={linkTarget} onChange={e => setLinkTarget(e.target.value)} aria-label={`Successor to add after ${a.code}`} className="flex-1 min-w-[160px] bg-warm-100 border border-warm-300 rounded-lg px-2 py-1.5 text-body">
                    <option value="">Add successor…</option>
                    {[...byId.values()].filter(x => x.id !== a.id).map(x => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}
                  </select>
                  <select value={linkType} onChange={e => setLinkType(e.target.value)} aria-label="Link type" className="bg-warm-100 border border-warm-300 rounded-lg px-2 py-1.5 text-body">
                    {['FS', 'SS', 'FF', 'SF'].map(x => <option key={x}>{x}</option>)}
                  </select>
                  <input type="number" value={linkLag} onChange={e => setLinkLag(e.target.value)} title="Lag (work days)" aria-label="Lag in work days" className="w-16 bg-warm-100 border border-warm-300 rounded-lg px-2 py-1.5 text-body" />
                  <button disabled={!!busy || !reason.trim() || !linkTarget} onClick={async () => { if (await onEdit({ kind: 'add_link', from: a.id, to: linkTarget, type: linkType, lag: Number(linkLag) || 0, reason })) { setReason(''); setLinkTarget('') } }}
          className="bg-accent-600 hover:bg-accent-700 text-white px-3.5 py-1.5 rounded-lg text-body font-semibold">Link</button>
                </div>
                {!['ntp', 'substantial_completion', 'final_completion'].includes(a.category) && (
                  <button disabled={!!busy || !reason.trim()} onClick={async () => { if (confirm(`Remove ${a.code}? Its predecessors will be linked to its successors.`)) await onEdit({ kind: 'remove_activity', activityId: a.id, reason }) }}
                    className="flex items-center gap-1 text-body text-status-at-risk disabled:opacity-40"><Trash2 size={12} /> Remove activity</button>
                )}
                </>}
                {a.overrides?.map((o, i) => (
                  <p key={i} className="text-caption text-warm-500">{fmtDateTime(o.at)} — {o.by}: {o.field} {o.from !== undefined ? `${String(o.from)} → ` : ''}{String(o.to ?? '')} · “{o.reason}”</p>
                ))}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function LinkRow({ l, other, dir, onEdit, busy, canWrite }: { l: PlanLink; other?: PlanActivity; dir: 'after' | 'before'; onEdit: (e: EditBody) => Promise<boolean>; busy: string | null; canWrite: boolean }) {
  const remove = async () => {
    const reason = await askText({ title: 'Remove this relationship', label: 'Reason (kept in the audit trail)', required: true, confirmLabel: 'Remove' })
    if (reason && reason.trim()) await onEdit({ kind: 'remove_link', linkId: l.id, reason })
  }
  return (
    <div className="text-body text-warm-600 py-1 flex gap-2 items-start">
      <span className="font-mono text-body text-warm-500 flex-shrink-0 mt-0.5">{dir === 'after' ? '←' : '→'} {l.type}{l.lag ? `${l.lag > 0 ? '+' : ''}${l.lag}` : ''}</span>
      <span className="flex-1"><span className="font-medium text-ink">{other?.code} {other?.name}</span> — {fmtDates(l.rationale.summary)}</span>
      {canWrite && <button disabled={!!busy} onClick={remove} title="Remove relationship" aria-label={`Remove the relationship with ${other?.code ?? 'this activity'}`} className="text-warm-600 hover:text-status-at-risk flex-shrink-0"><X size={12} aria-hidden="true" /></button>}
    </div>
  )
}

/* ─── Evaluation & expert review ─────────────────────── */

type Guide = View['guidance'][number]

function EvaluationTab({ ev, plan, sra, sraState, onRunSra, busy, onReview, guidance, onRecovery, onDecide, onShowCodes, onInterview }: {
  ev: Evaluation; plan: Plan; sra: Sra | null; sraState: SraState; onRunSra: () => void; busy: string | null; onReview: (b: Record<string, string>) => Promise<boolean>
  guidance: Guide[]; onRecovery: () => void
  onDecide: (key: string, decision: 'accept' | 'fix' | null, note: string) => Promise<boolean>
  onShowCodes: (codes: string[]) => void; onInterview: () => void
}) {
  const { can } = useApp()
  const canReview = can('plan.review')
  const [verdict, setVerdict] = useState('approve')
  const [comment, setComment] = useState('')
  const [reviewer, setReviewer] = useState('')
  const fc = headline(ev, sra)!
  const resultStyle = (r: string) => r === 'pass' ? 'text-status-on-track' : r === 'fail' ? 'text-status-at-risk' : r === 'warn' ? 'text-status-attention' : 'text-warm-400'

  return (
    <div className="space-y-6">
      <div>
        <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-4 rounded-2xl bg-white/70 border border-warm-200 px-5 py-4">
          <Stat label="Overall quality" value={`${ev.grade} · ${ev.score}`} sub="out of 100" />
          <Stat label="DCMA 14-point" value={`${ev.dcma.passed}/${ev.dcma.applicable}`} sub="applicable checks passing" />
          <Stat label={`P50 · ${fc.label}`} value={fmtDate(fc.p50)} sub={`deterministic ${fmtDate(ev.forecast.deterministic)}`} />
          <Stat label={`P80 · ${fc.label}`} value={fmtDate(fc.p80)} sub={fc.required ? `required ${fmtDate(fc.required)}${fc.meets ? ' ✓ meets it' : ' ✗ misses it'}` : 'risk-adjusted'} />
        </dl>
      </div>

      {guidance.length > 0 && (
        <section aria-labelledby="decisions-title">
          <h3 id="decisions-title" className="text-heading font-semibold text-ink mb-3">What needs your decision <span className="ml-1 text-body font-normal text-warm-600">{guidance.filter(g => !g.decision).length} of {guidance.length} open</span></h3>
          <div className="space-y-2.5">
            {guidance.map((g, i) => <GuideCard key={g.id} g={g} startOpen={!g.decision && guidance.findIndex(x => !x.decision) === i} check={ev.dcma.checks.find(c => c.id === g.id)!} busy={busy} onDecide={onDecide} onShowCodes={onShowCodes} onInterview={onInterview} onRecovery={onRecovery} />)}
          </div>
        </section>
      )}

      <div>
        <h3 className="text-heading font-semibold text-ink mb-2">Details</h3>
        <RiskPanel r={sra} state={sraState} onRun={onRunSra} />
        {ev.dateChecks.length > 0 && (
          <Disclosure title="Your dates vs. what the logic can achieve" meta={ev.dateChecks.filter(c => c.severity !== 'info').length ? `${ev.dateChecks.filter(c => c.severity !== 'info').length} to check` : 'all fit'}>
          <ul className="space-y-1.5">
            {ev.dateChecks.map((c, i) => (
              <li key={i} className="text-body text-warm-700 flex gap-2">
                {c.severity === 'info' ? <CheckCircle2 size={13} className="text-status-on-track flex-shrink-0 mt-0.5" /> : <AlertTriangle size={13} className={`${c.severity === 'error' ? 'text-status-at-risk' : 'text-status-attention'} flex-shrink-0 mt-0.5`} />}
                <span>{fmtDates(c.text)}</span>
              </li>
            ))}
          </ul>
          </Disclosure>
        )}
        {ev.findings.length > 0 && (
          <Disclosure title="Findings" meta={ev.findings.length}>
            <ul className="space-y-1.5">{ev.findings.map((f, i) => <li key={i} className="text-body text-warm-700 flex gap-2"><AlertTriangle size={13} aria-hidden className="text-status-attention flex-shrink-0 mt-0.5" />{fmtDates(f)}</li>)}</ul>
          </Disclosure>
        )}
        <Disclosure title="DCMA 14-point assessment" meta={`${ev.dcma.passed}/${ev.dcma.applicable} passing`}>
          <table className="w-full text-body">
            <caption className="sr-only">DCMA 14-point checks with metric, threshold and result</caption>
            <tbody>
              {ev.dcma.checks.map(c => (
                <tr key={c.id} className="border-b border-warm-200 last:border-0" title={c.explanation}>
                  <td className="py-1.5 pr-2 text-warm-500 tabular-nums">{c.id}</td>
                  <td className="py-1.5 pr-2 text-ink">{c.name}</td>
                  <td className="py-1.5 pr-2 text-warm-600 tabular-nums">{c.metric}</td>
                  <td className="py-1.5 pr-2 text-warm-500">{c.threshold}</td>
                  <td className={`py-1.5 text-body ${c.result === 'fail' ? 'font-semibold text-status-at-risk' : c.result === 'warn' ? 'font-semibold text-status-attention' : 'text-warm-600'}`}>{c.result === 'pass' ? 'Pass' : c.result === 'fail' ? 'Fail' : c.result === 'warn' ? 'Warning' : 'Not applicable'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Disclosure>
        <Disclosure title="Against how your projects actually went" meta={ev.benchmark.rows.length ? `${ev.benchmark.rows.length} activities${ev.benchmark.rows.some(r => r.verdict === 'optimistic') ? ` · ${ev.benchmark.rows.filter(r => r.verdict === 'optimistic').length} optimistic` : ''}` : 'no comparables yet'}>
          <p className="text-caption text-warm-500 mb-2">{ev.benchmark.basis}</p>
          {ev.benchmark.rows.length === 0 ? <p className="text-body text-warm-500">No comparable activities yet.</p> : (
            <table className="w-full text-body">
              <thead><tr className="text-left text-caption text-warm-500"><th className="py-1 font-medium">Activity</th><th className="py-1 font-medium text-right">Plan</th><th className="py-1 font-medium text-right">Firm P20–P80</th><th className="py-1 pl-2 font-medium">Verdict</th></tr></thead>
              <tbody>
                {ev.benchmark.rows.map(r => (
                  <tr key={r.activityId} className="border-t border-warm-200">
                    <td className="py-1.5 text-ink">{r.code} {r.name}</td>
                    <td className="py-1.5 text-right tabular-nums">{r.planned}</td>
                    <td className="py-1.5 text-right tabular-nums text-warm-600">{r.firmP20}–{r.firmP80}</td>
                    <td className={`py-1.5 pl-2 text-body ${r.verdict === 'optimistic' ? 'font-semibold text-status-at-risk' : 'text-warm-600'}`}>{cap(r.verdict.replace('_', ' '))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Disclosure>
        <Disclosure title="Coverage of grounded requirements" meta={ev.coverage.length ? `${ev.coverage.length} items${ev.coverage.some(c => c.status === 'missing') ? ` · ${ev.coverage.filter(c => c.status === 'missing').length} missing` : ''}` : 'none yet'}>
          {ev.coverage.length === 0 && <p className="text-body text-warm-500">No permits or long-lead items apply yet — answer facility type and state.</p>}
          <ul className="space-y-1">
            {ev.coverage.map((c, i) => (
              <li key={i} className="text-body flex gap-2">
                <span className={`text-body w-20 flex-shrink-0 ${c.status === 'missing' ? 'font-semibold text-status-at-risk' : 'text-warm-600'}`}>{cap(c.status)}</span>
                <span><span className="text-ink">{c.item}</span><span className="text-warm-500"> — {c.detail}</span></span>
              </li>
            ))}
          </ul>
        </Disclosure>
        <Disclosure id="resources" title="Resources: loading, over-allocation and leveling" meta={plan.generated?.resources?.assignments.length ? `${plan.generated.resources.assignments.length} assignments` : 'no resource data'}>
          <ResourcesPanel kind="plan" id={plan.id} canEdit={false} />
        </Disclosure>
        <Disclosure title="Expert review" meta={ev.review.status !== 'none' ? ev.review.status.replace('_', ' ') : 'none recorded'}>
          <p className="text-caption text-warm-600 mb-3">A second pair of eyes on logic, durations and scope. Reviews go into the Basis of Schedule.</p>
        {plan.reviews.map(r => (
          <div key={r.id} className="text-body text-warm-700 border-l-2 border-warm-300 pl-3 mb-2">
            <span className="font-semibold text-ink">{r.reviewer}</span> · {fmtDateTime(r.at)} · <span className="text-caption font-semibold">{cap(r.verdict.replace(/_/g, ' '))}</span>
            {r.comment && <div className="text-warm-600 mt-0.5">{r.comment}</div>}
          </div>
        ))}
        {!canReview ? <p className="text-caption text-warm-600 mt-3">Reviews are recorded by a reviewer, an admin or the owner of your organization.</p> : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2 mt-3">
          <select value={verdict} onChange={e => setVerdict(e.target.value)} aria-label="Review verdict" className="bg-warm-50 border border-warm-300 rounded-lg px-2.5 py-2 text-body">
            <option value="approve">Approve</option><option value="approve_with_comments">Approve with comments</option><option value="reject">Changes required</option>
          </select>
          <input value={reviewer} onChange={e => setReviewer(e.target.value)} aria-label="Reviewer name (if not you)" placeholder="Reviewer name (if not you)" className="bg-warm-50 border border-warm-300 rounded-lg px-2.5 py-2 text-body" />
          <button disabled={!!busy} onClick={async () => { if (await onReview({ verdict, comment, reviewer })) setComment('') }} className="pressable border border-warm-300 bg-white hover:bg-warm-100 text-ink rounded-lg text-body font-semibold py-2">Record review</button>
          <textarea value={comment} onChange={e => setComment(e.target.value)} aria-label="Review comments" placeholder="Comments — logic, durations, missing scope…" rows={3} className="md:col-span-3 bg-warm-50 border border-warm-300 rounded-lg px-2.5 py-2 text-body" />
        </div>
        )}
        </Disclosure>
        <Disclosure title="What these numbers mean">
            <ul className="text-body text-warm-600 space-y-1.5">
              <li><span className="font-medium text-ink">Overall quality</span> blends DCMA 35% · readiness 20% · realism 20% · coverage 15% · review 10%.</li>
              <li><span className="font-medium text-ink">DCMA 14-point</span> is a standard schedule health check (logic, leads and lags, float, constraints…) from the U.S. Defense Contract Management Agency.</li>
              <li><span className="font-medium text-ink">P50</span> is a coin-flip date: half the likely outcomes finish by then. <span className="font-medium text-ink">P80</span> is the date you can commit to with 80% confidence. <span className="font-medium text-ink">Deterministic</span> is the finish if every activity takes exactly its planned duration.</li>
              <li>{fc.method === 'monte_carlo'
                ? 'P50 and P80 come from the Monte Carlo simulation (Schedule risk analysis, above).'
                : <>P50 and P80 are a quick rule-based estimate, not a simulation, until the Monte Carlo analysis has run. Basis: {ev.forecast.basis}</>}</li>
            </ul>
        </Disclosure>
      </div>
    </div>
  )
}

function GuideCard({ g, check, busy, onDecide, onShowCodes, onInterview, onRecovery, startOpen }: {
  g: Guide; check: Evaluation['dcma']['checks'][number]; busy: string | null
  onDecide: (key: string, decision: 'accept' | 'fix' | null, note: string) => Promise<boolean>
  onShowCodes: (codes: string[]) => void; onInterview: () => void; onRecovery: () => void
  /** Only the first open decision starts expanded, so the list reads as a short to-do list */
  startOpen: boolean
}) {
  const canWrite = useApp().can('plan.write')
  const [open, setOpen] = useState(startOpen)
  const accept = g.actions.find(a => a.kind === 'accept') as Extract<Guide['actions'][number], { kind: 'accept' }> | undefined
  const [note, setNote] = useState(accept?.suggestedNote || '')
  const [accepting, setAccepting] = useState(false)
  const key = `dcma:${g.id}`
  return (
    <div className={`border border-warm-200 rounded-[14px] ${g.decision ? 'bg-warm-50' : 'bg-white'}`}>
      <button onClick={() => setOpen(o => !o)} aria-expanded={open} className="w-full flex items-center gap-3 px-4 md:px-5 py-3 text-left">
        <span className={`rounded-full px-2 py-0.5 text-caption font-semibold whitespace-nowrap ${check.result === 'fail' ? 'bg-status-at-risk-bg text-status-at-risk' : 'bg-status-attention-bg text-status-attention'}`}>#{g.id} {check.result}</span>
        <span className="text-subhead font-semibold text-ink flex-1">{check.name} <span className="text-body font-normal text-warm-500">— {check.metric} (target {check.threshold})</span></span>
        {g.decision && <span className="text-caption text-warm-600">{g.decision.decision === 'accept' ? 'Accepted' : 'To fix'}</span>}
        {open ? <ChevronDown size={14} className="text-warm-400" /> : <ChevronRight size={14} className="text-warm-400" />}
      </button>
      {open && (
        <div className="px-4 md:px-5 pb-4 space-y-2.5">
          <p className="text-body text-warm-700"><span className="font-semibold text-ink">What it means: </span>{g.meaning}</p>
          {g.whyItMatters && <p className="text-body text-warm-700"><span className="font-semibold text-ink">Why it matters: </span>{g.whyItMatters}</p>}
          {g.steps.length > 0 && (
            <div>
              <div className="text-body font-semibold text-ink">How to fix it</div>
              <ol className="list-decimal ml-5 text-body text-warm-700 space-y-0.5 mt-0.5">{g.steps.map((st, i) => <li key={i}>{st}</li>)}</ol>
            </div>
          )}
          {check.offenders.length > 0 && <p className="text-caption text-warm-500">Flagged: {check.offenders.slice(0, 12).join(', ')}{check.offenders.length > 12 ? ` and ${check.offenders.length - 12} more` : ''}</p>}
          {g.decision && (
            <p className="text-caption text-warm-600 border-l-2 border-status-on-track pl-2">
              {g.decision.decision === 'accept' ? 'Accepted' : 'Marked to fix'} by {g.decision.by} on {fmtDateTime(g.decision.at)}{g.decision.note ? ` — “${g.decision.note}”` : ''}
              {canWrite && <button onClick={() => onDecide(key, null, '')} className="ml-2 underline text-warm-600">Undo</button>}
            </p>
          )}
          <div className="flex flex-wrap gap-2 pt-1">
            {g.actions.map((a, i) => a.kind === 'filter'
              ? <button key={i} onClick={() => onShowCodes(a.codes)} className="pressable px-3.5 py-1.5 rounded-lg border border-warm-300 bg-white text-body text-ink hover:bg-warm-100">{a.label}</button>
              : a.kind === 'recovery'
        ? <button key={i} onClick={onRecovery} className="pressable px-3.5 py-1.5 rounded-lg bg-accent-600 hover:bg-accent-700 text-white text-body font-semibold">{a.label}</button>
                : a.kind === 'interview'
                  ? <button key={i} onClick={onInterview} className="pressable px-3.5 py-1.5 rounded-lg border border-warm-300 bg-white text-body text-ink hover:bg-warm-100">{a.label}</button>
                  : !g.decision && canWrite && <button key={i} onClick={() => setAccepting(x => !x)} className="pressable px-3.5 py-1.5 rounded-lg border border-warm-300 bg-white text-body text-ink hover:bg-warm-100">{a.label}…</button>)}
            {!g.decision && !accept && canWrite && (
              <button onClick={() => setAccepting(x => !x)} className="pressable px-3 py-1.5 rounded-lg border border-dashed border-warm-400 text-body text-warm-600 hover:border-navy-900">Accept with justification…</button>
            )}
            {!g.decision && canWrite && <button disabled={!!busy} onClick={() => onDecide(key, 'fix', '')} className="pressable px-3.5 py-1.5 rounded-lg border border-warm-300 bg-white text-body text-ink hover:bg-warm-100">I&apos;ll fix it</button>}
          </div>
          {accepting && !g.decision && canWrite && (
            <div className="flex flex-col gap-2">
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} aria-label={`Why check ${g.id} is acceptable for this project`} placeholder="Why this is acceptable for this project (goes into the Basis of Schedule)" className="bg-warm-50 border border-warm-300 rounded-lg px-2.5 py-2 text-body" />
              <button disabled={!!busy || note.trim().length < 10} onClick={async () => { if (await onDecide(key, 'accept', note)) setAccepting(false) }} className="self-start bg-accent-600 hover:bg-accent-700 text-white px-3.5 py-1.5 rounded-lg text-body font-semibold">Record decision</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="flex flex-col">
      <dt className="text-caption text-warm-500">{label}</dt>
      <dd className="order-first text-heading font-semibold text-ink tabular-nums">{value}</dd>
      {sub && <dd className="text-caption text-warm-500">{sub}</dd>}
    </div>
  )
}

/* ─── Monte Carlo schedule risk analysis ─────────────── */

interface Sra {
  method: string; iterations: number; deterministic: string
  percentiles: { p10: string; p50: string; p80: string; p90: string; mean: string }
  required?: { date: string; probability: number }
  histogram: { from: string; to: string; count: number }[]
  curve?: RiskCurve
  criticality: { id: string; code: string; name: string; index: number }[]
  sensitivity: { id: string; code: string; name: string; correlation: number; criticality: number; basis: string }[]
  assumptions: string[]
  warnings?: string[]
}
type SraState = 'idle' | 'running' | 'error' | 'locked'

/** The simulation is run by the page for each plan version (see PlanPage); this panel shows it. */
function RiskPanel({ r, state, onRun: run }: { r: Sra | null; state: SraState; onRun: () => void }) {
  const pct = (x: number) => `${Math.round(x * 100)}%`
  return (
    <Disclosure title="Schedule risk analysis (Monte Carlo)" meta={r?.required ? `${pct(r.required.probability)} chance of ${fmtDate(r.required.date)}` : r ? `P80 ${fmtDate(r.percentiles.p80)}` : state === 'running' ? 'running…' : state === 'locked' ? 'not in your license' : 'not run yet'}>
      {state !== 'locked' && <button onClick={run} disabled={state === 'running'} className="pressable mb-3 flex items-center gap-1.5 rounded-lg border border-warm-300 bg-white hover:bg-warm-100 text-ink px-3.5 py-1.5 text-body font-medium">
        {state === 'running' && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}{r ? 'Run again' : 'Run simulation'}
      </button>}
      {!r && state !== 'running' && <p className="text-caption text-warm-600">Simulates the whole network hundreds of times with realistic ranges for every activity, to show how likely each finish date is and which activities drive the risk.</p>}
      {state === 'locked' && <p role="status" className="text-body text-warm-700">Monte Carlo risk analysis is not included in your organization's license. To add it, contact support@hoshmand.ai.</p>}
      {state === 'error' && <p role="alert" className="text-body text-status-at-risk">The simulation could not run. Try again.</p>}
      {r && (
        <div className="space-y-4">
          {r.required && (
            <p className="text-body text-warm-700">
              Chance of finishing by the required {fmtDate(r.required.date)}: <span className="font-semibold text-ink">{pct(r.required.probability)}</span>
              {r.required.probability < 0.8 && ' (the usual target is 80%).'}
            </p>
          )}
          <dl className="grid grid-cols-3 md:grid-cols-5 gap-x-4 gap-y-3">
            {([['P10', r.percentiles.p10], ['P50', r.percentiles.p50], ['P80', r.percentiles.p80], ['P90', r.percentiles.p90], ['Deterministic', r.deterministic]] as const).map(([l, d]) => (
              <div key={l} className="flex flex-col">
                <dt className="text-caption text-warm-500">{l}</dt>
                <dd className="order-first text-subhead font-semibold text-ink tabular-nums">{fmtDate(d)}</dd>
              </div>
            ))}
          </dl>
          {r.warnings?.map((w, i) => <p key={i} role="note" className="text-caption text-status-attention border-l-2 border-status-attention pl-2">{w}</p>)}
          <FinishDistribution histogram={r.histogram} iterations={r.iterations} required={r.required?.date} median={r.percentiles.p50} curve={r.curve} />
          <div>
          {r.sensitivity.length > 0 && (
            <Disclosure title="What drives the risk" meta={`${r.sensitivity.length} activities`}>
              <table className="w-full text-body">
                <caption className="sr-only">Activities whose uncertainty moves the finish date most</caption>
                <thead><tr className="text-left text-caption text-warm-500"><th scope="col" className="py-1 font-medium">Activity</th><th scope="col" className="py-1 font-medium text-right">Sensitivity</th><th scope="col" className="py-1 font-medium text-right">Critical in</th><th scope="col" className="py-1 pl-3 font-medium hidden md:table-cell">Range used</th></tr></thead>
                <tbody>
                  {r.sensitivity.map(s => (
                    <tr key={s.id} className="border-t border-warm-200">
                      <td className="py-1.5"><span className="font-mono text-warm-500 mr-1.5">{s.code}</span>{s.name}</td>
                      <td className="py-1.5 text-right tabular-nums">{s.correlation.toFixed(2)}</td>
                      <td className="py-1.5 text-right tabular-nums">{pct(s.criticality)}</td>
                      <td className="py-1.5 pl-3 text-warm-500 hidden md:table-cell">{s.basis}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-caption text-warm-500 mt-1">Sensitivity is the rank correlation between the activity&apos;s duration and the finish date across runs (1.00 = moves the finish one-for-one). &quot;Critical in&quot; is the share of runs in which the activity was on the critical path.</p>
            </Disclosure>
          )}
          <Disclosure title="Method and assumptions">
            <div className="text-body text-warm-600">
              <p>{r.method}</p>
              <ul className="list-disc ml-5 mt-1 space-y-0.5">{r.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul>
            </div>
          </Disclosure>
          </div>
        </div>
      )}
    </Disclosure>
  )
}

/* ─── Audit ──────────────────────────────────────────── */

interface AuditRecord { seq: number; at: string; actorEmail: string | null; action: string; detail: Record<string, unknown>; ip: string | null; hash: string }

function AuditTab({ plan, onDelete, fullLog }: { plan: Plan; onDelete?: () => void; fullLog: boolean }) {
  // Reviewers/admins see the complete, tamper-evident record (who, when, from where, hash);
  // others see the plan's own change history.
  const [records, setRecords] = useState<AuditRecord[] | null>(null)
  useEffect(() => {
    if (!fullLog) return
    fetch(`/api/audit?targetType=plan&targetId=${plan.id}&limit=1000`).then(r => r.ok ? r.json() : null).then(d => d && setRecords(d.events)).catch(() => {})
  }, [fullLog, plan.id, plan.version])
  return (
    <div>
      {records ? (
        <>
          <p className="text-caption text-warm-500 mb-2">Complete record from the organization audit log ({records.length} entries). Each entry is hash-chained; verify integrity or download the full log under Organization.</p>
          <div className="bg-warm-100 border border-warm-200 rounded-lg divide-y divide-warm-200">
            {records.length === 0 && <p className="p-5 text-body text-warm-500">Nothing recorded yet.</p>}
            {records.map(e => (
              <div key={e.seq} className="px-4 py-2.5 text-body flex flex-col sm:flex-row gap-1 sm:gap-3">
                <span className="text-warm-500 tabular-nums sm:w-36 flex-shrink-0">{fmtDateTime(e.at)}</span>
                <span className="text-ink sm:w-44 flex-shrink-0 truncate" title={e.ip ? `from ${e.ip}` : undefined}>{e.actorEmail || 'system'}</span>
                <span className="text-warm-600 min-w-0"><span className="font-medium">{e.action.replace(/^plan\./, '')}</span>{e.detail?.detail ? ` — ${fmtDates(String(e.detail.detail))}` : e.detail?.format ? ` — ${String(e.detail.format)}` : ''}</span>
                <span className="sm:ml-auto font-mono text-caption text-warm-400 flex-shrink-0" title={`hash ${e.hash}`}>#{e.seq} · {e.hash.slice(0, 8)}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="bg-warm-100 border border-warm-200 rounded-lg divide-y divide-warm-200">
          {plan.audit.length === 0 && <p className="p-5 text-body text-warm-500">Nothing recorded yet.</p>}
          {[...plan.audit].reverse().map((e, i) => (
            <div key={i} className="px-4 py-2.5 text-body flex flex-wrap gap-x-3 gap-y-0.5">
              <span className="text-warm-500 tabular-nums w-36 flex-shrink-0">{fmtDateTime(e.at)}</span>
              <span className="text-ink w-28 flex-shrink-0 truncate">{e.by}</span>
              <span className="text-warm-600 min-w-[200px] flex-1"><span className="font-medium">{e.action}</span>{e.detail ? ` — ${fmtDates(e.detail)}` : ''}</span>
            </div>
          ))}
        </div>
      )}
      {onDelete && <button onClick={onDelete} className="mt-4 flex items-center gap-1 text-body text-status-at-risk"><Trash2 size={12} aria-hidden="true" /> Delete plan</button>}
    </div>
  )
}
