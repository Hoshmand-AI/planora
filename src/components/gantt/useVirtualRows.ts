'use client'

// Which rows are on screen. The list scrolls inside its own frame on a wide screen and with the page on a phone, so the
// visible part is worked out from where the list sits in the window, which is right for both.

import { useEffect, useState, type RefObject } from 'react'
import { visibleRange } from '@/lib/gantt/model'

export function useVirtualRows(scroller: RefObject<HTMLElement | null>, body: RefObject<HTMLElement | null>, tops: Float64Array, all: boolean): [number, number] {
  const [range, setRange] = useState<[number, number]>([0, 60])
  useEffect(() => {
    let frame = 0
    const measure = () => {
      frame = 0
      const b = body.current, s = scroller.current
      if (!b || !s) return
      const br = b.getBoundingClientRect(), sr = s.getBoundingClientRect()
      const from = Math.max(0, sr.top) - br.top, to = Math.min(window.innerHeight, sr.bottom) - br.top
      const next = visibleRange(tops, from, Math.max(from, to))
      setRange(r => (r[0] === next[0] && r[1] === next[1] ? r : next))
    }
    const ask = () => { if (!frame) frame = requestAnimationFrame(measure) }
    measure()
    // Capture: a scroll event does not bubble, and either the frame or the page may be the one that moves.
    window.addEventListener('scroll', ask, { capture: true, passive: true })
    window.addEventListener('resize', ask)
    const ro = new ResizeObserver(ask)
    if (scroller.current) ro.observe(scroller.current)
    return () => { cancelAnimationFrame(frame); window.removeEventListener('scroll', ask, { capture: true }); window.removeEventListener('resize', ask); ro.disconnect() }
  }, [scroller, body, tops])
  const n = tops.length - 1
  return all ? [0, n] : [Math.min(range[0], n), Math.min(range[1], n)]
}
