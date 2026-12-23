'use client'

// The sample hyperscale data center. Opening it uploads its four P6 files in order (the baseline and three
// monthly updates, the last one dated today), adds the meeting minutes, email, field report, risks and change
// items, then opens its brief. Everything goes through the same routes a real project uses. It carries a Sample
// tag, teaches firm history nothing, and is removed in one step.

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, Server } from 'lucide-react'
import { dataCenterSample, dataCenterSeries } from '@/lib/planning/sample-datacenter'
import { DC_SAMPLE_FILES, isSampleKey } from '@/lib/planning/sample-key'
import { postJson } from '@/components/ui'
import { useApp } from '@/app/dashboard/layout'

const pad = (n: number) => String(n).padStart(2, '0')
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** Opens the sample (building it the first time) and removes it. `sample` is its latest upload, when it is there. */
export function useDataCenterSample() {
  const { schedules, refreshSchedules, setSelectedSchedule } = useApp()
  const router = useRouter()
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const sample = schedules.filter(s => isSampleKey(s.projectKey)).sort((a, b) => (b.dataDate ?? '').localeCompare(a.dataDate ?? ''))[0] ?? null

  const open = async (anew = false): Promise<boolean> => {
    setErr('')
    if (sample && !anew) { setSelectedSchedule(sample); router.push(`/dashboard/project?schedule=${encodeURIComponent(sample.id)}`); return true }
    const fail = async (message: string) => {
      // A half-built sample would compare nothing: leave none of it behind.
      setErr(message); setBusy('')
      await fetch('/api/sample', { method: 'DELETE' }).catch(() => null)
      return false
    }
    try {
      const d = new Date(), today = day(d)
      const files = dataCenterSeries(today)
      let latest: { id: string } | null = null
      for (const [i, f] of files.entries()) {
        setBusy(`Reading file ${i + 1} of ${files.length}…`)
        const fd = new FormData()
        fd.set('file', new File([f.xer], f.fileName, { type: 'application/octet-stream' }))
        fd.set('projectType', 'data_center'); fd.set('version', f.version); fd.set('inHistory', 'false')
        const up = await fetch('/api/schedules', { method: 'POST', body: fd })
        const data = await up.json().catch(() => ({}))
        if (!up.ok || !data.schedule?.id) return await fail(data.error || 'The sample could not be opened.')
        latest = data.schedule
      }
      const base = `/api/schedules/${encodeURIComponent(latest!.id)}`
      const s = dataCenterSample(today)
      setBusy('Adding minutes, emails and the register…')
      // The extras are best effort: the schedules alone already give a full brief.
      for (const doc of s.documents) {
        const f = new FormData()
        f.set('file', new File([doc.text], `${doc.title.replace(/[^\w .-]+/g, ' ')}.txt`, { type: 'text/plain' }))
        f.set('title', doc.title); f.set('docType', doc.docType)
        const up = await fetch(`${base}/documents`, { method: 'POST', body: f }).catch(() => null)
        // The sample's own documents are approved at once, so search and Ask AI can use them without an extra step.
        const docId = up?.ok ? (await up.json().catch(() => ({}))).document?.id : null
        if (docId) await postJson(`${base}/documents/${encodeURIComponent(docId)}`, { trust: 'approved' }, 'PATCH')
      }
      for (const r of s.register) {
        const due = new Date(d); due.setDate(due.getDate() + r.dueInDays)
        await postJson(`${base}/register`, { kind: r.kind, title: r.title, owner: r.owner, impactDays: r.impactDays, activityCodes: r.activityCodes, dueDate: day(due) })
      }
      // One delay event, already run, so the Delays page shows a finish before and after.
      const ev = await postJson(`${base}/time-impact`, s.delayEvent)
      const evId = (ev.data.event as { id?: string } | undefined)?.id
      if (evId) await postJson(`${base}/time-impact/${encodeURIComponent(evId)}/runs`, {})
      await refreshSchedules().catch(() => {})
      setSelectedSchedule(latest as Parameters<typeof setSelectedSchedule>[0])
      router.push(`/dashboard/project?schedule=${encodeURIComponent(latest!.id)}`)
    } catch { return await fail('Network error. Check your connection and try again.') }
    setBusy('')
    return true
  }

  const remove = async (): Promise<boolean> => {
    setErr(''); setBusy('Removing the sample…')
    const res = await fetch('/api/sample', { method: 'DELETE' }).catch(() => null)
    if (!res?.ok) { const d = res ? await res.json().catch(() => ({})) : {}; setErr(d.error || 'The sample was not removed. Try again.'); setBusy(''); return false }
    setSelectedSchedule(null)
    await refreshSchedules().catch(() => {})
    setBusy('')
    return true
  }
  /** An organization that opened the sample in an earlier version has fewer files of it: take it away and open the new one. */
  const uploads = schedules.filter(s => isSampleKey(s.projectKey)).length
  const replace = async (): Promise<boolean> => {
    setErr(''); setBusy('Removing the earlier sample…')
    const res = await fetch('/api/sample', { method: 'DELETE' }).catch(() => null)
    if (!res?.ok) { setErr('The sample was not replaced. Try again.'); setBusy(''); return false }
    // The old one stays on screen until the new one opens; if that fails, none is left.
    const done = await open(true)
    if (!done) await refreshSchedules().catch(() => {})
    return done
  }
  return { sample, open, remove, replace, uploads, busy, err }
}

