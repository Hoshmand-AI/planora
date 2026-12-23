'use client'

// Feedback from every organization, for platform operators, on the Beta access page.

import { useCallback, useEffect, useState } from 'react'
import { Section, Button, Alert, postJson } from '@/components/ui'
import { fmtDay } from '@/lib/format'
import type { Feedback } from '@/lib/server/feedback'

const KIND: Record<Feedback['kind'], string> = { problem: 'Problem', idea: 'Idea', question: 'Question' }

export function FeedbackAdmin() {
  const [items, setItems] = useState<Feedback[] | null>(null)
  const [error, setError] = useState('')
  const [closedToo, setClosedToo] = useState(false)
  const [busy, setBusy] = useState('')
  const load = useCallback(async () => {
    const r = await fetch('/api/platform/feedback').catch(() => null)
    const d = r?.ok ? await r.json().catch(() => null) : null
    if (d) { setItems(d.feedback); setError('') } else setError('Feedback could not be loaded. Reload the page to try again.')
  }, [])
  useEffect(() => { load() }, [load])
  const set = async (f: Feedback, status: Feedback['status']) => {
    setBusy(f.id)
    const r = await postJson('/api/platform/feedback', { id: f.id, status })
    if (r.ok) await load(); else setError(r.data.error || 'The change was not saved. Try again.')
    setBusy('')
  }
  const open = items?.filter(f => f.status === 'open') ?? [], closed = items?.filter(f => f.status === 'closed') ?? []
  const shown = closedToo ? [...open, ...closed] : open
  return (
    <Section id="feedback" title={items ? `Feedback (${open.length} open)` : 'Feedback'} description="What members sent from Help and feedback. Messages left on a controlled project are never emailed; they are only here.">
      {error && <div className="mb-3"><Alert tone="error">{error}</Alert></div>}
      {items && shown.length === 0 && <p className="text-body text-warm-600">Nothing open.</p>}
      {shown.length > 0 && (
        <ul className="divide-y divide-warm-200">
          {shown.map(f => (
            <li key={f.id} className="flex flex-col gap-2 py-3 first:pt-0 sm:flex-row sm:items-start sm:gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-caption text-warm-600"><span className="font-semibold text-ink">{KIND[f.kind]}</span> · {fmtDay(f.createdAt)} · {f.userName ?? 'Former member'}{f.userEmail ? ` (${f.userEmail})` : ''}, {f.orgName}{f.status === 'closed' ? ' · Closed' : ''}</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-body text-ink">{f.message}</p>
                {(f.page || f.scheduleName || f.restricted) && <p className="mt-1 break-words text-caption text-warm-600">{[f.restricted ? 'Controlled project: not emailed' : null, f.page, f.scheduleName].filter(Boolean).join(' · ')}</p>}
              </div>
              <Button variant="ghost" disabled={busy === f.id} aria-label={`${f.status === 'open' ? 'Close' : 'Reopen'} this ${KIND[f.kind].toLowerCase()} from ${f.userName ?? 'a former member'}`} onClick={() => set(f, f.status === 'open' ? 'closed' : 'open')}>{f.status === 'open' ? 'Close' : 'Reopen'}</Button>
            </li>
          ))}
        </ul>
      )}
      {closed.length > 0 && <div className="pt-2"><Button variant="ghost" aria-expanded={closedToo} onClick={() => setClosedToo(v => !v)}>{closedToo ? 'Hide closed' : `Show ${closed.length} closed`}</Button></div>}
    </Section>
  )
}
