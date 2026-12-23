'use client'

import { useCallback, useEffect, useRef } from 'react'

/** Sent on the window when uploads an earlier version stored were brought up to date, so open lists read them again. */
export const UPDATED_EVENT = 'runf9:uploads-updated'

/** Calls `reload` whenever uploads were brought up to date in the background. */
export function useUploadsUpdated(reload: () => void) {
  useEffect(() => {
    window.addEventListener(UPDATED_EVENT, reload)
    return () => window.removeEventListener(UPDATED_EVENT, reload)
  }, [reload])
}

/**
 * While the list holds uploads that an earlier version stored (`updating`), asks the server to bring them up to date, one
 * request after another (POST /api/schedules/refresh), and reloads the list after each. Ones that failed are left for the
 * next visit; opening such a project tries again.
 */
export function useBringUpToDate(pending: boolean, reload: () => Promise<void>) {
  const busy = useRef(false)
  const skip = useRef<string[]>([])
  const run = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    try {
      for (let misses = 0; misses < 3;) {
        const res = await fetch('/api/schedules/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skip: skip.current }) }).catch(() => null)
        const d = res?.ok ? await res.json().catch(() => null) as { refreshed: string[]; failed: string[]; remaining: number } | null : null
        if (!d) { misses++; await new Promise(r => setTimeout(r, 4000 * misses)); continue }
        misses = 0
        skip.current.push(...d.failed)
        if (d.refreshed.length) { await reload(); window.dispatchEvent(new Event(UPDATED_EVENT)) }
        if (!d.remaining) break
      }
    } finally { busy.current = false }
  }, [reload])
  useEffect(() => { if (pending) void run() }, [pending, run])
}
