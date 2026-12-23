// The Gantt chart's data: the WBS tree, roll-ups, search, windows, sorting, columns, address and virtual rows.
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { GanttChart } from '@/components/gantt/GanttChart'
import { RowMeta } from '@/components/gantt/RowMeta'
import type { Activity } from '@/lib/db'
import { lookaheadRows } from '@/lib/export/analysis-xlsx'
import { cleanColumns, comparator, COLUMN, days2, finishVariance, layoutColumns, MIN_CHART } from './columns'
import { activitiesByCode, buildGroups, checkCodes, depthOf, flatten, hasRow, inWindow, kindOf, offsets, pathTo, searchTest, visibleRange, wbsPaths, windowOf, type GanttActivity, type Group, type WbsNode, at, barParts, DAY, FILTERS, groupCut, isoOf } from './model'
import { DEFAULT_VIEW, ganttHref, readView, writeView } from './view'

const act = (id: string, o: Partial<GanttActivity> = {}): GanttActivity => ({
  id, activityId: id, name: `Activity ${id}`, duration: 5, remainingDuration: 5, totalFloat: 20, percentComplete: 0, earlyStart: '2026-03-02', earlyFinish: '2026-03-06',
  isCritical: false, status: 'not_started', activityType: 'task', wbs: '', ...o,
})
const compare = comparator(null)
const all = () => true
// A project node over two buildings; Building B is first in the file although its work starts later.
const nodes: WbsNode[] = [
  { id: 'root', code: 'JOB', name: 'Hospital', parentId: null, seq: 0 },
  { id: 'a', code: 'W5', name: 'Building A', parentId: 'root', seq: 2 },
  { id: 'b', code: 'W6', name: 'Building B', parentId: 'root', seq: 1 },
  { id: 'a1', code: 'W7', name: 'Level 1', parentId: 'a', seq: 1 },
  { id: 'a1m', code: 'W10', name: 'MEP Rough-In', parentId: 'a1', seq: 1 },
  { id: 'empty', code: 'W99', name: 'Nothing here', parentId: 'root', seq: 3 },
]
const work = [
  act('A1', { wbsId: 'a', earlyStart: '2026-03-02', earlyFinish: '2026-03-06', duration: 5 }),
  act('A2', { wbsId: 'a1m', earlyStart: '2026-03-09', earlyFinish: '2026-04-03', duration: 20, percentComplete: 50, actualStart: '2026-03-09', isCritical: true, status: 'in_progress' }),
  act('A3', { wbsId: 'a1m', earlyStart: '2026-02-02', earlyFinish: '2026-02-06', actualStart: '2026-02-02', actualFinish: '2026-02-06', percentComplete: 100, status: 'complete' }),
  act('B1', { wbsId: 'b', earlyStart: '2026-05-04', earlyFinish: '2026-05-08' }),
]
const tree = (keep = all as (a: GanttActivity) => boolean) => buildGroups(work, { by: 'wbs', nodes, keep, compare })
const find = (g: readonly Group[], name: string): Group => { for (const x of g) { if (x.name === name) return x; try { return find(x.children, name) } catch { /* next */ } } throw new Error(name) }

