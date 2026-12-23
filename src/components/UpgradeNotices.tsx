'use client'

// What the Overview says about a project an earlier version of RunF9 stored: that its original file could not be read
// again (with a way to try once more), and, once, which of two baselines it is measured against.

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { postJson } from '@/components/ui'
import { fmtDate, fmtDay } from '@/lib/format'

export interface BaselineChoice { upload: { id: string; label: string; uploadedAt: string | null; dataDate: string | null }; embedded: { name: string; dataDate: string | null } }

const box = 'rounded-[14px] border border-warm-200 bg-white px-4 py-3 text-body text-warm-700'
const link = 'font-semibold text-accent-600 hover:underline disabled:opacity-60 min-h-[24px]'

export function RereadNotice({ scheduleId, reread, canEdit, onDone }: { scheduleId: string; reread: { note: string; again: boolean; accept: boolean }; canEdit: boolean; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const again = async (accept: boolean) => {
    if (accept && !confirm('Use the new reading?\n\nThe activities RunF9 no longer finds in the original file are taken out of this upload. Edits, reviews and everything else stay. It cannot be undone.')) return
    setBusy(true); setMsg('')
    const r = await postJson(`/api/schedules/${encodeURIComponent(scheduleId)}/reread`, accept ? { accept } : {})
    if (!r.ok) setMsg(r.data.error || 'The file was not read again. Try again.')
    else if (r.data.from !== 'file') setMsg('The original file still could not be used, so nothing changed.')
    await onDone()
    setBusy(false)
  }
  return (
    <div role="region" aria-label="How this forecast was calculated" className={box}>
      <p>{reread.note}</p>
      {(reread.again || reread.accept) && canEdit && <button type="button" onClick={() => again(reread.accept)} disabled={busy} className={`mt-1.5 inline-flex items-center gap-1.5 ${link}`}>{busy && <Loader2 size={14} className="animate-spin" aria-hidden />}{reread.accept ? 'Use the new reading' : 'Read the original file again'}</button>}
      {msg && <p role="status" className="mt-1.5 text-status-attention">{msg}</p>}
    </div>
  )
}

/** Shown until somebody answers: the answer is kept with the upload, so it is asked once for the project. */
export function BaselineChoiceNotice({ choice, canEdit, onDone }: { choice: BaselineChoice; canEdit: boolean; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const { upload, embedded } = choice
  const name = `"${upload.label}"${upload.uploadedAt ? `, uploaded ${fmtDay(upload.uploadedAt)}` : ''}`
  const choose = async (versionTyped: boolean) => {
    setBusy(true); setErr('')
    const r = await postJson('/api/schedules', { id: upload.id, versionTyped }, 'PATCH')
    if (!r.ok) setErr(r.data.error || 'The choice was not saved. Try again.')
    else await onDone()
    setBusy(false)
  }
  return (
    <div role="region" aria-label="Which baseline to measure against" className={box}>
      <p><span className="font-semibold text-ink">This project is now measured against another baseline.</span> RunF9 used the upload {name}{upload.dataDate ? ` (data date ${fmtDate(upload.dataDate)})` : ''}. That upload already had progress, and this file carries a P6 project baseline, &quot;{embedded.name}&quot;{embedded.dataDate ? ` (data date ${fmtDate(embedded.dataDate)})` : ''}, so RunF9 now uses the P6 baseline.</p>
      {canEdit ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-5 gap-y-1">
          <button type="button" disabled={busy} onClick={() => choose(true)} className={link}>Use the upload &quot;{upload.label}&quot;</button>
          <button type="button" disabled={busy} onClick={() => choose(false)} className={link}>Keep the P6 baseline</button>
          {busy && <Loader2 size={14} className="animate-spin text-warm-600" aria-label="Saving" />}
        </div>
      ) : <p className="mt-1">A scheduler or an admin can choose between the two.</p>}
      {err && <p role="alert" className="mt-1.5 text-status-at-risk">{err}</p>}
    </div>
  )
}
