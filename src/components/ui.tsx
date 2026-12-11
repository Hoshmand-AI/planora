'use client'

// Small accessible building blocks shared by the account and organization pages.

import { useId, useState } from 'react'

export function Section({ title, description, children, tone = 'default', id }: { title: string; description?: React.ReactNode; children: React.ReactNode; tone?: 'default' | 'danger'; id?: string }) {
  const hid = useId()
  // A long description shows its first line; the rest is one press away. Cards used to open on a paragraph.
  const [more, setMore] = useState(false)
  // A written description shows its first sentence whole, never cut mid-clause; anything else folds to one line.
  const text = typeof description === 'string' ? description : null
  const cut = text ? text.search(/[.!?](\s|$)/) + 1 : 0
  const first = text && cut > 0 && cut < text.length ? text.slice(0, cut) : text
  const rest = text && first !== text ? text.slice(cut) : ''
  const long = text ? !!rest.trim() : !!description
  return (
    <section id={id} aria-labelledby={hid} className={`border rounded-[14px] p-5 md:p-6 bg-white ${tone === 'danger' ? 'border-status-at-risk/30' : 'border-warm-200'}`}>
      <h2 id={hid} className={`text-heading font-semibold mb-1 ${tone === 'danger' ? 'text-status-at-risk' : 'text-ink'}`}>{title}</h2>
      {description && (
        text ? (
          // "More" follows the sentence it continues, instead of sitting alone at the card's right edge.
          <p className="mb-4 text-body text-warm-600">{first}{more && rest}{long && <> <button type="button" data-compact aria-expanded={more} onClick={() => setMore(v => !v)} className="flex-shrink-0 text-caption font-semibold text-accent-600 hover:underline">{more ? 'Less' : 'More'}</button></>}</p>
        ) : (
          <div className="mb-4 flex items-start gap-2">
            <p className={`flex-1 min-w-0 text-body text-warm-600 ${long && !more ? 'line-clamp-1' : ''}`}>{description}</p>
            {long && <button type="button" data-compact aria-expanded={more} onClick={() => setMore(v => !v)} className="flex-shrink-0 text-caption font-semibold text-accent-600 hover:underline">{more ? 'Less' : 'More'}</button>}
          </div>
        )
      )}
      {children}
    </section>
  )
}

/**
 * The white band at the top of an app page that holds its title (and its tabs, when it has them), matching the
 * project header. It reaches both edges of the working area whatever the content width.
 */
export function PageHeader({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative bg-white [box-shadow:0_0_0_100vmax_#fff] [clip-path:inset(0_-100vmax)] after:absolute after:inset-x-[-100vmax] after:bottom-0 after:h-px after:bg-warm-200 after:content-['']">
      <div className="max-w-6xl mx-auto px-5 md:px-8 pt-5 md:pt-6">{children}</div>
    </div>
  )
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: (props: { id: string; 'aria-describedby'?: string }) => React.ReactNode }) {
  const id = useId()
  const hintId = `${id}-hint`
  return (
    <div>
      <label htmlFor={id} className="block text-body font-medium text-warm-700 mb-1.5">{label}</label>
      {children({ id, 'aria-describedby': hint ? hintId : undefined })}
      {hint && <p id={hintId} className="text-caption text-warm-500 mt-1">{hint}</p>}
    </div>
  )
}

export const inputClass = 'w-full bg-white border border-warm-300 rounded-lg px-3 py-2 min-h-[40px] text-body text-warm-700 placeholder:text-warm-400'

/** A method note that is one press away instead of printed under every control: "How this works", then the text. */
export function Hint({ label = 'How this works', children, className = '' }: { label?: string; children: React.ReactNode; className?: string }) {
  return (
    <details className={`group text-caption text-warm-600 ${className}`}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 font-semibold text-accent-600 hover:underline [&::-webkit-details-marker]:hidden">{label}<span aria-hidden="true" className="transition-transform group-open:rotate-90">›</span></summary>
      <div className="mt-1 max-w-[80ch]">{children}</div>
    </details>
  )
}

/** The two pill buttons as class strings, for a button that cannot be the <Button> component (a link, a label). Same size and colours as <Button>. */
export const buttonClass = {
  primary: 'inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 py-1.5 rounded-lg bg-accent-600 hover:bg-accent-700 text-white text-body font-semibold transition-colors',
  secondary: 'inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 py-1.5 rounded-lg border border-warm-300 bg-white text-ink text-body font-medium hover:bg-warm-100 transition-colors',
}

export function Button({ variant = 'primary', className = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost' }) {
  const styles = {
    primary: 'bg-accent-600 text-white hover:bg-accent-700 font-semibold pressable shadow-sm',
    secondary: 'border border-warm-300 bg-white text-ink hover:bg-warm-100 font-medium',
    danger: 'bg-status-at-risk text-white hover:opacity-90 font-semibold',
    ghost: 'text-accent-600 hover:underline font-medium px-1',
  }[variant]
  return <button {...props} className={`${variant === 'ghost' ? '' : 'inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 py-1.5 rounded-lg'} text-body transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${styles} ${className}`} />
}

export function Alert({ tone, children }: { tone: 'error' | 'success' | 'info' | 'warning'; children: React.ReactNode }) {
  const styles = {
    error: 'bg-status-at-risk-bg border-status-at-risk text-status-at-risk',
    success: 'bg-status-on-track-bg border-status-on-track text-warm-700',
    info: 'bg-accent-100 border-accent-500 text-warm-700',
    warning: 'bg-status-attention-bg border-status-attention text-warm-700',
  }[tone]
  return <div role={tone === 'error' ? 'alert' : 'status'} className={`border-l-2 text-body px-3 py-2 rounded-md ${styles}`}>{children}</div>
}

/** POST JSON and return { ok, data } without throwing. */
export async function postJson(url: string, body: unknown, method = 'POST'): Promise<{ ok: boolean; status: number; data: Record<string, unknown> & { error?: string } }> {
  try {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const data = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, data }
  } catch {
    return { ok: false, status: 0, data: { error: 'Network error. Check your connection and try again.' } }
  }
}

export function downloadJson(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url; a.download = name; a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