export function DataCenterSampleButton({ className = '' }: { className?: string }) {
  const { can } = useApp()
  const { open, busy, err } = useDataCenterSample()
  if (!can('schedule.write')) return null
  return (
    <div className={className}>
      <button type="button" onClick={() => { void open() }} disabled={!!busy} className="pressable inline-flex items-center gap-2 rounded-lg border border-warm-300 bg-white px-4 py-2 text-body font-semibold text-ink hover:bg-warm-100">
        {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Server size={14} aria-hidden />}
        <span aria-live="polite">{busy || 'Open the sample data center (60 MW)'}</span>
      </button>
      {err && <p role="alert" className="mt-2 text-body text-status-at-risk">{err}</p>}
    </div>
  )
}

/** The word that marks a sample wherever a project is named. */
export const SampleTag = () => <span className="inline-block flex-shrink-0 rounded-md bg-warm-100 px-2 py-0.5 text-caption font-semibold text-warm-700">Sample</span>

/** On the sample's Overview: what it is, and the button that takes it away. */
export function SampleNotice() {
  const { selectedSchedule, can } = useApp()
  const router = useRouter()
  const { remove, replace, uploads, busy, err } = useDataCenterSample()
  if (!isSampleKey(selectedSchedule?.projectKey)) return null
  const earlier = uploads < DC_SAMPLE_FILES
  return (
    <div role="region" aria-label="About this sample" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[14px] border border-warm-200 bg-white px-4 py-2.5 text-body text-warm-700">
      <p className="min-w-0 flex-1 basis-64"><span className="font-semibold text-ink">Sample project.</span> Invented data, left out of Firm insights: {earlier ? `an earlier version of the sample with ${uploads === 1 ? 'one upload' : `${uploads} uploads`}. The new one has a baseline and three monthly updates to compare.` : 'a baseline and three monthly updates.'}</p>
      {earlier && can('schedule.write') && <button type="button" disabled={!!busy} onClick={() => { void replace() }} className="font-medium text-accent-600 hover:underline disabled:opacity-60">{busy || 'Replace with the new sample'}</button>}
      {can('schedule.write') && <button type="button" disabled={!!busy} onClick={async () => { if (await remove()) router.push('/dashboard') }} className="font-medium text-accent-600 hover:underline disabled:opacity-60">{(!earlier && busy) || 'Remove the sample'}</button>}
      {err && <p role="alert" className="basis-full text-status-at-risk">{err}</p>}
    </div>
  )
}
