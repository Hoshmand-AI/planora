// Exports, earned value and reports keep the WBS of the file: its codes, names, levels and order under its project ID. They
// used to be rebuilt from the path text of each activity, so a level without work of its own lost its name ("A" for "Tower A")
// and the project got an invented code ("H").
import { describe, it, expect } from 'vitest'
import ExcelJS from 'exceljs'
import { PDFParse } from 'pdf-parse'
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
import { exportPdf, filterForGantt, type GanttFilter } from './pdf'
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

/** The bands and activities of the Gantt, as printed. */
const ganttText = async (g: Parameters<typeof exportPdf>[0], filter: GanttFilter = 'all') => {
  const doc = new PDFParse({ data: await exportPdf(g, 'Harbor BL', null, { filter }) })
  try { return (await doc.getText()).text } finally { await doc.destroy() }
}
const DAY = '<Start>2026-03-02T08:00:00</Start><Finish>2026-03-06T17:00:00</Finish><Duration>PT40H0M0S</Duration><DurationFormat>7</DurationFormat>'
/** An MS Project file from [outline level, WBS code, name, summary] rows. */
const mspXml = (rows: [level: number, wbs: string, name: string, summary?: boolean][]) => `<?xml version="1.0"?><Project xmlns="http://schemas.microsoft.com/project"><Name>H.mpp</Name><Title>Harbor Towers</Title><StartDate>2026-03-02T08:00:00</StartDate><MinutesPerDay>480</MinutesPerDay><Tasks>${
  rows.map(([level, wbs, name, summary], i) => `<Task><UID>${i + 1}</UID><ID>${i + 1}</ID><Name>${name}</Name><WBS>${wbs}</WBS><OutlineLevel>${level}</OutlineLevel>${DAY}<Milestone>0</Milestone><Summary>${summary ? 1 : 0}</Summary></Task>`).join('')}</Tasks></Project>`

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

  it('Excel for import keeps MS Project codes that do not repeat the code above them with a point', async () => {
    // A code mask with "-", and one code typed by hand among normal ones: neither may cost the other levels their names.
    const files = [
      mspXml([[1, 'HT', 'Harbor', true], [2, 'HT-A', 'Tower A', true], [3, 'HT-A-01', 'Level 1', true], [4, 'HT-A-01-1', 'Slab'], [2, 'HT-B', 'Tower B', true], [3, 'HT-B-1', 'Walls']]),
      mspXml([[1, '1', 'Harbor', true], [2, '1.2', 'Tower A', true], [3, 'TB-L1', 'Level 1', true], [4, 'TB-L1.4', 'Pours', true], [5, 'TB-L1.4.1', 'Slab'], [2, '1.3', 'Tower B', true], [3, '1.3.1', 'Walls']]),
    ]
    for (const xml of files) {
      const p = await read(xml, 'dash.xml'), { g } = uploaded(p)
      const names = (q: ParsedSchedule) => { const by = new Map(q.wbsNodes!.map(n => [n.id, n])); return Object.fromEntries(q.activities.filter(a => a.activityType !== 'summary').map(a => [a.name, by.get(a.wbsId!)?.name])) }
      const q = await read(await exportImportXlsx(g, 'Harbor BL'), 'back.xlsx')
      const text = (x: ParsedSchedule) => Object.fromEntries(x.activities.filter(a => a.activityType !== 'summary').map(a => [a.name, a.wbs]))
      expect(text(q)).toEqual(text(p))
      expect(q.activities.map(a => a.activityId)).toEqual(p.activities.filter(a => a.activityType !== 'summary').map(a => a.activityId))
      expect(q.warnings.join()).not.toContain('Not imported')
      expect(names(q)).toEqual(names(p))
      expect(q.wbsNodes!.length).toBe(p.wbsNodes!.length)
      // Exported again, the workbook gives the bands of the file it came from.
      const bands = (x: ParsedSchedule) => buildWbs(uploaded(x).g, 'x').rows.filter(r => r.kind === 'wbs').map(r => [r.node!.path, r.name, r.level])
      expect(bands(q)).toEqual(bands(p))
      expect(bands(q).map(b => b[0])).toEqual(expect.arrayContaining(xml === files[0] ? ['HT-A-01'] : ['1.2', 'TB-L1.4', '1.3']))
      expect(text(await read(await exportImportXlsx(uploaded(q).g, 'Harbor BL'), 'again.xlsx'))).toEqual(text(p))
    }
  })

  it('a file whose work all sits on the project gets no WBS of ours, with or without nodes in the file', async () => {
    const onProject = XER.split('\r\n').map(l => { const c = l.split('\t'); if (c[0] === '%R' && c[7] === 'TT_Task') c[3] = '9'; return c.join('\t') })
    const noNodes = onProject.filter(l => !/^%R\t1\d\t1\t\d+\tN\t/.test(l))
    for (const [lines, count] of [[onProject, WBS.length], [noNodes, 0]] as const) {
      const p = await read(lines.join('\r\n')), { g } = uploaded(p)
      expect([p.wbsNodes!.length, p.activities.some(a => a.wbs || a.wbsId)]).toEqual([count, false])
      for (const filter of ['all', 'critical', 'lookahead'] as const) {
        const text = await ganttText(g, filter)
        expect(text).toContain('Clear Site')
        expect(text).not.toMatch(/KEEPME-01\.|Preconstruction|Structure/)
      }
      for (const q of [await read(exportXer(g, 'Harbor BL')), await read(await exportImportXlsx(g, 'Harbor BL'), 'back.xlsx')]) {
        expect(wbsOf(q)).toEqual(wbsOf(p))
        expect(q.wbsNodes!.map(n => [n.code, n.name])).toEqual(p.wbsNodes!.map(n => [n.code, n.name]))
        expect(q.wbsProject).toEqual({ code: 'KEEPME-01', name: 'Harbor Towers' })
      }
      expect(exportMspXml(g, 'Harbor BL')).not.toMatch(/<OutlineLevel>[2-9]/)
    }
  })

  it('a filter that keeps only work on the project keeps the file\'s WBS out of our phases', async () => {
    const { g } = uploaded(await read(XER))
    expect(buildWbs({ ...g, activities: g.activities.filter(a => a.code === 'P100') }, 'x').rows.map(r => r.code)).toEqual(['P100'])
  })

  it('PDF: a long project ID is left out of the bands, and a code too long for its place loses its start, not its end', async () => {
    const { g } = uploaded(await read(XER))
    expect(await ganttText(g)).toContain('KEEPME-01.B.L1.STR')
    g.sourceWbs!.code = 'Broadway Medical Center Expansion Ph.2-3'
    const text = await ganttText(g)
    for (const [code, name] of BANDS) expect(text).toMatch(new RegExp(`^${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+${name}`, 'm'))
    expect(text).not.toContain('Ph.2-3.')
    const deep = Array.from({ length: 12 }, (_, i) => ({ id: `d${i}`, parentId: i ? `d${i - 1}` : null, code: `LEVEL${i}`, name: `Deep ${i}`, seq: i }))
    g.sourceWbs!.nodes = deep
    g.activities = g.activities.map(a => ({ ...a, wbsId: 'd11' }))
    const cut = await ganttText(g)
    for (const i of [8, 9, 10, 11]) expect(cut).toMatch(new RegExp(`…\\S*LEVEL${i - 1}\\.LEVEL${i}\\s+Deep ${i}`))
  })
})
