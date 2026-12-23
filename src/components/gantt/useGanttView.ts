'use client'

// The view kept in the address, so a reload or a link shows the same chart. The address is replaced, not pushed: the
// Back button leaves the chart instead of undoing a filter. A link that arrives while the page is open is read again.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { readView, writeView, type GanttView } from '@/lib/gantt/view'

export function useGanttView(scheduleId: string | null): [GanttView, (v: Partial<GanttView>) => void] {
  const params = useSearchParams()
  const query = params.toString()
  const [view, setView] = useState(() => readView(params))
  // The address as this page last wrote it (or first found it): anything else came from a link.
  const known = useRef(query)
  useEffect(() => {
    if (query === known.current) return
    known.current = query
    setView(readView(new URLSearchParams(query)))
  }, [query])
  const set = useCallback((v: Partial<GanttView>) => setView(x => ({ ...x, ...v })), [])
  useEffect(() => {
    if (!scheduleId) return
    const t = setTimeout(() => {
      const now = new URLSearchParams(window.location.search)
      // The address already names another project that is still opening: its parameters are not this one's to change.
      if (!window.location.pathname.startsWith('/dashboard/timeline') || (now.get('schedule') && now.get('schedule') !== scheduleId)) return
      const next = writeView(view, new URLSearchParams({ schedule: scheduleId })).toString()
      if (next === now.toString()) return
      known.current = next
      window.history.replaceState(null, '', `${window.location.pathname}?${next}`)
    }, 250)
    return () => clearTimeout(t)
  }, [view, scheduleId])
  return [view, set]
}