describe('WBS tree', () => {
  it('nests in file order, not by date, without the project row and empty nodes', () => {
    const g = tree()
    expect(g.map(x => x.name)).toEqual(['Building B', 'Building A'])
    expect(g[1].children.map(x => x.name)).toEqual(['Level 1'])
    expect(depthOf(g)).toBe(3)
  })
  it('rolls dates and duration-weighted percent up from every level', () => {
    const a = find(tree(), 'Building A')
    // 5 days not started, 20 days half done, 5 days done: (0 + 10 + 5) of 30.
    expect(a).toMatchObject({ start: '2026-02-02', finish: '2026-04-03', pct: 50, total: 3, critical: 1, allDone: false })
    expect(find(tree(), 'Level 1')).toMatchObject({ start: '2026-02-02', finish: '2026-04-03', pct: 60, total: 2 })
  })
  it('a filter hides rows, never changes a roll-up', () => {
    const a = find(tree(x => x.isCritical), 'Building A')
    expect(a).toMatchObject({ shown: 1, total: 3, start: '2026-02-02', pct: 50 })
    expect(tree(x => x.isCritical).map(x => x.name)).toEqual(['Building A'])
  })
  it('never says 100% while something is open', () => {
    const g = buildGroups([act('1', { duration: 999, actualStart: '2026-01-01', actualFinish: '2026-02-01' }), act('2', { duration: 1 })].map(a => ({ ...a, wbs: 'X' })), { by: 'wbs', nodes: [], keep: all, compare })
    expect(g[0].pct).toBe(99)
  })
  it('opens to a level, and finds the groups an activity sits in', () => {
    const g = tree()
    expect(flatten(g, x => x.depth < 1).map(r => (r.kind === 'group' ? r.group.name : r.a.id))).toEqual(['Building B', 'B1', 'Building A', 'A1', 'Level 1'])
    expect(pathTo(g, 'A2')).toEqual(['wbs:a', 'wbs:a1', 'wbs:a1m'])
  })
  it('survives a missing parent, a cycle and an activity outside the tree', () => {
    const odd: WbsNode[] = [{ id: 'x', code: 'X', name: 'Orphan', parentId: 'gone' }, { id: 'p', code: 'P', name: 'P', parentId: 'q' }, { id: 'q', code: 'Q', name: 'Q', parentId: 'p' }]
    const g = buildGroups([act('1', { wbsId: 'x' }), act('2', { wbsId: 'p' }), act('3', { wbsId: 'nowhere' })], { by: 'wbs', nodes: odd, keep: all, compare })
    expect(g.map(x => x.name).sort()).toEqual(['Not in the WBS', 'Orphan', 'P'])
    expect(g.reduce((n, x) => n + x.total, 0)).toBe(3)
    expect(wbsPaths(odd).size).toBe(3)
  })
  it('without a tree keeps the flat grouping by start date', () => {
    const g = buildGroups([act('1', { wbs: 'mep', earlyStart: '2026-06-01', earlyFinish: '2026-06-02' }), act('2', { wbs: 'Site' })], { by: 'wbs', nodes: [], keep: all, compare })
    expect(g.map(x => x.name)).toEqual(['Site', 'MEP Systems'])
  })
  it('groups by how critical the work is', () => {
    const g = buildGroups([...work, act('N', { totalFloat: 3 })], { by: 'crit', nodes, keep: all, compare })
    expect(g.map(x => [x.name, x.total])).toEqual([['Critical', 1], ['Near-critical', 1], ['Other open work', 2], ['Completed', 1]])
  })
})

describe('search', () => {
  const hits = (q: string) => work.filter(searchTest(q, wbsPaths(nodes))!).map(a => a.id)
  it('finds activities by any level of their WBS, by code, and by every word', () => {
    expect(hits('building a')).toEqual(['A1', 'A2', 'A3'])
    expect(hits('mep rough')).toEqual(['A2', 'A3'])
    expect(hits('W10')).toEqual(['A2', 'A3'])
    expect(hits('level a2')).toEqual(['A2'])
    expect(searchTest('  ', wbsPaths(nodes))).toBeNull()
  })
  it('still finds the WBS text of a file read without its tree', () => {
    expect([act('1', { wbs: 'W5.W7 MEP Rough-In' }), act('2')].filter(searchTest('mep rough', new Map())!).map(a => a.id)).toEqual(['1'])
  })
})

