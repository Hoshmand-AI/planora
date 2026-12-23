'use client'

// "Help and feedback": what is behind the entry in the sidebar, the account menu and the phone settings. A short
// form to tell the RunF9 team something, then the guide, what's new and the sample project. The dialog around it
// is the app's own (src/app/dashboard/layout.tsx); any page can open it with openHelp().

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { fmtDate } from '@/lib/format'
import { isProjectPath, whereItGoes, type FeedbackRoute, type MarkingCheck } from '@/lib/help-state'
import { lastPlace, rememberPlace } from '@/lib/last-place'
import { isSampleKey } from '@/lib/planning/sample-key'
import { Alert, Button, Field, Hint, inputClass, postJson } from '@/components/ui'
import { useDataCenterSample } from '@/components/DataCenterSample'
import { useApp } from '@/app/dashboard/layout'

export interface HelpData {
  updates: { date: string; title: string }[]
  unread: boolean
  checksSeen: boolean
  stepsDismissed: boolean
  feedback: FeedbackRoute
}

const OPEN = 'runf9:help'
export const openHelp = () => window.dispatchEvent(new Event(OPEN))

/** The help state of the signed-in person, loaded once, and the event that opens the dialog from any page. */
export function useHelp(ready: boolean, pathname: string, project: { id: string; projectKey?: string | null } | null, onOpen: () => void) {
  const [data, setData] = useState<HelpData | null>(null)
  useEffect(() => {
    if (!ready) return
    fetch('/api/help').then(r => (r.ok ? r.json() : null)).then(d => { if (d) setData(d) }).catch(() => {})
  }, [ready])
  useEffect(() => { window.addEventListener(OPEN, onOpen); return () => window.removeEventListener(OPEN, onOpen) }, [onOpen])
  const scheduleId = project?.id, projectKey = project?.projectKey
  useEffect(() => {
    if (/^\/dashboard\/plan\/./.test(pathname)) rememberPlace({ from: pathname })
    else if (scheduleId) rememberPlace({ scheduleId })
  }, [pathname, scheduleId])
  // Opening Health on a real project ticks "look at the failed checks" on the first-steps card.
  const seesChecks = pathname.startsWith('/dashboard/quality') && !!projectKey && !isSampleKey(projectKey) && !!data && !data.checksSeen && !data.stepsDismissed
  useEffect(() => {
    if (!seesChecks) return
    setData(d => (d ? { ...d, checksSeen: true } : d))
    void postJson('/api/help', { action: 'checks_seen' })
  }, [seesChecks])
  const readUpdates = useCallback(() => {
    setData(d => (d ? { ...d, unread: false } : d))
    void postJson('/api/help', { action: 'updates_read' })
  }, [])
  return { data, readUpdates }
}

/** The quiet dot: there is an update this person has not read. */
export const NewDot = () => <><span aria-hidden="true" className="inline-block h-2 w-2 flex-shrink-0 rounded-full bg-accent-600" /><span className="sr-only">, something new</span></>

const KINDS = [['problem', 'Problem'], ['idea', 'Idea'], ['question', 'Question']] as const
const PROMPT = { problem: 'What did you do, what did you expect, and what happened?', idea: 'What would help, and when would you use it?', question: 'What do you want to know?' }

