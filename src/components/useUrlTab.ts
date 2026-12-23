'use client'

// The open tab of a page, kept in its address (?tab=…), so a reload and a link open the same tab and Back returns to the
// one before. The default tab is not written.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'

export function useUrlTab<T extends string>(tabs: readonly T[], fallback: T): [T, (t: T) => void, (t: T) => void] {
  const params = useSearchParams()
  const raw = params.get('tab')
  const named = (tabs as readonly string[]).includes(raw ?? '') ? raw as T : null
  const [tab, setTab] = useState<T>(named ?? fallback)
  const def = useRef(fallback)
  // A link, or the Back button, changed the address. The first render already read it.
  const seen = useRef(raw)
  useEffect(() => {
    if (raw === seen.current) return
    seen.current = raw
    setTab(named ?? def.current)
  }, [raw, named])
  const set = useCallback((t: T) => {
    setTab(t)
    const q = new URLSearchParams(window.location.search)
    if (t === def.current) q.delete('tab'); else q.set('tab', t)
    seen.current = q.get('tab')
    const next = `${window.location.pathname}${q.size ? `?${q}` : ''}`
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, '', next)
  }, [])
  /** The page's own first choice (a built plan opens on its schedule): the tab an address without one means from now on. */
  const setDefault = useCallback((t: T) => { def.current = t; if (!new URLSearchParams(window.location.search).has('tab')) setTab(t) }, [])
  return [tab, set, setDefault]
}
