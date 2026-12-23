'use client'

// What the finish is measured on: the contract milestone and the date it must meet. One line under the forecast, with a
// form that opens from it. Saved for this upload and carried to later updates of the project.

import { useEffect, useId, useState } from 'react'
import { fmtDate } from '@/lib/format'
import { measuredName, type FinishPosition } from '@/lib/analysis/finish-position'
import { ActivityPicker, type PickOption } from './ActivityPicker'
import { Button, inputClass, postJson } from './ui'

interface Choice { automatic: { code: string; name: string } | null; chosen: string | null; requiredFinish: string | null; options: PickOption[] }

export function ContractTargetForm({ scheduleId, position: p, canEdit, onSaved }: { scheduleId: string; position: FinishPosition; canEdit: boolean; onSaved: () => Promise<unknown> | void }) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<Choice | null>(null)
  const [milestone, setMilestone] = useState<string | null>(null)
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const dateId = useId()
  useEffect(() => { setOpen(false); setData(null); setErr('') }, [scheduleId])
  const show = async () => {
    setOpen(true); setErr('')
    try {
      const r = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}/finish`)
      const d = await r.json()
      if (!r.ok) throw new Error(d.error)
      setData(d); setMilestone(d.chosen); setDate(d.requiredFinish ?? '')
    } catch { setErr('The activities could not be loaded. Try again.') }
  }
  const save = async () => {
    setBusy(true); setErr('')
    const r = await postJson('/api/schedules', { id: scheduleId, finishMilestoneId: milestone, requiredFinish: date || null }, 'PATCH')
    if (!r.ok) { setBusy(false); setErr(r.data.error || 'The change was not saved.'); return }
    await onSaved()
    setBusy(false); setOpen(false)
  }
  const file = p.required?.file
  return (
    <div className="mt-4 border-t border-warm-200 pt-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="min-w-0 flex-1 basis-[260px] text-body text-warm-600">
          Measured on {measuredName(p.measured)}. {p.required
            ? <>Required date {p.required.entered ? 'entered in RunF9' : `from the file (${p.required.source})`}{file ? `; the file says ${fmtDate(file.date)} (${file.source})` : ''}.</>
            : 'No required date is set.'}
        </p>
        {canEdit && !open && <button type="button" onClick={show} className="text-body font-semibold text-accent-600 hover:underline">{p.required ? 'Change' : 'Set the required date'}</button>}
      </div>
      {open && (
        <form className="mt-3 space-y-3" onSubmit={e => { e.preventDefault(); save() }} onKeyDown={e => { if (e.key === 'Escape') setOpen(false) }}>
          {data ? (
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_200px]">
              <ActivityPicker label="Contract milestone" options={data.options} value={milestone} onChange={setMilestone} empty={data.automatic ? `Automatic: ${data.automatic.code} ${data.automatic.name}` : 'Automatic'} />
              <div>
                <label htmlFor={dateId} className="block text-body font-medium text-warm-700 mb-1.5">Required date</label>
                <input id={dateId} type="date" value={date} onChange={e => setDate(e.target.value)} aria-describedby={`${dateId}-h`} className={inputClass} />
              </div>
              <p id={`${dateId}-h`} className="text-caption text-warm-600 sm:col-span-2">Leave the date empty to use the one in the file. A date entered here is used for days late, recovery, risk, time impact and CPLI, and is carried to later updates of this project.</p>
            </div>
          ) : !err && <p role="status" className="text-body text-warm-600">Loading the activities…</p>}
          {err && <p role="alert" className="text-body text-status-at-risk">{err}</p>}
          <div className="flex gap-2">
            <Button type="submit" variant="secondary" disabled={busy || !data}>{busy ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </form>
      )}
    </div>
  )
}
