'use client'

// Find one activity by ID or name: a search field with a list under it (WAI-ARIA combobox). Used where a schedule can
// have thousands of activities, so the list shows the closest matches and never the whole schedule.

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { fmtDate } from '@/lib/format'
import { inputClass } from './ui'

export interface PickOption { code: string; name: string; milestone?: boolean; finish?: string | null }
const SHOWN = 8

export function ActivityPicker({ label, options, value, onChange, empty, placeholder = 'Activity ID or name', focusOnMount = false }: {
  label: string
  options: PickOption[]
  /** The chosen activity's code; null = `empty` */
  value: string | null
  onChange: (code: string | null) => void
  /** What no choice means, offered as the first entry (for example "Automatic: A2090 Substantial Completion") */
  empty: string
  placeholder?: string
  /** Take the keyboard when it appears: for a form the user has just opened */
  focusOnMount?: boolean
}) {
  const id = useId()
  const [query, setQuery] = useState<string | null>(null)
  const [at, setAt] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { if (focusOnMount) input.current?.focus() }, []) // eslint-disable-line
  const chosen = value ? options.find(o => o.code === value) : undefined
  const text = chosen ? `${chosen.code} ${chosen.name}` : value ?? empty
  const list = useMemo(() => {
    const q = (query ?? '').trim().toLowerCase()
    const hits = q ? options.filter(o => o.code.toLowerCase().includes(q) || o.name.toLowerCase().includes(q)) : options
    return [null, ...hits.slice(0, SHOWN)]
  }, [options, query])
  const open = query !== null
  // Opens on the current choice, so Enter keeps it; -1 when it is further down than the entries shown.
  const show = () => { setQuery(''); setAt(value ? options.slice(0, SHOWN).findIndex(o => o.code === value) + 1 || -1 : 0) }
  const pick = (o: PickOption | null) => { onChange(o?.code ?? null); setQuery(null) }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { show(); return }
      setAt(i => (e.key === 'ArrowDown' ? (i + 1) % list.length : i <= 0 ? list.length - 1 : i - 1))
    } else if (e.key === 'Enter' && !open) { e.preventDefault(); show() } // Enter in a list field opens it; it never sends the form.
    else if (e.key === 'Enter') { e.preventDefault(); if (at < 0) setQuery(null); else pick(list[Math.min(at, list.length - 1)]) }
    else if (e.key === 'Escape' && open) { e.stopPropagation(); setQuery(null) }
  }
  return (
    <div className="relative">
      <label htmlFor={id} className="block text-body font-medium text-warm-700 mb-1.5">{label}</label>
      <input ref={input} id={id} role="combobox" aria-expanded={open} aria-controls={`${id}-list`} aria-autocomplete="list" aria-activedescendant={open && at >= 0 ? `${id}-${Math.min(at, list.length - 1)}` : undefined}
        autoComplete="off" placeholder={open ? placeholder : undefined} value={open ? query : text} className={inputClass}
        onFocus={e => e.currentTarget.select()} onClick={() => { if (!open) show() }} onBlur={() => setQuery(null)} onChange={e => { setQuery(e.target.value); setAt(e.target.value.trim() ? 1 : 0) }} onKeyDown={onKey} />
      {open && (
        <ul id={`${id}-list`} role="listbox" aria-label={label} className="absolute inset-x-0 z-20 mt-1 max-h-[300px] overflow-y-auto rounded-lg border border-warm-300 bg-white p-1 shadow-[0_18px_40px_-18px_rgb(29_33_37/0.45)]">
          {list.map((o, i) => (
            // mousedown, not click: the field loses focus (and closes the list) before a click arrives.
            <li key={o?.code ?? '-'} id={`${id}-${i}`} role="option" aria-selected={i === at} onMouseDown={e => { e.preventDefault(); pick(o); input.current?.blur() }} onMouseEnter={() => setAt(i)}
              className={`flex min-h-[36px] cursor-pointer items-center gap-3 rounded-lg px-2.5 py-1.5 text-body ${i === at ? 'bg-accent-100 text-ink' : 'text-warm-700'}`}>
              {o ? <><span className="min-w-0 flex-1 truncate"><span className="tabular-nums text-warm-600">{o.code}</span> {o.name}</span>{o.finish && <span className="flex-shrink-0 text-caption tabular-nums text-warm-600">{fmtDate(o.finish)}</span>}</> : <span className="truncate">{empty}</span>}
            </li>
          ))}
          {list.length === 1 && <li role="presentation" className="px-2.5 py-1.5 text-body text-warm-600">No activity matches.</li>}
        </ul>
      )}
    </div>
  )
}
