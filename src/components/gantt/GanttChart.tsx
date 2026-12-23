'use client'

// The table and the bars. Rows are placed by height and only the ones on screen are in the page, so a schedule of
// 15,000 activities scrolls like one of 50. The table stays at the left while the bars scroll; the detail pane opens
// under both, so the chart keeps its width.

import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ArrowDown, ArrowUp, ChevronRight } from 'lucide-react'
import { fmtDate } from '@/lib/format'
import { axisTicks } from '@/lib/timeline-axis'
import { COLUMN, ID_WIDTH, layoutColumns, type ColumnId, type Sort, type SortKey } from '@/lib/gantt/columns'
import { at, barParts, DAY, finishOf, groupCut, isMilestone, offsets, progressOf, startOf, type GanttActivity, type GanttLink, type Row } from '@/lib/gantt/model'
import { RowMeta } from './RowMeta'
import { useVirtualRows } from './useVirtualRows'

export interface Mark { changed?: boolean; days?: number }
export interface GanttHandle { /** Brings a row into view; `focus` also moves the keyboard there */ show: (key: string, focus?: boolean) => void; /** Moves the keyboard to the row it was last on, else the first in view; false when there are no rows */ focus: () => boolean }
interface Props {
  rows: Row[]
  /** First and last instant drawn */
  span: { lo: number; hi: number } | null
  dataDate: string | null
  zoom: number
  columns: ColumnId[]
  onDropped: (c: ColumnId[]) => void
  sort: Sort | null
  onSort: (key: SortKey) => void
  selected: string | null
  onSelect: (id: string) => void
  onToggle: (key: string) => void
  marks: ReadonlyMap<string, Mark>
  /** Links drawn between the rows on screen: the trace, or the open activity's own logic */
  links: GanttLink[]
  calendar: (id: string | null | undefined) => string
  /** What the first column's heading says: the count while filtering */
  heading: string
  empty: string
  detail: React.ReactNode
}

const countOf = (g: { shown: number; total: number }) => (g.shown !== g.total ? `${g.shown.toLocaleString()} of ${g.total.toLocaleString()}` : g.total.toLocaleString())

/** `null` until measured. A phone shows a list; everything wider has bars. */
type Size = { width: number; phone: boolean; coarse: boolean; max: number }
/** Pixels a ruler label needs: a month or a quarter, and a week's full date */
const LABEL = 58, WEEK_LABEL = 86