export function HelpPanel({ data, page, pageName, onReadUpdates, onClose }: { data: HelpData | null; page: string; pageName: string; onReadUpdates: () => void; onClose: () => void }) {
  const { selectedSchedule, can, user } = useApp()
  const { sample, open, remove, busy, err } = useDataCenterSample()
  const [kind, setKind] = useState<'problem' | 'idea' | 'question'>('problem')
  const [message, setMessage] = useState('')
  const [include, setInclude] = useState(true)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState<{ emailed: boolean; restricted: boolean } | null>(null)
  const [news, setNews] = useState(false)

  // The server says whether this place is controlled. On a page about no project (the guide, Account), it is asked
  // about what was open before, because that is what people write about.
  const onProject = isProjectPath(page)
  const [place] = useState(() => {
    const last = lastPlace()
    return {
      page: page.startsWith('/dashboard/programs') ? page + window.location.search : page,
      from: last.from ?? null, scheduleId: (onProject ? selectedSchedule?.id : last.scheduleId ?? selectedSchedule?.id) ?? null,
    }
  })
  const [check, setCheck] = useState<MarkingCheck>(null)
  useEffect(() => {
    let live = true
    const q = new URLSearchParams(Object.entries(place).filter((e): e is [string, string] => !!e[1]))
    fetch(`/api/help/marking?${q}`).then(r => (r.ok ? r.json() : 'failed')).catch(() => 'failed').then(c => { if (live) setCheck(c) })
    return () => { live = false }
  }, [place])
  const restricted = check === 'failed' || !!check?.restricted
  const schedule = onProject && check && !restricted ? selectedSchedule : null
  const where = data ? whereItGoes(data.feedback, check, user?.email) : ''

  const send = async (e: React.FormEvent) => {
    e.preventDefault()
    setSending(true); setError('')
    // The place is always sent so its security marking can be checked; it is kept only when the box is ticked.
    const r = await postJson('/api/feedback', { kind, message, include, ...place })
    setSending(false)
    if (!r.ok) { setError(r.data.error || 'Your message was not sent. Try again.'); return }
    setSent({ emailed: !!r.data.emailed, restricted: !!r.data.restricted }); setMessage('')
    window.dispatchEvent(new Event('runf9:feedback-sent'))
  }

  const row = 'group flex w-full items-center gap-3 py-3 text-left text-subhead font-medium text-ink'
  return (
    <div className="space-y-5">
      {sent ? (
        <div className="space-y-3">
          <Alert tone="success">{sent.emailed ? 'Sent. Thank you.' : sent.restricted ? 'Saved in RunF9, thank you. The text was not emailed because it is controlled or was left on a page that counts as controlled.' : 'Saved, thank you.'}</Alert>
          <Button variant="secondary" onClick={() => setSent(null)}>Write another</Button>
        </div>
      ) : (
        <form onSubmit={send} className="space-y-3">
          <fieldset>
            <legend className="mb-1.5 text-body font-medium text-warm-700">What is it?</legend>
            <div className="grid grid-cols-3 gap-2">
              {KINDS.map(([k, label]) => (
                <label key={k} className={`flex min-h-[40px] cursor-pointer items-center justify-center rounded-lg border text-body font-medium has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-600 ${kind === k ? 'border-accent-600 bg-accent-100 text-ink' : 'border-warm-300 bg-white text-warm-700 hover:bg-warm-100'}`}>
                  <input type="radio" name="feedback-kind" value={k} checked={kind === k} onChange={() => setKind(k)} className="sr-only" />{label}
                </label>
              ))}
            </div>
          </fieldset>
          <Field label="Your message">{p => <textarea {...p} required rows={4} maxLength={4000} value={message} onChange={e => setMessage(e.target.value)} placeholder={PROMPT[kind]} className={`${inputClass} placeholder:text-warm-500`} />}</Field>
          <label className="flex items-start gap-2 text-body text-warm-700">
            <input type="checkbox" checked={include} onChange={e => setInclude(e.target.checked)} className="mt-1 h-4 w-4 flex-shrink-0 accent-accent-600" />
            <span className="min-w-0 break-words">Include {schedule ? `this page and schedule: ${pageName}, ${schedule.name} (${schedule.version})` : `this page: ${pageName}`}</span>
          </label>
          {where && <p className={`break-words text-caption ${restricted ? 'text-warm-700' : 'text-warm-600'}`}>{where}</p>}
          {error && <Alert tone="error">{error}</Alert>}
          <Button type="submit" disabled={sending || !message.trim()} className="w-full">{sending ? 'Sending…' : 'Send'}</Button>
        </form>
      )}

      <ul className="divide-y divide-warm-200 border-y border-warm-200">
        <li>
          <Link href="/dashboard/help" onClick={onClose} className={row}><span className="flex-1 group-hover:underline">How RunF9 calculates</span><ChevronRight size={16} aria-hidden="true" className="text-warm-600" /></Link>
        </li>
        {data && data.updates.length > 0 && (
          <li>
            <button type="button" aria-expanded={news} aria-controls="whats-new" onClick={() => { setNews(v => !v); if (data.unread) onReadUpdates() }} className={row}>
              <span className="flex flex-1 items-center gap-2"><span className="group-hover:underline">What&apos;s new</span>{data.unread && <NewDot />}</span>
              <ChevronRight size={16} aria-hidden="true" className={`text-warm-600 transition-transform ${news ? 'rotate-90' : ''}`} />
            </button>
            <ul id="whats-new" hidden={!news} className="space-y-2.5 pb-4">
              {data.updates.slice(0, 6).map(u => (
                <li key={`${u.date}${u.title}`} className="text-body text-warm-700"><span className="block text-caption tabular-nums text-warm-600">{fmtDate(u.date)}</span>{u.title}</li>
              ))}
            </ul>
          </li>
        )}
        {(sample || can('schedule.write')) && (
          <li className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-subhead font-medium text-ink">Sample project</span>
              <span className="block text-caption text-warm-600">A data center: its baseline and three monthly updates.</span>
            </span>
            <span className="flex items-center gap-4 text-body font-medium" aria-live="polite">
              {busy ? <span className="text-warm-600">{busy}</span> : <>
                <button type="button" onClick={async () => { if (await open()) onClose() }} className="text-accent-600 hover:underline">Open<span className="sr-only"> the sample project</span></button>
                {sample && can('schedule.write') && <button type="button" onClick={() => { void remove() }} className="text-accent-600 hover:underline">Remove<span className="sr-only"> the sample project</span></button>}
              </>}
            </span>
            {err && <p role="alert" className="basis-full text-body text-status-at-risk">{err}</p>}
          </li>
        )}
      </ul>
      {data?.feedback.address && <Hint label="Other ways to reach us"><>Email <a href={`mailto:${data.feedback.address}`} className="text-accent-700 underline underline-offset-2">{data.feedback.address}</a>. Do not send controlled information by email.</></Hint>}
    </div>
  )
}
