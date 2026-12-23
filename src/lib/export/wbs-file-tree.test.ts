// Exports, earned value and reports keep the WBS of the file: its codes, names, levels and order under its project ID. They
// used to be rebuilt from the path text of each activity, so a level without work of its own lost its name ("A" for "Tower A")
// and the project got an invented code ("H").
import { describe, it, expect } from 'vitest'
import ExcelJS from 'exceljs'
import type { Schedule } from '@/lib/db'
import { parseScheduleFile } from '@/lib/parsers'
import type { ParsedSchedule } from '@/lib/parsers/types'
import { readXerTables } from '@/lib/parsers/xer-parser'
import { completeSchedule } from '@/lib/planning/complete-schedule'
import { analyzeSchedule } from '@/lib/analysis/schedule-analysis'
import { computeEvm, evmMarkdown } from '@/lib/analysis/evm'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { lookaheadRows } from './analysis-xlsx'
import { exportScheduleCsv } from './csv'
import { buildIpmdarSpd } from './ipmdar-spd'
import { exportMspXml } from './msp-xml'
import { filterForGantt } from './pdf'
import { buildReport, type ReportInput } from './reports'
import { buildWbs, wbsText } from './wbs'
import { exportXer } from './xer'
import { exportImportXlsx, exportP6LayoutXlsx } from './xlsx'

/** Towers with the same level codes, site work after them in the file though it starts first, a level without work, and one activity on the project itself. */
const WBS: [id: number, parent: number, seq: number, code: string, name: string][] = [
  [10, 9, 1, 'GEN', 'General'], [11, 9, 3, 'A', 'Tower Alpha'], [12, 11, 4, 'L1', 'Level One Alpha'], [13, 12, 5, 'STR', 'Structure'], [14, 9, 6, 'B', 'Tower Beta'],
  [15, 14, 7, 'L1', 'Level One Beta'], [16, 15, 8, 'STR', 'Structure'], [17, 9, 9, 'SW', 'Sitework'], [18, 9, 10, 'HOLD', 'Held for Phase 2'],
]
const ACTS: [id: number, wbs: number, code: string, name: string, days: number, preds: number[]][] = [
  [100, 17, 'S100', 'Clear Site', 5, []], [101, 13, 'A100', 'Pour Slab Alpha', 10, [100]], [102, 16, 'B100', 'Pour Slab Beta', 10, [100]],
  [103, 11, 'A200', 'Hoist Alpha', 3, [101]], [104, 10, 'G900', 'Closeout', 4, [102, 103]], [105, 9, 'P100', 'Project Meeting', 1, []],
]
const XER = ['ERMHDR\t19.12', '%T\tCALENDAR', '%F\tclndr_id\tdefault_flag\tclndr_name\tday_hr_cnt', '%R\t1\tY\tFive\t8',
  '%T\tPROJECT', '%F\tproj_id\tproj_short_name\tclndr_id\tplan_start_date\tlast_recalc_date', '%R\t1\tKEEPME-01\t1\t2026-03-02 08:00\t2026-03-02 08:00',
  '%T\tPROJWBS', '%F\twbs_id\tproj_id\tseq_num\tproj_node_flag\twbs_short_name\twbs_name\tparent_wbs_id', '%R\t9\t1\t0\tY\tKEEPME-01\tHarbor Towers\t',
  ...WBS.map(([id, p, seq, c, n]) => `%R\t${id}\t1\t${seq}\tN\t${c}\t${n}\t${p}`),
  '%T\tTASK', '%F\ttask_id\tproj_id\twbs_id\tclndr_id\ttask_code\ttask_name\ttask_type\tstatus_code\ttarget_drtn_hr_cnt\tremain_drtn_hr_cnt',
  ...ACTS.map(([id, w, c, n, d]) => `%R\t${id}\t1\t${w}\t1\t${c}\t${n}\tTT_Task\tTK_NotStart\t${d * 8}\t${d * 8}`),
  '%T\tTASKPRED', '%F\ttask_pred_id\ttask_id\tpred_task_id\tproj_id\tpred_proj_id\tpred_type\tlag_hr_cnt', ...ACTS.flatMap(([id, , , , , ps]) => ps.map(p => `%R\t${id}${p}\t${id}\t${p}\t1\t1\tPR_FS\t0`)), '%E'].join('\r\n')