describe('date window', () => {
  it('starts at the data date and includes both ends', () => {
    expect(windowOf('3w', '2026-03-02')).toEqual({ from: '2026-03-02', to: '2026-03-23' })
    expect(windowOf('6w', '2026-03-02')).toEqual({ from: '2026-03-02', to: '2026-04-13' })
    expect(windowOf('3m', '2025-11-30')).toEqual({ from: '2025-11-30', to: '2026-02-28' })
    expect(windowOf('custom', '2026-03-02', { from: '2026-05-01', to: '2026-04-01' })).toBeNull()
    expect(windowOf('all', '2026-03-02')).toBeNull()
  })
  it('shows what starts, finishes or runs in it, the same activities as the look-ahead file', () => {
    const w = windowOf('3w', '2026-03-02')!
    const list = [
      act('runs', { earlyStart: '2026-01-05', actualStart: '2026-01-05', earlyFinish: '2026-06-01', status: 'in_progress' }), act('last day', { earlyStart: '2026-03-23', earlyFinish: '2026-03-27' }),
      act('day after', { earlyStart: '2026-03-24', earlyFinish: '2026-03-27' }), act('done', { earlyStart: '2026-02-02', actualStart: '2026-02-02', actualFinish: '2026-02-20', earlyFinish: '2026-02-20', status: 'complete' }),
    ]
    const screen = list.filter(a => inWindow(a, w)).map(a => a.id).sort()
    expect(screen).toEqual(['last day', 'runs'])
    expect(lookaheadRows(list as unknown as Activity[], [], '2026-03-02', 21).map(r => r.code).sort()).toEqual(screen)
  })
})

describe('columns and sorting', () => {
  it('sorts by a column either way, with blanks last', () => {
    const list = [act('10', { totalFloat: 5 }), act('9', { totalFloat: -3 }), act('8', { totalFloat: 1, actualFinish: '2026-01-01', actualStart: '2026-01-01' }), act('7', { totalFloat: 12 })]
    const by = (key: 'float' | 'id', desc: boolean) => [...list].sort(comparator({ key, desc })).map(a => a.id)
    expect(by('float', false)).toEqual(['9', '10', '7', '8']) // finished work has no float
    expect(by('float', true)).toEqual(['7', '10', '9', '8'])
    expect(by('id', false)).toEqual(['7', '8', '9', '10'])
  })
  it('measures the finish against the baseline in calendar days', () => {
    expect(finishVariance(act('1', { earlyFinish: '2026-03-06', baselineFinish: '2026-02-27' }))).toBe(7)
    expect(COLUMN.get('var')!.text(act('1', { baselineFinish: '2026-02-27' }), () => '')).toBe('+7d')
    expect(COLUMN.get('var')!.text(act('1'), () => '')).toBe('')
  })
  it('always leaves the bars their room, dropping columns from the end', () => {
    for (const width of [860, 976, 1136, 1300, 1600]) {
      const l = layoutColumns(width, ['start', 'finish', 'float', 'pct', 'dur', 'rem', 'free', 'cal'])
      expect(l.chart).toBeGreaterThanOrEqual(MIN_CHART)
      expect(l.table + l.chart).toBe(width)
      expect([...l.shown, ...l.dropped]).toEqual(['start', 'finish', 'float', 'pct', 'dur', 'rem', 'free', 'cal'])
    }
    expect(layoutColumns(1136, ['start', 'finish', 'float', 'pct']).dropped).toEqual([])
    expect(layoutColumns(700, ['start'])).toMatchObject({ id: false, shown: [] })
  })
  it('keeps known columns once', () => { expect(cleanColumns(['pct', 'start', 'start', 'nope', 3])).toEqual(['start', 'pct']) })
})

