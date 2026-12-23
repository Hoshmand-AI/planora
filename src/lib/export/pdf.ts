// PDF schedule report: a summary page (key dates, quality, assumptions) followed by a P6-style
// Gantt layout on 11×17 landscape pages — WBS bands, activity table, month timescale, bars in the
// app's three colours (blue done, green remaining, red critical), the data-date line and baseline
// bars. Used for plans built in RunF9 and for uploaded schedules, whole or filtered.
// Uses pdf-lib's standard fonts, so no font files are needed (works air-gapped).

import type { SraResult } from '@/lib/planning/sra'
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import type { GeneratedSchedule } from '@/lib/planning/types'
import { findingsFor, headlineForecast, type Evaluation } from '@/lib/planning/evaluation'
import { buildWbs } from './wbs'
import { fmtDate, fmtDates } from '@/lib/format'
import type { ExportMarking } from './markings'
import { criticalText, num2 } from '@/lib/figures'
import { LEFT_OUT, leavesOut, toWinAnsi } from './latin'

const W = 1224, H = 792 // 17 × 11 in
const M = 28
const NAVY = rgb(0.059, 0.129, 0.251)
const GREY = rgb(0.42, 0.39, 0.35)
const LINE = rgb(0.85, 0.85, 0.85)
// The app's bar colours (tailwind.config.js `bar`): critical, to do, done.
const CRIT = rgb(0.784, 0.118, 0.118)
const NONCRIT = rgb(0.071, 0.639, 0.498)
const DONE = rgb(0.169, 0.388, 0.757)
const BASE = rgb(0.45, 0.45, 0.45)
const DATA_DATE = rgb(0.169, 0.388, 0.757)
const WBS_FILL = [rgb(1, 0.9, 0.6), rgb(0.776, 0.878, 0.706), rgb(0.741, 0.843, 0.933)]

/** Text the standard PDF fonts can show, with arrows and signs as close ASCII. */
export function pdfSafe(text: string): string {
  return toWinAnsi(text
    .replace(/[≥]/g, '>=').replace(/[≤]/g, '<=').replace(/[≠]/g, '<>').replace(/[→]/g, '->').replace(/[←]/g, '<-').replace(/[↔]/g, '<->').replace(/[✓✔]/g, 'v').replace(/[✗✘]/g, 'x')
    .replace(/[◆◇■□▪●○]/g, '*').replace(/⚠/g, '!'))
}

function fit(text: string, font: PDFFont, size: number, max: number): string {
  let s = pdfSafe(text)
  if (font.widthOfTextAtSize(s, size) <= max) return s
  while (s.length > 1 && font.widthOfTextAtSize(s + '…', size) > max) s = s.slice(0, -1)
  return s + '…'
}

/** A WBS code cut from its start, so that the levels that tell it from its neighbors stay readable: "…L1.D0.D3". */
function fitEnd(text: string, font: PDFFont, size: number, max: number): string {
  let s = pdfSafe(text)
  if (font.widthOfTextAtSize(s, size) <= max) return s
  while (s.length > 1 && font.widthOfTextAtSize('…' + s, size) > max) s = s.slice(1)
  return '…' + s
}

function wrap(text: string, font: PDFFont, size: number, max: number): string[] {
  const words = pdfSafe(text).split(/\s+/)
  const out: string[] = []
  let line = ''
  for (const w of words) {
    const next = line ? `${line} ${w}` : w
    if (font.widthOfTextAtSize(next, size) > max && line) { out.push(line); line = w } else line = next
  }
  if (line) out.push(line)
  return out
}