const read = (text: string | Buffer, name = 'u.xer') => parseScheduleFile(name, Buffer.from(text), 's')
/** As an export of the upload: the project in RunF9 has the name of its first upload, not of this file. */
function uploaded(p: ParsedSchedule, wbs = true) {
  const done = completeSchedule({ activities: p.activities.filter(a => a.activityType !== 'summary'), relationships: p.relationships, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, projectStart: p.projectStart, projectFinish: null, dataDate: p.dataDate, mustFinishBy: null, options: p.options ?? null })
  const s = { id: 's', name: 'Harbor BL', version: 'U3', sourceType: p.sourceType, fileName: 'u', projectStart: done.projectStart, dataDate: p.dataDate, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, options: p.options ?? null, uploadedAt: '2026-03-02' } as unknown as Schedule
  const tree = wbs ? { project: p.wbsProject ?? null, nodes: p.wbsNodes ?? [] } : null
  return { g: uploadedToGenerated(s, done.activities, p.relationships, done.cpm, null, [], { wbs: tree }), s, done, tree }
}
const wbsOf = (p: ParsedSchedule) => Object.fromEntries(p.activities.filter(a => a.activityType !== 'summary').map(a => [a.activityId, a.wbs]).sort())
const BANDS = [['GEN', 'General'], ['A', 'Tower Alpha'], ['A.L1', 'Level One Alpha'], ['A.L1.STR', 'Structure'], ['B', 'Tower Beta'], ['B.L1', 'Level One Beta'], ['B.L1.STR', 'Structure'], ['SW', 'Sitework']]
const sheetRows = async (b: Buffer, name: string) => {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(b as unknown as ArrayBuffer)
  const out: { v: string[]; level: number }[] = []
  wb.getWorksheet(name)!.eachRow(r => out.push({ v: (r.values as unknown[]).slice(1).map(x => String(x ?? '')), level: r.outlineLevel ?? 0 }))
  return out
}