describe('the view in the address', () => {
  it('writes only what differs from the default, and reads it back', () => {
    expect(writeView(DEFAULT_VIEW).toString()).toBe('')
    const v = { ...DEFAULT_VIEW, filter: 'critical' as const, query: 'level 2', window: 'custom' as const, from: '2026-03-02', to: '2026-04-02', sort: { key: 'float' as const, desc: true }, columns: ['start' as const, 'free' as const], zoom: 3, activity: 'RMC-1360', trace: 'RMC-3210', check: 6, codes: ['A1', 'A2'], level: 2, group: 'crit' as const }
    expect(readView(writeView(v))).toEqual(v)
  })
  it('ignores what it does not know', () => {
    expect(readView(new URLSearchParams('f=nope&win=2y&sort=-hack&zoom=99&check=77&level=x&from=2026-13-40&group=z'))).toEqual({ ...DEFAULT_VIEW })
    expect(readView(new URLSearchParams('from=2027-02-30&to=2027-02-28'))).toMatchObject({ from: '', to: '2027-02-28' })
  })
  it('links to a project, a check or one activity', () => {
    expect(ganttHref('s 1', { check: 6 })).toBe('/dashboard/timeline?schedule=s+1&check=6')
    expect(ganttHref('s1', { activity: 'A&B' })).toBe('/dashboard/timeline?schedule=s1&a=A%26B')
  })
})

describe('virtual rows', () => {
  it('places 15,000 rows and shows only those on screen', () => {
    const g = buildGroups(Array.from({ length: 15_000 }, (_, i) => act(`X${i}`, { wbs: `Phase ${i % 40}` })), { by: 'wbs', nodes: [], keep: all, compare })
    const rows = flatten(g, () => true), tops = offsets(rows, { group: 36, act: 32 })
    expect(rows).toHaveLength(15_040)
    expect(tops[tops.length - 1]).toBe(40 * 36 + 15_000 * 32)
    const [a, b] = visibleRange(tops, 200_000, 200_600)
    expect(tops[a]).toBeLessThanOrEqual(200_000); expect(tops[b]).toBeGreaterThanOrEqual(200_600)
    expect(b - a).toBeLessThan(45)
    expect(visibleRange(tops, 0, 100)[0]).toBe(0)
    expect(visibleRange(tops, 1e9, 1e9 + 1)[1]).toBe(rows.length)
  })
})

describe('activities without a row', () => {
  const loe = act('LOE1', { activityType: 'loe' }), wbs = act('SUM1', { activityType: 'summary' })
  it('a level of effort or summary activity named in the address or in the logic is found, though it has no row', () => {
    const by = activitiesByCode([...work, loe, wbs])
    expect([by.get('loe1'), by.get('sum1'), by.get('a1')]).toEqual([loe, wbs, work[0]])
    expect([loe, wbs, work[0]].map(hasRow)).toEqual([false, false, true])
    expect([loe, wbs, work[0]].map(kindOf)).toEqual(['Level of effort', 'WBS summary', null])
  })
  it('the activity with a row wins when two share an ID', () => {
    const task = act('LOE1')
    expect(activitiesByCode([task, loe]).get('loe1')).toBe(task)
    expect(activitiesByCode([loe, task]).get('loe1')).toBe(task)
  })
})

describe('what a check shows on the chart', () => {
  // Health lists links; the chart got one activity of each, so the link it was opened for could not be seen.
  it('has both ends of every link, once each, and what the check names beyond the listed links', () => {
    expect(checkCodes(['B', 'Z'], [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }])).toEqual(['B', 'Z', 'A', 'C'])
    expect(checkCodes(['B', 'B'])).toEqual(['B'])
  })
})

describe('part-day values', () => {
  it('days read to two decimals, as in the details, without noise', () => {
    const text = (id: 'float' | 'dur', over: Partial<GanttActivity>) => COLUMN.get(id)!.text(act('A', over), () => '')
    expect(text('float', { totalFloat: 1.38 })).toBe('1.38d')
    expect(text('float', { totalFloat: 8.91 - 12.79 })).toBe('-3.88d')
    expect(text('float', { totalFloat: 3 })).toBe('3d')
    expect(days2(-0.001)).toBe(0)
  })
  it('the float under a name never shrinks; the ID and dates do', () => {
    const html = renderToStaticMarkup(createElement(RowMeta, { id: 'ACT-00020', dot: '', dates: '01/05/2026 to 01/20/2026', float: 1049.75 }))
    expect(html).toMatch(/<span data-float="true" class="flex-shrink-0 "> · float 1049\.75d<\/span>/)
    expect(html).toMatch(/class="min-w-0 overflow-hidden text-ellipsis"[^>]*>ACT-00020</)
  })
  it('day columns hold a four-digit float with two decimals (60 px at the chart’s text size)', () => {
    for (const id of ['float', 'dur', 'rem', 'free'] as const) expect(COLUMN.get(id)!.width - 4).toBeGreaterThanOrEqual(58)
    expect(COLUMN.get('float')!.width - 4).toBeGreaterThanOrEqual(60)
  })
})

