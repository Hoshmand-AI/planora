'use client'

import { useState } from 'react'
import { Alert, Section } from '@/components/ui'

/** The security marking of one schedule. Asks before it changes anything; the server decides who may lower it. */
export function MarkingSelect({ classification, onChange }: { classification: string | null; onChange: (next: string) => void }) {
  return (
    <label className="block">Security classification{' '}
      <select className="ml-1 border border-warm-300 rounded-lg px-2 h-9 bg-white" value={classification ?? ''} onChange={e => {
        const next = e.target.value
        const was = classification ?? 'unclassified'
        const msg = next === 'unclassified'
          ? was === 'unclassified' ? 'Mark this schedule Unclassified? The IPMDAR dataset will say so.' : `Remove the ${was === 'cui' ? 'CUI' : 'classified'} marking from this schedule? Exports will no longer carry the markings, and AI features and CSV export become available for it again, unless another part of this project is still marked.`
          : `Mark this schedule ${next === 'cui' ? 'CUI' : 'classified'}? Every export will carry the markings, and CSV export and cloud AI are turned off for it. Only keep ${next === 'cui' ? 'CUI' : 'classified material'} on a deployment your organization has approved for it.`
        if (window.confirm(msg)) onChange(next)
      }}>
        {!classification && <option value="">Not set</option>}
        <option value="unclassified">Unclassified</option>
        <option value="cui">CUI</option>
        <option value="classified">Classified</option>
      </select>
    </label>
  )
}

/** For a schedule published from a plan, which has no other settings of its own. */
export function PublishedMarking({ scheduleId, classification, onChanged }: { scheduleId: string; classification: string | null; onChanged: () => void }) {
  const [notes, setNotes] = useState<string[]>([])
  const [error, setError] = useState('')
  const change = async (next: string) => {
    setNotes([]); setError('')
    const res = await fetch('/api/schedules', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: scheduleId, classification: next }) }).catch(() => null)
    const d = res ? await res.json().catch(() => ({})) : {}
    if (!res?.ok) { setError(d.error || 'The marking was not changed. Try again.'); return }
    setNotes(d.warnings ?? [])
    onChanged()
  }
  return (
    <Section title="Security marking">
      <div className="space-y-3 text-body text-warm-700">
      <p>This schedule was published from a plan. It counts as controlled while it, the plan or another version published from the plan is marked. Only an organization admin can lower a marking.</p>
      <MarkingSelect classification={classification} onChange={change} />
      {error && <Alert tone="error">{error}</Alert>}
      {notes.length > 0 && <ul role="status" className="list-disc pl-5">{notes.map(n => <li key={n}>{n}</li>)}</ul>}
      </div>
    </Section>
  )
}