describe('the WBS of an uploaded P6 file', () => {
  it('bands: file codes, names and order under the file\'s project ID; the activity on the project itself has no band', async () => {
    const { g } = uploaded(await read(XER))
    const { root, rows } = buildWbs(g, 'Harbor BL (U3)')
    expect(root).toBe('KEEPME-01')
    expect(rows.filter(r => r.kind === 'wbs').map(r => [r.code, r.name])).toEqual(BANDS.map(([c, n]) => [`KEEPME-01.${c}`, n]))
    expect(rows[0]).toMatchObject({ kind: 'activity', code: 'P100', level: 1 })
    // As in P6, a level's own work comes before the levels below it.
    expect(rows.map(r => r.code).slice(3, 6)).toEqual(['KEEPME-01.A', 'A200', 'KEEPME-01.A.L1'])
    expect(buildWbs(filterForGantt({ ...g, activities: g.activities.filter(a => a.code === 'B100') }, 'all'), 'x').rows.map(r => r.name)).toEqual(['Tower Beta', 'Level One Beta', 'Structure', 'Pour Slab Beta'])
  })

  it('Excel for import comes back with the WBS as it was', async () => {
    const p = await read(XER), { g } = uploaded(p)
    const x = await exportImportXlsx(g, 'Harbor BL')
    const q = await read(x, 'back.xlsx')
    expect(wbsOf(q)).toEqual(wbsOf(p))
    expect(q.wbsNodes!.map(n => [n.code, n.name])).toEqual(p.wbsNodes!.map(n => [n.code, n.name]))
    expect(q.wbsProject).toEqual({ code: 'KEEPME-01', name: 'Harbor Towers' })
    expect(q.activities.every(a => a.activityId === 'P100' ? !a.wbsId : !!a.wbsId)).toBe(true)
    // One root, every code once, every parent on the sheet above its children.
    const rows = (await sheetRows(x, 'PROJWBS')).slice(2).map(r => r.v), codes = rows.map(r => r[0])
    expect(rows.filter(r => !r[2])).toEqual([['KEEPME-01', 'Harbor Towers', '']])
    expect(new Set(codes).size).toBe(codes.length)
    rows.slice(1).forEach((r, i) => expect(codes.slice(0, i + 1)).toContain(r[2]))
    const msp = (await sheetRows(x, 'MS Project Import')).slice(1).map(r => r.v[5])
    expect(new Set(msp).size).toBe(msp.length)
  })

  it('rebuilt XER: the same tree, empty levels included, under the project ID', async () => {
    const p = await read(XER), { g } = uploaded(p)
    const text = exportXer(g, 'Harbor BL', { projectShortName: 'Harbor BL' }), t = readXerTables(text)
    expect(t['PROJECT'][0]['proj_short_name']).toBe('KEEPME-01')
    expect(t['PROJWBS'].filter(r => r['proj_node_flag'] === 'Y').map(r => [r['wbs_short_name'], r['wbs_name'], r['parent_wbs_id']])).toEqual([['KEEPME-01', 'Harbor Towers', '']])
    const q = await read(text)
    expect(wbsOf(q)).toEqual(wbsOf(p))
    expect(q.wbsNodes!.map(n => [n.code, n.name, n.seq])).toEqual(p.wbsNodes!.map(n => [n.code, n.name, n.seq]))
  })

  it('MS Project XML: named summary tasks, no gap in the outline, every WBS code once', async () => {
    const p = await read(XER), xml = exportMspXml(uploaded(p).g, 'Harbor BL')
    const tasks = [...xml.matchAll(/<Task>([\s\S]*?)<\/Task>/g)].map(m => { const g = (k: string) => new RegExp(`<${k}>(.*?)</${k}>`).exec(m[1])![1]; return { name: g('Name'), wbs: g('WBS'), level: Number(g('OutlineLevel')), summary: g('Summary') === '1' } })
    expect(tasks.filter(t => t.summary && t.level).map(t => [t.wbs, t.name])).toEqual(BANDS)
    tasks.slice(1).forEach((t, i) => expect(t.level).toBeLessThanOrEqual(tasks[i].level + 1))
    expect(new Set(tasks.map(t => t.wbs)).size).toBe(tasks.length)
    const q = await read(xml, 'back.xml')
    expect({ ...wbsOf(q), P100: '' }).toEqual(wbsOf(p))
    // A second trip: MS Project's codes are whole paths already and are not doubled.
    const r = await read(exportMspXml(uploaded(q).g, 'Harbor BL'), 'again.xml')
    expect(r.wbsNodes!.map(n => [n.code, n.name])).toEqual(BANDS)
    const x = await read(exportXer(uploaded(q).g, 'Harbor BL'))
    expect(x.wbsNodes!.map(n => n.code)).toEqual(['GEN', 'A', 'L1', 'STR', 'B', 'L1', 'STR', 'SW'])
  })

  it('P6 layout, CSV, IPMDAR and look-ahead', async () => {
    const p = await read(XER), { g, done, tree } = uploaded(p)
    const layout = await sheetRows(await exportP6LayoutXlsx(g, 'Harbor BL'), 'Schedule')
    expect(layout.filter(r => (r.v[0] ?? '').startsWith('KEEPME-01.')).map(r => [r.v[0].slice(10), r.v[1], r.level])).toEqual(BANDS.map(([c, n]) => [c, n, c.split('.').length - 1]))
    const csv = exportScheduleCsv(g).split('\r\n')
    expect(csv[0]).toContain('WBS,WBS Names')
    expect(csv.find(l => l.startsWith('B100'))).toContain('B.L1.STR Structure,Tower Beta > Level One Beta > Structure')
    expect(csv.slice(1, 7).map(l => l.split(',')[0])).toEqual(['P100', 'G900', 'A200', 'A100', 'B100', 'S100'])
    const spd = buildIpmdarSpd(g, { projectName: 'x' }), tasks = JSON.parse(spd.files['Tasks.json'] as string) as { ID: string; Name: string; TaskTypeID: string; WBSElementID?: string }[]
    expect(tasks.filter(t => t.TaskTypeID === 'SUMMARY').map(t => [t.ID, t.Name])).toEqual(BANDS.map(([c, n]) => [`WBS-${c}`, n]))
    expect(tasks.find(t => t.ID === 'B100')!.WBSElementID).toBe('B.L1.STR')
    const look = lookaheadRows(done.activities, p.relationships, '2026-03-02', 21, null, wbsText(tree, p.sourceType))
    expect(Object.fromEntries(look.map(r => [r.code, r.wbs]))).toMatchObject({ A100: 'A.L1.STR Tower Alpha > Level One Alpha > Structure', S100: 'SW Sitework', P100: '' })
  })

  it('earned value and the variance report name every level, in file order', async () => {
    const p = await read(XER), { s, done, tree } = uploaded(p)
    const activities = done.activities.map(a => ({ ...a, baselineStart: a.earlyStart, baselineFinish: a.earlyFinish })), budget = Object.fromEntries(activities.map(a => [a.activityId, 100]))
    const evm = (nodes: ParsedSchedule['wbsNodes']) => computeEvm({
      scheduleId: 's', version: 'U3', dataDate: '2026-03-20', activities, wbs: { nodes: nodes ?? [] }, calendars: p.calendars, defaultCalendarId: p.defaultCalendarId, baseline: { source: 'file', header: 'Baseline: x' },
      cost: { kind: 'p6_xer', byCode: Object.fromEntries(activities.map(a => [a.activityId, { budget: 100 } as never])), fields: { budget: true, baselineBudget: false, actualCost: false, remainingCost: false, fileBcws: false, fileBcwp: false }, currency: { code: 'USD', symbol: '$' }, evMethod: '' }, baselineBudget: { byCode: budget, basis: 'x' },
    })
    const e = evm(p.wbsNodes)
    expect(e.wbs.map(w => [w.label, w.level, w.bac])).toEqual([['GEN General', 0, 100], ['A Tower Alpha', 0, 200], ['A.L1 Level One Alpha', 1, 100], ['A.L1.STR Structure', 2, 100], ['B Tower Beta', 0, 100], ['B.L1 Level One Beta', 1, 100], ['B.L1.STR Structure', 2, 100], ['SW Sitework', 0, 100], ['(no WBS)', 0, 100]])
    expect(e.wbs.filter(w => w.level === 0).reduce((n, w) => n + w.bac, 0)).toBe(e.metrics!.bac)
    expect(evmMarkdown(e).join('\n')).toContain('| B Tower Beta |')
    // The whole project under one node: the table starts at the level below, not with one row that repeats the totals.
    const one = evm([{ id: 'top', parentId: null, code: 'ALL', name: 'All Work', seq: 0 }, ...p.wbsNodes!.map((n, i) => ({ ...n, parentId: n.parentId ?? 'top', seq: i + 1 }))])
    expect(one.wbs.filter(w => w.level === 0).map(w => w.label)).toEqual(['ALL.GEN General', 'ALL.A Tower Alpha', 'ALL.B Tower Beta', 'ALL.SW Sitework', '(no WBS)'])
    const analysis = analyzeSchedule({ activities, links: [], cpm: done.cpm, reportedFinish: null, mustFinishBy: null })
    const report = (wbs: ReportInput['wbs']) => buildReport('variance', { schedule: s, activities, relationships: p.relationships, analysis, dcma: { checks: [], passed: 0, applicable: 0 } as never, wbs }).split('## 3. ')[1].split('## 4. ')[0]
    expect([...report(tree).matchAll(/^\| (?!WBS|---)([^|]+) \|/gm)].map(m => m[1])).toEqual(['GEN General', 'A Tower Alpha', 'B Tower Beta', 'SW Sitework', '(no WBS)'])
    expect(report(null)).toContain('| A | 2 |')
  })

  it('an upload stored without its nodes still exports from the path text, under its project name', async () => {
    const { g } = uploaded(await read(XER), false)
    const { root, rows } = buildWbs(g, 'x')
    expect(root).toBe('Harbor BL')
    expect(rows.filter(r => r.kind === 'wbs').map(r => [r.node!.path, r.name])).toEqual(expect.arrayContaining([['A', 'Tower Alpha'], ['B', 'B'], ['B.L1.STR', 'Structure'], ['SW', 'Sitework']]))
  })

  it('siblings that share a code are kept apart, by id', async () => {
    const p = await read(XER), { g } = uploaded(p)
    g.sourceWbs!.nodes = g.sourceWbs!.nodes.map(n => (n.code === 'B' ? { ...n, code: 'A' } : n))
    const codes = buildWbs(g, 'x').rows.filter(r => r.kind === 'wbs').map(r => r.node!.path)
    expect(codes).toEqual(['GEN', 'A', 'A.L1', 'A.L1.STR', 'A-2', 'A-2.L1', 'A-2.L1.STR', 'SW'])
  })
})