describe('group rows', () => {
  it('large counts have a thousands separator', () => {
    const wbs = [{ id: 'g', code: 'G', name: 'Area', parentId: null, seq: 0 }]
    const acts = Array.from({ length: 1000 }, (_, i) => act(`A${i}`, { wbsId: 'g', isCritical: true }))
    const html = (match: (a: GanttActivity) => boolean) => renderToStaticMarkup(createElement(GanttChart, {
      rows: [{ kind: 'group', key: 'g', group: buildGroups(acts, { by: 'wbs', nodes: wbs, keep: match, compare })[0], open: false }], span: null, dataDate: null, zoom: 1, columns: [], onDropped: () => {}, sort: null, onSort: () => {},
      selected: null, onSelect: () => {}, onToggle: () => {}, marks: new Map(), links: [], calendar: () => '', heading: '', empty: '', detail: null,
    }))
    expect(html(all)).toMatch(/> 1,000</)
    expect(html(all)).toMatch(/1,000 critical/)
    expect(html(a => a.activityId === 'A1')).toMatch(/1 of 1,000/)
  })
})

describe('bars', () => {
  const parts = (a: GanttActivity, dd: string | null) => { const b = barParts(a, dd)!; return [b.start, b.cut, b.rest, b.end].map(isoOf) }
  const pier = act('B-FD10', { actualStart: '2026-12-08', earlyStart: '2026-12-08', earlyFinish: '2027-02-24', percentComplete: 18, status: 'in_progress', remainingStart: '2027-02-03' })
  it('draws work done to the data date, never past it, and what remains from the day it can go on', () => {
    expect(parts(pier, '2026-12-14')).toEqual(['2026-12-08', '2026-12-14', '2027-02-03', '2027-02-25'])
    expect(parts({ ...pier, percentComplete: 95, remainingStart: null }, '2026-12-14')).toEqual(['2026-12-08', '2026-12-14', '2026-12-14', '2027-02-25'])
  })
  it('draws no work done on open work without a data date, and all of it on finished work', () => {
    expect(parts(pier, null)).toEqual(['2026-12-08', '2026-12-08', '2026-12-08', '2027-02-25'])
    expect(parts({ ...pier, actualFinish: '2026-12-11' }, '2026-12-14')).toEqual(['2026-12-08', '2026-12-12', '2026-12-12', '2026-12-12'])
    expect(parts(act('N'), '2026-04-01')).toEqual(['2026-03-02', '2026-03-02', '2026-03-02', '2026-03-07'])
  })
  it('fills a group to the data date once work in it has started, whatever its percentage', () => {
    const g = tree()
    expect(groupCut(find(g, 'Building A'), '2026-03-16')).toBe(at('2026-03-16'))
    expect(groupCut(find(g, 'Building B'), '2026-03-16')).toBeNull()
    expect(groupCut({ start: '2026-02-02', finish: '2026-02-06', started: true, allDone: true }, null)).toBe(at('2026-02-06') + DAY)
  })
  it('the longest path is its own filter, beside critical by float, and stays in the address', () => {
    const f = FILTERS.find(x => x.id === 'longest')!
    expect([act('A', { onLongestPath: true }), act('B', { isCritical: true }), act('C', { onLongestPath: true, actualStart: '2026-01-05', actualFinish: '2026-01-09' })].filter(f.test).map(a => a.id)).toEqual(['A'])
    expect(readView(writeView({ ...DEFAULT_VIEW, filter: 'longest' })).filter).toBe('longest')
  })
})
