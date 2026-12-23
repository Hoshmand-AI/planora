'use client'

// A labelled button that opens a small panel of choices under it. Escape and a press outside close it, and Escape gives
// the focus back to the button.

import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'

export function Popover({ icon, label, note, panelLabel, children, className = '' }: { icon?: React.ReactNode; label: string; /** What is set now, beside the label */ note?: string; panelLabel: string; children: React.ReactNode; className?: string }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); button.current?.focus() } }
    document.addEventListener('mousedown', down)
    // Capture, so this Escape closes the panel and not what is behind it.
    document.addEventListener('keydown', key, true)
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key, true) }
  }, [open])
  return (
    <div ref={wrap} className={`relative ${className}`}>
      <button ref={button} type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(v => !v)}
        className="pressable inline-flex h-9 items-center gap-1.5 rounded-lg border border-warm-300 bg-white px-3 text-body font-semibold text-ink hover:border-navy-900">
        {icon}{label}{note && <span className="font-medium text-warm-600">{note}</span>}<ChevronDown size={14} aria-hidden="true" className={`text-warm-600 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div id={id} role="group" aria-label={panelLabel} className="menu-in absolute right-0 top-full z-30 mt-1.5 max-h-[60vh] w-[300px] max-w-[calc(100vw-40px)] overflow-y-auto rounded-[14px] border border-warm-200 bg-white p-4 shadow-[0_18px_40px_-18px_rgb(29_33_37/0.45)]">
          {children}
        </div>
      )}
    </div>
  )
}