export const GanttChart = forwardRef<GanttHandle, Props>(function GanttChart(p, ref) {
  const { rows, span, zoom, selected } = p
  const frame = useRef<HTMLDivElement>(null), scroller = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size | null>(null)
  const hasDetail = !!p.detail
  useLayoutEffect(() => {
    const el = frame.current
    if (!el) return
    const measure = () => {
      const top = el.getBoundingClientRect().top + window.scrollY
      // The frame ends at the bottom of the screen, so its own scrollbars are always in reach; never so short that the bars are lost.
      const max = Math.max(hasDetail ? 480 : 420, window.innerHeight - top - 20)
      const next = { width: el.clientWidth, phone: window.innerWidth < 768, coarse: window.matchMedia('(pointer: coarse)').matches, max }
      setSize(s => (s && s.width === next.width && s.phone === next.phone && s.coarse === next.coarse && s.max === next.max ? s : next))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el); if (el.parentElement) ro.observe(el.parentElement)
    window.addEventListener('resize', measure)
    return () => { ro.disconnect(); window.removeEventListener('resize', measure) }
  }, [hasDetail])
  const phone = size?.phone ?? false
  const cols = useMemo(() => layoutColumns(size?.width ?? 1100, p.columns), [size?.width, p.columns])
  const { onDropped } = p
  const droppedKey = cols.dropped.join()
  useEffect(() => { onDropped(droppedKey ? droppedKey.split(',') as ColumnId[] : []) }, [droppedKey, onDropped])
  // Rows with the ID and dates under the name need two lines; a finger needs 44px.
  const heights = useMemo(() => (phone ? { group: 56, act: 56 } : !cols.id || size?.coarse ? { group: 46, act: 46 } : { group: 36, act: 32 }), [phone, cols.id, size?.coarse])
  const tops = useMemo(() => offsets(rows, heights), [rows, heights])
  const [printing, setPrinting] = useState(false)
  useEffect(() => {
    // Paper has no scrolling: every row prints, unless there are too many to lay out.
    const before = () => flushSync(() => setPrinting(true)), after = () => setPrinting(false)
    window.addEventListener('beforeprint', before); window.addEventListener('afterprint', after)
    return () => { window.removeEventListener('beforeprint', before); window.removeEventListener('afterprint', after) }
  }, [])
  const [first, last] = useVirtualRows(scroller, body, tops, printing && rows.length <= 2000)

  /* ── Time to pixels ── */
  const chart = phone ? 0 : Math.round(cols.chart * zoom)
  const px = useCallback((t: number) => (span ? ((t - span.lo) / (span.hi - span.lo)) * chart : 0), [span, chart])
  const ruler = useMemo(() => {
    if (!span || !chart) return []
    let axis = axisTicks(span.lo, span.hi, zoom, Math.max(1, cols.chart / LABEL))
    if (axis.unit === 'week') axis = axisTicks(span.lo, span.hi, zoom, Math.max(1, cols.chart / WEEK_LABEL))
    const ticks = axis.ticks.filter(x => px(x.t) < chart - 24)
    const next = ticks.find(x => !x.lead)
    // The partial first period keeps its label only when there is room for it before the next one.
    return ticks[0]?.lead && next && px(next.t) < LABEL + 8 ? ticks.slice(1) : ticks
  }, [span, chart, zoom, cols.chart, px])
  const dd = p.dataDate && span && at(p.dataDate) >= span.lo && at(p.dataDate) <= span.hi ? px(at(p.dataDate)) : null
  const perDay = span ? chart / ((span.hi - span.lo) / DAY) : 0

  /* ── Keyboard: one stop for Tab, arrows between rows ── */
  const index = useMemo(() => new Map(rows.map((r, i) => [r.key, i])), [rows])
  const [cursor, setCursor] = useState<string | null>(null)
  const wantFocus = useRef(false)
  const cur = cursor != null && index.has(cursor) ? index.get(cursor)! : selected && index.has(selected) ? index.get(selected)! : first
  /** `centre`: a row brought from elsewhere lands a third of the way down, with what comes before and after it in view */
  const reveal = useCallback((i: number, centre = false) => {
    const s = scroller.current, b = body.current
    if (!s || !b) return
    if (phone) {
      // The list scrolls with the page, between the bar at the top and the details sheet (or the tab bar) at the bottom.
      const y = b.getBoundingClientRect().top + tops[i], floor = window.innerHeight - 64 - (frame.current?.querySelector('aside')?.offsetHeight ?? 0)
      if (y < 72 || y + heights.act > floor - 8) window.scrollBy({ top: y - Math.max(72, floor / 3) })
      return
    }
    const head = b.offsetTop, y = tops[i] + head
    const out = y < s.scrollTop + head || tops[i + 1] + head > s.scrollTop + s.clientHeight - (centre ? heights.act * 2 : 0)
    if (centre && out) s.scrollTop = Math.max(0, tops[i] - (s.clientHeight - head) / 3)
    else if (y < s.scrollTop + head) s.scrollTop = Math.max(0, y - head)
    else if (tops[i + 1] + head > s.scrollTop + s.clientHeight) s.scrollTop = tops[i + 1] + head - s.clientHeight
  }, [phone, tops, heights.act])
  // The sheet opens over the list on a phone, after the row was asked for: clear it once it is there.
  const chosenAt = selected != null ? index.get(selected) : undefined
  useEffect(() => { if (phone && hasDetail && chosenAt != null) reveal(chosenAt, true) }, [phone, hasDetail, selected]) // eslint-disable-line
  /** The keyboard goes to a row now when it is drawn, else once scrolling has drawn it. */
  const take = useCallback((key: string) => {
    const el = body.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`)
    wantFocus.current = !el
    el?.focus({ preventScroll: true })
  }, [])
  useImperativeHandle(ref, () => ({
    show: (key, focus) => { const i = index.get(key); if (i == null) return; setCursor(key); reveal(i, true); if (focus) take(key) },
    focus: () => { const r = rows[cur]; if (!r) return false; setCursor(r.key); reveal(cur); take(r.key); return true },
  }), [index, reveal, rows, cur, take])
  useEffect(() => {
    if (!wantFocus.current || cursor == null) return
    const el = body.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(cursor)}"]`)
    if (el) { wantFocus.current = false; el.focus({ preventScroll: true }) }
  })
  const move = (i: number) => { const r = rows[Math.max(0, Math.min(rows.length - 1, i))]; if (r) { wantFocus.current = true; setCursor(r.key); reveal(index.get(r.key)!) } }
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!(e.target as HTMLElement).dataset.row || e.altKey || e.ctrlKey || e.metaKey) return
    const r = rows[cur]
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 600) / heights.act) - 2)
    const go: Record<string, () => void> = {
      ArrowDown: () => move(cur + 1), ArrowUp: () => move(cur - 1), PageDown: () => move(cur + page), PageUp: () => move(cur - page), Home: () => move(0), End: () => move(rows.length - 1),
      ArrowRight: () => { if (r?.kind === 'group' && !r.open) p.onToggle(r.key); else move(cur + 1) },
      ArrowLeft: () => {
        if (r?.kind === 'group' && r.open) { p.onToggle(r.key); return }
        // From an activity or a closed group to the group it is in.
        const d = r?.kind === 'group' ? r.group.depth : r?.depth ?? 0
        for (let i = cur - 1; i >= 0; i--) { const x = rows[i]; if (x.kind === 'group' && x.group.depth < d) { move(i); return } }
      },
    }
    if (go[e.key]) { e.preventDefault(); go[e.key]() }
  }

  /* ── Zoom keeps the open activity, else the data date, on screen ── */
  const anchor = useRef<number | null>(null)
  const chosen = selected != null ? rows[index.get(selected) ?? -1] : undefined
  const chosenStart = chosen?.kind === 'act' ? startOf(chosen.a) : null
  anchor.current = chosenStart ? at(chosenStart) : p.dataDate ? at(p.dataDate) : null
  useLayoutEffect(() => {
    const s = scroller.current
    if (!s || phone) return
    s.scrollLeft = zoom === 1 || anchor.current == null ? 0 : Math.max(0, px(anchor.current) - cols.chart / 3)
    // Only a new scale moves the chart; opening an activity must not.
  }, [chart, span]) // eslint-disable-line

  const shown = rows.slice(first, last).map((r, k) => ({ r, i: first + k }))
  // The row with the keyboard on it stays in the page while it is scrolled away, or the focus would be lost.
  if (cursor != null && index.has(cursor)) { const i = index.get(cursor)!; if (i < first || i >= last) shown.push({ r: rows[i], i }) }
  const total = tops[rows.length]
  // The ID column already sets activities apart from their group, and a narrow table needs the width for the dates and float: little indent.
  const step = phone ? 8 : cols.id ? 14 : 10, indent = cols.id && !phone ? 6 : 4
  const table = phone ? size?.width ?? 360 : cols.table

  const bar = (a: GanttActivity) => {
    const s = startOf(a), f = finishOf(a)
    if (!s || !span) return null
    const x = px(at(s)), end = f ? px(at(f) + DAY) : x
    return { x, w: Math.max(3, end - x), out: end < 0 || x > chart }
  }
  // A function, not a component: a component made here would be a new one on every render, and the button would lose the focus.
  const head = (k: SortKey, label: string, title: string, width?: number, right?: boolean, pad?: boolean) => {
    const on = p.sort?.key === k
    const Icon = p.sort?.desc ? ArrowDown : ArrowUp
    return (
      <button key={k} type="button" data-compact onClick={() => p.onSort(k)} title={`Sort by ${title.toLowerCase()}`}
        style={width ? { width } : undefined} className={`flex h-full flex-shrink-0 items-center gap-0.5 hover:text-ink ${width ? '' : 'min-w-0 flex-1'} ${right ? 'justify-end' : ''} ${pad ? 'pl-2' : ''} ${on ? 'text-ink' : ''}`}>
        <span className="truncate">{label}</span><span className="sr-only">{`. ${on ? `Sorted by ${title.toLowerCase()}, ${p.sort!.desc ? 'high to low' : 'low to high'}` : `Sort by ${title.toLowerCase()}`}`}</span>{on && <Icon size={12} aria-hidden="true" className="flex-shrink-0" />}
      </button>
    )
  }

  return (
    <div ref={frame} className="[print-color-adjust:exact] [-webkit-print-color-adjust:exact] flex flex-col overflow-hidden rounded-2xl border border-warm-200 bg-white print:!max-h-none max-md:overflow-visible" style={size && !phone && !printing ? { maxHeight: size.max } : undefined}>
      <div ref={scroller} role="group" aria-label="Activities. Arrow keys move between rows, right and left open and close a group." onKeyDown={onKeyDown} className="min-h-0 md:overflow-auto print:!overflow-visible">
        <div className="relative" style={{ width: phone ? '100%' : table + chart }}>
          {/* Heading and time ruler, always in view */}
          <div className="sticky top-0 z-20 flex h-14 border-b border-warm-200 bg-warm-100 text-caption font-semibold text-warm-600 max-md:static max-md:h-10">
            <div className="sticky left-0 z-20 flex flex-shrink-0 items-center gap-1 self-stretch border-r border-warm-200 bg-warm-100 px-3 max-md:border-0" style={{ width: table }}>
              {phone ? <span>{p.heading}</span> : <>
                {cols.id && head('id', 'ID', 'Activity ID', ID_WIDTH - 4)}
                {head('name', p.heading, 'Activity name')}
                {cols.shown.map(c => { const col = COLUMN.get(c)!; return head(c, col.label, col.full, col.width - 4, col.right, col.pad) })}
              </>}
            </div>
            {!phone && (
              <div className="relative overflow-hidden tabular-nums" style={{ width: chart }}>
                {ruler.map((x, i) => (
                  <span key={x.t} className={`absolute top-2 whitespace-nowrap pl-1.5 leading-4 ${x.lead ? '' : 'border-l border-warm-300'}`} style={{ left: px(x.t) }}>{/^Q\d \d{4}$/.test(x.label) ? (i > 0 && !x.label.startsWith('Q1') ? x.label.slice(0, 2) : x.label.replace(/ 20(\d\d)$/, ' ’$1')) : x.label}</span>
                ))}
                {dd != null && (
                  // Centred on its line, and pushed in from either edge so the date is never cut.
                  <span className="absolute bottom-1 whitespace-nowrap rounded-full bg-accent-600 px-2 py-px text-caption font-semibold text-white" style={{ left: `clamp(2px, ${dd - 68}px, ${Math.max(2, chart - 140)}px)` }}>Data date {fmtDate(p.dataDate)}</span>
                )}
              </div>
            )}
          </div>

          <div ref={body} className={`relative ${hasDetail ? 'max-md:mb-[50vh]' : ''}`} style={{ height: total }}>
            {!phone && (
              <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 overflow-hidden" style={{ left: table, width: chart }}>
                {perDay >= 14 && span && Array.from({ length: Math.min(400, Math.round((span.hi - span.lo) / DAY)) }, (_, i) => span.lo + i * DAY).map(t => {
                  const wd = new Date(t).getUTCDay()
                  return <i key={t} className={`absolute inset-y-0 border-l border-warm-200/60 ${wd === 0 || wd === 6 ? 'bg-warm-100' : ''}`} style={{ left: px(t), width: perDay }} />
                })}
                {ruler.filter(x => !x.lead).map(x => <i key={x.t} className="absolute inset-y-0 w-px bg-warm-200" style={{ left: px(x.t) }} />)}
                {dd != null && <span className="absolute inset-y-0 w-0.5 bg-accent-600/70" style={{ left: dd }} />}
              </div>
            )}
            {shown.map(({ r, i }) => {
              const tab = i === cur ? 0 : -1, style = { top: tops[i], height: tops[i + 1] - tops[i] }
              const focus = () => setCursor(r.key)
              if (r.kind === 'group') {
                const g = r.group
                return (
                  <button key={r.key} type="button" data-compact data-row={r.key} tabIndex={tab} aria-expanded={r.open} onFocus={focus} onClick={() => p.onToggle(r.key)} style={style}
                    className="group absolute inset-x-0 flex items-center border-b border-warm-200 text-left focus-visible:outline-offset-[-2px]">
                    <span className="sticky left-0 z-10 flex min-w-0 flex-shrink-0 items-center gap-1 self-stretch border-warm-200 bg-warm-50 px-3 group-hover:bg-warm-100 md:border-r" style={{ width: table }}>
                      <span className="flex min-w-0 flex-1 items-center gap-1.5" style={{ paddingLeft: Math.min(g.depth, 6) * step }}>
                        <ChevronRight size={14} aria-hidden="true" className={`flex-shrink-0 text-warm-600 transition-transform ${r.open ? 'rotate-90' : ''}`} />
                        <span className="min-w-0">
                          <span className="block truncate text-body font-semibold text-ink" title={g.code && g.code !== g.name ? `${g.code} ${g.name}` : g.name}>{g.name}{cols.id && !phone && <span className="font-normal text-warm-600"> {countOf(g)}</span>}</span>
                          {(phone || !cols.id) && <span className="block truncate text-caption text-warm-600">{countOf(g)} · {g.pct}% done{g.critical ? ` · ${g.critical.toLocaleString()} critical` : ''}</span>}
                        </span>
                      </span>
                      {!phone && cols.shown.map(c => <span key={c} className={`flex-shrink-0 truncate text-caption font-semibold tabular-nums text-ink ${COLUMN.get(c)!.right ? 'text-right' : ''}`} style={{ width: COLUMN.get(c)!.width - 4 }}>{c === 'start' ? (g.start ? fmtDate(g.start) : '') : c === 'finish' ? (g.finish ? fmtDate(g.finish) : '') : c === 'pct' ? `${g.pct}%` : ''}</span>)}
                      <span className="sr-only">{`, level ${g.depth + 1}${g.start && g.finish ? `, ${fmtDate(g.start)} to ${fmtDate(g.finish)}` : ''}, ${g.pct}% done${g.critical ? `, ${g.critical.toLocaleString()} critical` : ''}`}</span>
                    </span>
                    {!phone && <span aria-hidden="true" className="relative h-full overflow-hidden bg-warm-50/50" style={{ width: chart }}>
                      {g.start && g.finish && span && (() => { const x = px(at(g.start)), w = Math.max(3, px(at(g.finish) + DAY) - x), cut = groupCut(g, p.dataDate); return (
                        <span className="absolute top-1/2 h-2 -translate-y-1/2 overflow-hidden rounded-full bg-bar-todo/30" style={{ left: x, width: w }}>{cut != null && <span className="block h-full bg-bar-done" style={{ width: g.allDone ? w : px(cut) - x }} />}</span>
                      ) })()}
                    </span>}
                  </button>
                )
              }
              const a = r.a, prog = progressOf(a), on = selected === a.id, ms = isMilestone(a), b = phone ? null : bar(a), mark = p.marks.get(a.id)
              // Done is blue whatever it was; what remains is red on the critical path and green off it.
              const color = prog === 'complete' ? 'bg-bar-done' : a.isCritical ? 'bg-bar-critical' : 'bg-bar-todo'
              const s = startOf(a), f = finishOf(a)
              return (
                <button key={r.key} type="button" data-compact data-row={r.key} tabIndex={tab} aria-pressed={on} onFocus={focus} onClick={() => p.onSelect(a.id)} style={style}
                  className={`group absolute inset-x-0 flex items-center border-b border-warm-100 text-left focus-visible:outline-offset-[-2px] ${on ? 'bg-accent-100' : 'hover:bg-warm-50'}`}>
                  <span className={`sticky left-0 z-10 flex min-w-0 flex-shrink-0 items-center gap-1 self-stretch border-warm-200 px-3 md:border-r ${on ? 'bg-accent-100' : 'bg-white group-hover:bg-warm-50'}`} style={{ width: table }}>
                    {cols.id && !phone && <span className="flex-shrink-0 truncate text-caption tabular-nums text-warm-600" title={a.activityId} style={{ width: ID_WIDTH - 4 }}>{a.activityId}</span>}
                    <span className={`min-w-0 flex-1 ${cols.id && !phone ? 'pr-1.5' : ''}`} style={{ paddingLeft: Math.min(r.depth, 6) * indent }}>
                      <span className="block truncate text-body text-ink" title={a.name}>{mark && <span className="mr-1.5 inline-block rounded bg-accent-600 px-1 align-[1px] text-caption font-semibold text-white">{mark.changed ? 'Changed' : `${mark.days! > 0 ? '+' : ''}${mark.days}d`}</span>}{!phone && !cols.id && <span className="text-caption tabular-nums text-warm-600">{a.activityId} </span>}{a.name}</span>
                      {(phone || !cols.id) && <RowMeta id={phone ? a.activityId : null} dot={color} dates={s ? `${fmtDate(s)}${f && !ms ? ` to ${fmtDate(f)}` : ''}` : ''} float={prog !== 'complete' ? a.totalFloat : null} />}
                      {/* The bar's meaning in words, so its length and color are not the only signal */}
                      <span className="sr-only">{`, ${s ? `${ms ? 'on' : 'from'} ${fmtDate(s)}` : 'no dates'}${s && f && !ms ? ` to ${fmtDate(f)}` : ''}${prog === 'complete' ? ', complete' : a.isCritical ? ', critical' : ''}`}</span>
                    </span>
                    {!phone && cols.shown.map(c => { const col = COLUMN.get(c)!; const late = (c === 'float' && (a.totalFloat ?? 0) < 0 && prog !== 'complete'); return <span key={c} aria-hidden="true" className={`flex-shrink-0 truncate text-caption tabular-nums ${col.pad ? 'pl-2' : ''} ${late ? 'font-semibold text-status-at-risk' : 'text-warm-700'} ${col.right ? 'text-right' : ''}`} style={{ width: col.width - 4 }}>{col.text(a, p.calendar)}</span> })}
                  </span>
                  {!phone && <span aria-hidden="true" className="relative h-full overflow-hidden" style={{ width: chart }}>
                    {!ms && a.baselineStart && a.baselineFinish && span && <span className="absolute bottom-[4px] h-[3px] rounded-full bg-warm-400" style={{ left: px(at(a.baselineStart)), width: Math.max(3, px(at(a.baselineFinish) + DAY) - px(at(a.baselineStart))) }} />}
                    {b && !b.out && (ms
                      ? <span className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rotate-45 ${color}`} style={{ left: b.x }} />
                      : <span className="absolute top-1/2 h-3 -translate-y-1/2 overflow-hidden rounded-full" style={{ left: b.x, width: b.w }}>
                          {/* Done up to the data date, then what remains from the day it can go on; a thin line where the work waits. */}
                          {(() => { const k = barParts(a, p.dataDate)!, cut = px(k.cut) - b.x, rest = px(k.rest) - b.x; return prog !== 'in_progress' ? <span className={`block h-full ${color}`} /> : <>
                            {cut > 0 && <span className="absolute inset-y-0 left-0 bg-bar-done" style={{ width: cut }} />}
                            {rest > cut && <span data-wait className={`absolute top-1/2 h-0.5 -translate-y-1/2 ${color}`} style={{ left: cut, width: rest - cut }} />}
                            {k.end > k.rest && <span className={`absolute inset-y-0 right-0 ${color}`} style={{ left: rest }} />}
                          </> })()}
                        </span>)}
                  </span>}
                </button>
              )
            })}
            {!phone && p.links.length > 0 && <Connectors links={p.links} index={index} rows={rows} tops={tops} from={first} to={last} left={table} width={chart} height={total} bar={bar} />}
          </div>
          {rows.length === 0 && <p className="sticky left-0 px-4 py-10 text-center text-body text-warm-600" style={{ width: size?.width }}>{p.empty}</p>}
        </div>
      </div>
      {p.detail}
    </div>
  )
})

/** Relationship lines between the bars on screen. Driving links are solid red, the others thin grey. */
function Connectors({ links, index, rows, tops, from, to, left, width, height, bar }: {
  links: GanttLink[]; index: ReadonlyMap<string, number>; rows: Row[]; tops: Float64Array; from: number; to: number; left: number; width: number; height: number
  bar: (a: GanttActivity) => { x: number; w: number; out: boolean } | null
}) {
  const paths = links.map((l, k) => {
    const i = index.get(l.predecessorId), j = index.get(l.successorId)
    if (i == null || j == null || (Math.max(i, j) < from) || (Math.min(i, j) > to)) return null
    const a = rows[i], b = rows[j]
    if (a.kind !== 'act' || b.kind !== 'act') return null
    const p = bar(a.a), s = bar(b.a)
    if (!p || !s) return null
    const mid = (n: number) => (tops[n] + tops[n + 1]) / 2
    // A milestone is a point: its line leaves and arrives at the edge of the diamond.
    const px = isMilestone(a.a) ? { s: p.x - 7, f: p.x + 7 } : { s: p.x, f: p.x + p.w }, sx = isMilestone(b.a) ? { s: s.x - 7, f: s.x + 7 } : { s: s.x, f: s.x + s.w }
    const x1 = l.type === 'FS' || l.type === 'FF' ? px.f : px.s, x2 = l.type === 'FS' || l.type === 'SS' ? sx.s : sx.f
    const y1 = mid(i), y2 = mid(j), out = l.type === 'FS' || l.type === 'FF' ? 8 : -8, into = l.type === 'FS' || l.type === 'SS' ? -8 : 8
    const straight = out > 0 && into < 0 ? x2 - x1 >= 16 : false
    const y = y2 > y1 ? tops[j] : tops[j + 1]
    const d = straight ? `M${x1} ${y1}H${x2 - 8}V${y2}H${x2}` : `M${x1} ${y1}h${out}V${y}H${x2 + into}V${y2}H${x2}`
    const tip = into < 0 ? `M${x2} ${y2}l-5 -3.5v7z` : `M${x2} ${y2}l5 -3.5v7z`
    return <g key={k} className={l.driving ? 'stroke-bar-critical' : 'stroke-warm-400'}><path d={d} fill="none" strokeWidth={l.driving ? 1.5 : 1} strokeDasharray={l.driving ? undefined : '3 3'} /><path d={tip} stroke="none" className={l.driving ? 'fill-bar-critical' : 'fill-warm-400'} /></g>
  })
  return <svg aria-hidden="true" data-connectors className="pointer-events-none absolute top-0 z-[5]" style={{ left }} width={width} height={height}>{paths}</svg>
}