export type GanttFilter = 'all' | 'critical' | 'lookahead'
export const GANTT_FILTERS: Record<GanttFilter, string> = { all: 'All activities', critical: 'Critical activities', lookahead: '3-week look-ahead' }
const LOOKAHEAD_DAYS = 21
const isDone = (a: GeneratedSchedule['activities'][number]) => !!a.actualFinish || a.status === 'complete'
const addDays = (iso: string, n: number) => new Date(Date.parse(iso.slice(0, 10) + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10)

/** The schedule with only the activities a filter keeps: open critical work (by the schedule's own rule), or work under way or starting within three weeks of the data date. */
export function filterForGantt(s: GeneratedSchedule, filter: GanttFilter): GeneratedSchedule {
  if (filter === 'all') return s
  const t = s.cpm?.times ?? {}
  const from = s.dataDate ?? s.projectStart, to = addDays(from, LOOKAHEAD_DAYS)
  const keep = (a: GeneratedSchedule['activities'][number]) => !isDone(a) && (filter === 'critical' ? (s.options?.criticalRule ? !!t[a.id]?.critical : (t[a.id]?.totalFloat ?? 1) <= 0) : !!a.actualStart || (!!t[a.id] && t[a.id].earlyStart <= to))
  return { ...s, activities: s.activities.filter(keep) }
}

export interface GanttOptions {
  preparedBy?: string; sra?: SraResult; marking?: ExportMarking | null; filter?: GanttFilter
  /** Draw each activity's baseline as a thin bar under its own (needs baselineStart / baselineFinish) */
  baseline?: string | null
  /** Figures for the summary page of an uploaded schedule, in place of the plan's quality grade */
  facts?: [string, string][]
}

export async function exportPdf(full: GeneratedSchedule, projectName: string, ev: Evaluation | null, opts: GanttOptions = {}): Promise<Uint8Array> {
  const filter = opts.filter ?? 'all'
  const s = filterForGantt(full, filter)
  const dataDate = s.dataDate ?? null
  const mk = opts.marking ?? null
  const doc = await PDFDocument.create()
  doc.setTitle(`${projectName} — Schedule`)
  doc.setProducer('RunF9')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const t = s.cpm?.times || {}
  const finish = s.cpm?.projectFinish || s.projectStart
  const printed = fmtDate(new Date().toISOString())

  const footer = (p: PDFPage, n: number) => {
    if (mk) {
      // CUI banner marking, centered at the top and bottom of every page.
      const bw = bold.widthOfTextAtSize(mk.banner, 10)
      p.drawText(mk.banner, { x: (W - bw) / 2, y: H - 16, size: 10, font: bold, color: rgb(0.48, 0.12, 0.07) })
      p.drawText(mk.banner, { x: (W - bw) / 2, y: 27, size: 10, font: bold, color: rgb(0.48, 0.12, 0.07) })
    }
    p.drawLine({ start: { x: M, y: 24 }, end: { x: W - M, y: 24 }, thickness: 0.5, color: LINE })
    p.drawText(pdfSafe(`${projectName} · ${dataDate ? `Data date ${fmtDate(dataDate)}` : `Start ${fmtDate(s.projectStart)}`} · Printed ${printed} · RunF9`), { x: M, y: 12, size: 7, font, color: GREY })
    p.drawText(`Page ${n}`, { x: W - M - 40, y: 12, size: 7, font, color: GREY })
  }
  let pageNo = 0

  // An uploaded schedule has a short summary: the chart starts under it on the same page.
  let shared: { page: PDFPage; top: number } | null = null

  /* ── Summary page ── */
  {
    const p = doc.addPage([W, H]); pageNo++
    let y = H - M - 10
    p.drawText(fit(projectName, bold, 22, W - 2 * M - (mk ? 330 : 0)), { x: M, y, size: 22, font: bold, color: NAVY })
    if (mk) {
      // Designation indicator block, top right of the first page.
      mk.designation.forEach((l, i) => p.drawText(fit(l, i === 0 ? bold : font, 7.5, 320), { x: W - M - 320, y: y + 12 - i * 10, size: 7.5, font: i === 0 ? bold : font, color: rgb(0.29, 0.27, 0.24) }))
    }
    y -= 20
    p.drawText(pdfSafe(`Schedule report · prepared ${printed}${opts.preparedBy ? ' by ' + opts.preparedBy : ''}`), { x: M, y, size: 10, font, color: GREY }); y -= 30
    // One forecast: Monte Carlo when available, otherwise the rule-based estimate, labeled as such.
    const fc = headlineForecast(ev?.forecast, opts.sra)
    const stats: [string, string][] = opts.facts ?? [
      ['Start (NTP)', fmtDate(s.projectStart)], ['Deterministic finish', fmtDate(finish)],
      [`P50 / P80 (${fc?.label ?? 'forecast'})`, fc ? `${fmtDate(fc.p50)} / ${fmtDate(fc.p80)}` : '—'],
      ['Activities', `${full.activities.length} (${full.activities.filter(a => t[a.id]?.critical).length} critical)`],
      ['Quality', ev ? `${ev.grade} (${ev.score}/100) · DCMA ${ev.dcma.passed}/${ev.dcma.applicable}` : '—'],
    ]
    const colW = (W - 2 * M) / stats.length
    stats.forEach(([k, v], i) => {
      const x = M + i * colW
      p.drawRectangle({ x, y: y - 44, width: colW - 8, height: 50, color: rgb(0.973, 0.965, 0.953), borderColor: LINE, borderWidth: 0.5 })
      p.drawText(fit(k, bold, 7, colW - 20), { x: x + 8, y: y - 8, size: 7, font: bold, color: GREY })
      p.drawText(fit(v, bold, 13, colW - 24), { x: x + 8, y: y - 30, size: 13, font: bold, color: NAVY })
    })
    y -= 72
    const section = (title: string, items: string[], maxLines: number) => {
      if (!items.length) return
      p.drawText(title, { x: M, y, size: 11, font: bold, color: NAVY }); y -= 16
      let used = 0
      outer: for (const it of items) {
        for (const [i, l] of wrap(fmtDates(it), font, 9, W - 2 * M - 14).entries()) {
          if (used >= maxLines || y < 60) {
            p.drawText(pdfSafe(`… ${items.length} items in total — see the Basis of Schedule for the full list.`), { x: M + 12, y, size: 8, font, color: GREY })
            y -= 12
            break outer
          }
          p.drawText(i === 0 ? '•' : ' ', { x: M, y, size: 9, font, color: GREY })
          p.drawText(l, { x: M + 12, y, size: 9, font, color: rgb(0.29, 0.27, 0.24) })
          y -= 12; used++
        }
      }
      y -= 12
    }
    if (ev) section('Findings', findingsFor(ev, opts.sra), 14)
    section('Assumptions and open items', s.assumptions.filter(a => a.kind !== 'inferred').map(a => `${a.text}${a.bufferDays ? ` (+${a.bufferDays} work days)` : ''}`), 18)
    const names = [projectName, ...s.activities.flatMap(a => [a.name, a.wbs ?? '']), ...(s.sourceWbs?.nodes ?? []).map(n => n.name)].join(' ')
    section('Notes', [...(leavesOut(names, pdfSafe(names)) ? [LEFT_OUT] : []), ...(s.notes || [])], 10)
    if (opts.facts) shared = { page: p, top: y - 44 }
    else footer(p, pageNo)
  }

  /* ── Gantt pages ── */
  const { root, rows } = buildWbs(s, projectName)
  const COLS = [{ k: 'ID', w: 62 }, { k: 'Activity Name', w: 250 }, { k: 'Dur', w: 30 }, { k: 'Start', w: 58 }, { k: 'Finish', w: 58 }, { k: 'TF', w: 28 }]
  // A band's code runs on past the ID column, and its name follows it, so neither is cut to the column's width. A project ID
  // that is long itself (P6 allows 40 characters; other files have their name there) is left out of all the bands.
  const nameEnd = M + COLS[0].w + COLS[1].w - 5, codeMax = (nameEnd - M) * 0.6
  const codeWidth = (text: string) => bold.widthOfTextAtSize(pdfSafe(text), 6.8)
  const withProject = codeWidth(root) <= COLS[0].w && rows.every(r => r.kind !== 'wbs' || codeWidth(r.code) <= codeMax)
  const tableW = COLS.reduce((a, c) => a + c.w, 0)
  const gx0 = M + tableW + 6, gx1 = W - M
  const showBaseline = opts.baseline ? s.activities.some(a => a.baselineStart && a.baselineFinish) : false
  // The time scale covers every bar drawn; the look-ahead shows its own weeks and clips what runs past them.
  const barStart = (a: GeneratedSchedule['activities'][number]) => (a.actualStart || t[a.id]?.earlyStart || null)?.slice(0, 10) ?? null
  const barFinish = (a: GeneratedSchedule['activities'][number]) => (a.actualFinish || t[a.id]?.earlyFinish || null)?.slice(0, 10) ?? null
  const days = s.activities.flatMap(a => [barStart(a), barFinish(a), ...(showBaseline ? [a.baselineStart?.slice(0, 10), a.baselineFinish?.slice(0, 10)] : [])]).filter((x): x is string => !!x).sort()
  const scaleStart = filter === 'lookahead' ? addDays(dataDate ?? s.projectStart, -7) : [days[0] ?? s.projectStart, ...(dataDate ? [dataDate] : [])].sort()[0]
  const scaleEnd = filter === 'lookahead' ? addDays(dataDate ?? s.projectStart, LOOKAHEAD_DAYS + 14) : days[days.length - 1] ?? finish
  const d0 = Date.parse(scaleStart + 'T00:00:00Z')
  const d1 = Date.parse(scaleEnd + 'T00:00:00Z') + 86_400_000
  const span = Math.max(1, d1 - d0)
  const xOf = (iso: string, end = false) => Math.min(gx1, Math.max(gx0, gx0 + ((Date.parse(iso.slice(0, 10) + 'T00:00:00Z') + (end ? 86_400_000 : 0) - d0) / span) * (gx1 - gx0)))
  const ROW = 11
  const fullTop = H - M - 44
  let top = fullTop

  const pageHeader = (p: PDFPage) => {
    const under = top !== fullTop
    if (!under) p.drawText(fit(projectName, bold, 12, 500), { x: M, y: H - M - 6, size: 12, font: bold, color: NAVY })
    p.drawText(pdfSafe(`${GANTT_FILTERS[filter]}${filter === 'critical' ? ` (${criticalText(s.options)})` : ''} · ${fmtDate(scaleStart)} – ${fmtDate(scaleEnd)}${showBaseline ? ` · ${opts.baseline}` : ''}`), { x: under ? M : M + 510, y: under ? top + 33 : H - M - 6, size: 8, font, color: GREY })
    // Column header band
    p.drawRectangle({ x: M, y: top, width: W - 2 * M, height: 26, color: NAVY })
    let x = M
    for (const c of COLS) { p.drawText(c.k, { x: x + 3, y: top + 9, size: 7.5, font: bold, color: rgb(1, 1, 1) }); x += c.w }
    // Two-tier timescale like P6: years on top, months (or quarters on long projects) below.
    const months = (d1 - d0) / (30.4 * 86_400_000)
    const step = months > 40 ? 3 : 1
    const xAt = (ms: number) => gx0 + ((Math.max(ms, d0) - d0) / span) * (gx1 - gx0)
    const mid = top + 13
    p.drawLine({ start: { x: gx0, y: mid }, end: { x: gx1, y: mid }, thickness: 0.4, color: rgb(0.45, 0.52, 0.64) })
    const firstYear = new Date(d0).getUTCFullYear(), lastYear = new Date(d1).getUTCFullYear()
    for (let yr = firstYear; yr <= lastYear; yr++) {
      const x1 = xAt(Date.UTC(yr, 0, 1)), x2 = Math.min(gx1, xAt(Date.UTC(yr + 1, 0, 1)))
      p.drawLine({ start: { x: x1, y: mid }, end: { x: x1, y: top + 26 }, thickness: 0.4, color: rgb(0.45, 0.52, 0.64) })
      if (x2 - x1 > 22) p.drawText(String(yr), { x: x1 + 3, y: mid + 4, size: 7, font: bold, color: rgb(1, 1, 1) })
    }
    // Short schedules get weeks (the Monday each starts on) instead of months.
    if (months < 4) {
      const day = new Date(d0).getUTCDay()
      for (let w = d0 - ((day + 6) % 7) * 86_400_000; w < d1; w += 7 * 86_400_000) {
        const x1 = xAt(w), x2 = Math.min(gx1, xAt(w + 7 * 86_400_000))
        p.drawLine({ start: { x: x1, y: top }, end: { x: x1, y: mid }, thickness: 0.3, color: rgb(0.45, 0.52, 0.64) })
        const label = fmtDate(new Date(w).toISOString().slice(0, 10)).slice(0, 5)
        if (x2 - x1 > 20) p.drawText(label, { x: x1 + 3, y: top + 4, size: 6, font, color: rgb(1, 1, 1) })
      }
      return
    }
    const first = new Date(d0)
    let m = Date.UTC(first.getUTCFullYear(), Math.floor(first.getUTCMonth() / step) * step, 1)
    while (m < d1) {
      const d = new Date(m)
      const nd = new Date(m); nd.setUTCMonth(nd.getUTCMonth() + step)
      const x1 = xAt(m), x2 = Math.min(gx1, xAt(nd.getTime()))
      p.drawLine({ start: { x: x1, y: top }, end: { x: x1, y: mid }, thickness: 0.3, color: rgb(0.45, 0.52, 0.64) })
      const label = step === 1 ? d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' }) : `Q${Math.floor(d.getUTCMonth() / 3) + 1}`
      const lw = font.widthOfTextAtSize(label, 6)
      if (x2 - x1 > lw + 3) p.drawText(label, { x: x1 + (x2 - x1 - lw) / 2, y: top + 4, size: 6, font, color: rgb(1, 1, 1) })
      m = nd.getTime()
    }
  }

  let p: PDFPage | null = null
  let y = 0
  /** The data date as a dashed line down the chart, labelled at the bottom of the header. */
  const closePage = (pg: PDFPage, bottom: number) => {
    if (dataDate && Date.parse(dataDate) >= d0 && Date.parse(dataDate) <= d1) {
      const x = xOf(dataDate)
      pg.drawLine({ start: { x, y: top }, end: { x, y: bottom }, thickness: 0.9, color: DATA_DATE, dashArray: [3, 2] })
    }
    footer(pg, pageNo)
  }
  const newPage = () => { if (p) closePage(p, y + ROW - 2.5); if (!p && shared) { p = shared.page; top = shared.top } else { p = doc.addPage([W, H]); pageNo++; top = fullTop } pageHeader(p); y = top - ROW }
  newPage()
  for (const r of rows) {
    if (y < (mk ? 44 : 34)) newPage()
    const pg = p as unknown as PDFPage
    const isWbs = r.kind === 'wbs'
    const lvl = r.level
    if (isWbs) pg.drawRectangle({ x: M, y: y - 2.5, width: W - 2 * M, height: ROW, color: WBS_FILL[(lvl - 1) % WBS_FILL.length] })
    const f = isWbs ? bold : font
    const tm = r.times
    const a = r.activity
    const vals = isWbs
      ? [r.code, r.name, '', fmtDate(r.node!.start), fmtDate(r.node!.finish), '']
      : [a!.code, a!.name, a!.type === 'milestone' ? '0' : String(num2(a!.duration)), `${fmtDate(barStart(a!))}${a!.actualStart ? ' A' : ''}`, `${fmtDate(barFinish(a!))}${a!.actualFinish ? ' A' : ''}`, isDone(a!) ? '' : tm ? String(num2(tm.totalFloat)) : '']
    let x = M
    if (isWbs) {
      const code = fitEnd(withProject ? r.code : r.node!.path, f, 6.8, codeMax)
      pg.drawText(code, { x: M + 3, y, size: 6.8, font: f, color: rgb(0.15, 0.15, 0.15) })
      const at = Math.max(M + COLS[0].w + 3 + (lvl - 1) * 8, M + 3 + f.widthOfTextAtSize(code, 6.8) + 8)
      pg.drawText(fit(r.name, f, 6.8, nameEnd - at), { x: at, y, size: 6.8, font: f, color: rgb(0.15, 0.15, 0.15) })
    }
    COLS.forEach((c, i) => {
      if (isWbs && i < 2) { x += c.w; return }
      const indent = i === 1 ? (lvl - 1) * 8 : 0
      const color = !isWbs && tm?.critical && i === 5 ? CRIT : rgb(0.15, 0.15, 0.15)
      pg.drawText(fit(vals[i], f, 6.8, c.w - 5 - indent), { x: x + 3 + indent, y, size: 6.8, font: f, color })
      x += c.w
    })
    // Bars
    const st = isWbs ? r.node!.start : barStart(a!)
    const fi = isWbs ? r.node!.finish : barFinish(a!)
    if (!isWbs && showBaseline && a!.baselineStart && a!.baselineFinish) {
      const bx = xOf(a!.baselineStart), bw = Math.max(1.2, xOf(a!.baselineFinish, true) - bx)
      pg.drawRectangle({ x: bx, y: y - 2, width: bw, height: 1.4, color: BASE })
    }
    if (st && fi && Date.parse(st) <= d1) {
      if (!isWbs && a!.type === 'milestone') {
        const cx = xOf(st, true), cy = y + 2.5
        pg.drawSvgPath(`M ${cx} ${-cy - 4} L ${cx + 4} ${-cy} L ${cx} ${-cy + 4} L ${cx - 4} ${-cy} Z`, { x: 0, y: 0, color: isDone(a!) ? DONE : tm?.critical ? CRIT : NAVY })
      } else {
        const bx = xOf(st), bw = Math.max(1.2, xOf(fi, true) - bx)
        const open = tm?.critical ? CRIT : NONCRIT
        // Work done up to the data date in blue, what remains in green, or red when critical.
        const cut = isWbs || !a!.actualStart ? bx : isDone(a!) || !dataDate ? (isDone(a!) ? bx + bw : bx) : Math.min(bx + bw, Math.max(bx, xOf(dataDate)))
        if (isWbs) pg.drawRectangle({ x: bx, y: y + 0.5, width: bw, height: 3, color: rgb(0.12, 0.12, 0.12) })
        else {
          if (cut > bx) pg.drawRectangle({ x: bx, y: y - 0.2, width: cut - bx, height: 5.7, color: DONE })
          // What remains goes on from the day logic lets it; a thin line where it waits.
          const rest = a!.actualStart && dataDate && !isDone(a!) && tm?.remainingStart ? Math.min(Math.max(cut, xOf(tm.remainingStart)), Math.max(cut, xOf(fi))) : cut
          if (rest > cut) pg.drawRectangle({ x: cut, y: y + 2.25, width: rest - cut, height: 0.8, color: open })
          if (bx + bw > rest) pg.drawRectangle({ x: rest, y: y - 0.2, width: bx + bw - rest, height: 5.7, color: open })
        }
        // The name beside the bar, cut to what is left of the chart.
        if (!isWbs && bx + bw + 60 < gx1) pg.drawText(fit(a!.name, font, 5.5, Math.min(180, gx1 - (bx + bw + 3))), { x: bx + bw + 3, y: y, size: 5.5, font, color: GREY })
      }
    }
    pg.drawLine({ start: { x: M, y: y - 2.5 }, end: { x: W - M, y: y - 2.5 }, thickness: 0.2, color: LINE })
    y -= ROW
  }
  // Legend on the last Gantt page
  const last = p as unknown as PDFPage
  if (!rows.length) last.drawText('No activities to show for this filter.', { x: M, y: top - 20, size: 9, font, color: GREY })
  const ly = Math.max(mk ? 40 : 30, y - 6)
  let lx = M
  const legend = (label: string, color: ReturnType<typeof rgb>, h: number) => {
    last.drawRectangle({ x: lx, y: ly + (5 - h) / 2, width: 14, height: h, color }); last.drawText(label, { x: lx + 18, y: ly, size: 7, font })
    lx += 34 + font.widthOfTextAtSize(label, 7)
  }
  if (s.activities.some(a => a.actualStart)) legend('Work done', DONE, 5)
  legend('Remaining, critical', CRIT, 5); legend('Remaining, not critical', NONCRIT, 5); legend('WBS summary', rgb(0.12, 0.12, 0.12), 3)
  if (showBaseline) legend('Baseline', BASE, 1.4)
  if (dataDate) legend(`Data date ${fmtDate(dataDate)}`, DATA_DATE, 1)
  if (s.activities.some(a => a.actualStart)) last.drawText('A = actual date', { x: lx, y: ly, size: 7, font, color: GREY })
  closePage(last, y + ROW - 2.5)

  return doc.save()
}
