// A sample hyperscale data center (60 MW, two data halls) as P6 XER files, dated around the day it is
// opened: the baseline, two earlier monthly updates and this morning's update. Long-lead electrical gear
// is late, the building is dry, commissioning is ahead. It comes with the correspondence and register a
// real job has, so the Daily Brief has everything to work with, and the update series gives comparison,
// windows and trends something real to show. Synthetic: no real project, owner or vendor. Pure (no I/O),
// so the browser builds it.
//
// The story the four files tell (work days from Notice to Proceed; ready for service is RFS):
//   Baseline   RFS on day 415, driven by the utility transformers; the switchgear has 5 days of float.
//   Update 1   (day 260) the transformers slip 3 days: RFS moves 3 days. The paving, left without a
//              successor in the baseline, is tied to the punch list.
//   Update 2   (day 280) the transformers recover, but the switchgear is now 19 days late and takes over
//              the critical path. A second crew shortens the feeder pull from 35 to 30 days.
//   Update 3   (day 300) the switchgear slips 9 more days and fails its breaker test, so a 5-day retest is
//              added on the critical path. The second fiber entrance (CO-006) is added, and commissioning
//              of Data Hall 2 is overlapped with the integrated systems test of Data Hall 1.
// Actual dates never change from one file to the next. sample-datacenter.test.ts checks the story with
// RunF9's own comparison, windows and DCMA results.

import { DC_SAMPLE_NAME } from './sample-key'
export { DC_SAMPLE_NAME }

type Link = [code: string, type?: 'FS' | 'SS', lag?: number]
interface Row { code: string; name: string; wbs: string; dur: number; preds: Link[]; ms?: 'start' | 'finish' }

const WBS: [id: string, name: string][] = [
  ['PRE', 'Preconstruction and Long-Lead Procurement'], ['SITE', 'Site and Utilities'], ['SUB', 'Substation and Utility Power'],
  ['SHELL', 'Core and Shell'], ['ELEC', 'Electrical Systems'], ['MECH', 'Mechanical and Controls'],
  ['DH1', 'Data Hall 1 Fit-Out'], ['DH2', 'Data Hall 2 Fit-Out'], ['CX', 'Commissioning'], ['TURN', 'Turnover'],
]

const ROWS: Row[] = [
  { code: 'M1000', name: 'Notice to Proceed', wbs: 'PRE', dur: 0, preds: [], ms: 'start' },
  { code: 'P1010', name: 'Permits and Approvals', wbs: 'PRE', dur: 40, preds: [['M1000']] },
  { code: 'P1020', name: 'Procure Utility Transformers (Long Lead)', wbs: 'PRE', dur: 300, preds: [['M1000']] },
  { code: 'P1030', name: 'Procure Medium-Voltage Switchgear', wbs: 'PRE', dur: 285, preds: [['M1000']] },
  { code: 'P1040', name: 'Procure Generators (24 x 3 MW)', wbs: 'PRE', dur: 270, preds: [['M1000']] },
  { code: 'P1050', name: 'Procure UPS and Battery Systems', wbs: 'PRE', dur: 240, preds: [['M1000']] },
  { code: 'P1060', name: 'Procure Chillers and CRAH Units', wbs: 'PRE', dur: 250, preds: [['M1000']] },
  { code: 'P1070', name: 'Procure Busway and PDUs', wbs: 'PRE', dur: 230, preds: [['P1010']] },
  { code: 'S2010', name: 'Mass Grading and Erosion Control', wbs: 'SITE', dur: 30, preds: [['P1010']] },
  { code: 'S2020', name: 'Underground Utilities and Duct Banks', wbs: 'SITE', dur: 45, preds: [['S2010']] },
  { code: 'S2030', name: 'Site Fiber Entrance and Meet-Me Vaults', wbs: 'SITE', dur: 25, preds: [['S2020']] },
  { code: 'S2040', name: 'Paving, Security Fence and Guardhouse', wbs: 'SITE', dur: 40, preds: [['C3040']] },
  { code: 'U2510', name: 'Substation Civil and Foundations', wbs: 'SUB', dur: 50, preds: [['S2010']] },
  { code: 'U2520', name: 'Set Utility Transformers', wbs: 'SUB', dur: 15, preds: [['U2510'], ['P1020']] },
  { code: 'U2530', name: 'Utility Interconnect and Energization', wbs: 'SUB', dur: 30, preds: [['U2520']] },
  { code: 'C3010', name: 'Foundations and Slab on Grade', wbs: 'SHELL', dur: 50, preds: [['S2010']] },
  { code: 'C3020', name: 'Erect Structural Steel', wbs: 'SHELL', dur: 45, preds: [['C3010']] },
  { code: 'C3030', name: 'Roof Deck and Roofing', wbs: 'SHELL', dur: 30, preds: [['C3020']] },
  { code: 'C3040', name: 'Precast Wall Panels and Envelope', wbs: 'SHELL', dur: 40, preds: [['C3020']] },
  { code: 'C3050', name: 'Building Dry-In', wbs: 'SHELL', dur: 0, preds: [['C3030'], ['C3040']], ms: 'finish' },
  { code: 'E4010', name: 'Electrical Rooms Build-Out', wbs: 'ELEC', dur: 40, preds: [['C3050']] },
  { code: 'E4020', name: 'Set Medium-Voltage Switchgear', wbs: 'ELEC', dur: 20, preds: [['E4010'], ['P1030']] },
  { code: 'E4030', name: 'Set Generators and Fuel System', wbs: 'ELEC', dur: 30, preds: [['C3050'], ['P1040']] },
  { code: 'E4040', name: 'Install UPS and Batteries', wbs: 'ELEC', dur: 30, preds: [['E4010'], ['P1050']] },
  { code: 'E4045', name: 'Battery Room Ventilation and Hydrogen Detection', wbs: 'ELEC', dur: 25, preds: [['E4040']] },
  { code: 'E4047', name: 'Battery Commissioning and Discharge Test', wbs: 'ELEC', dur: 5, preds: [['E4045']] },
  { code: 'E4050', name: 'Install Busway and PDUs - Data Hall 1', wbs: 'DH1', dur: 35, preds: [['E4040'], ['P1070']] },
  { code: 'E4060', name: 'Pull and Terminate MV/LV Feeders', wbs: 'ELEC', dur: 35, preds: [['E4020']] },
  { code: 'M5010', name: 'Chilled Water Plant and Piping', wbs: 'MECH', dur: 60, preds: [['C3050']] },
  { code: 'M5020', name: 'Set Chillers and Cooling Towers', wbs: 'MECH', dur: 20, preds: [['M5010'], ['P1060']] },
  { code: 'M5030', name: 'Install CRAH Units - Data Hall 1', wbs: 'DH1', dur: 25, preds: [['M5020']] },
  { code: 'M5035', name: 'Chilled Water Flush and Fill', wbs: 'MECH', dur: 15, preds: [['M5020']] },
  { code: 'M5050', name: 'BMS and EPMS Controls', wbs: 'MECH', dur: 50, preds: [['M5020'], ['E4040']] },
  { code: 'D6005', name: 'Data Hall 1 Grounding Grid', wbs: 'DH1', dur: 10, preds: [['E4050', 'SS', 20]] },
  { code: 'D6010', name: 'Data Hall 1 Containment and Cable Tray', wbs: 'DH1', dur: 35, preds: [['E4050']] },
  { code: 'D6020', name: 'Data Hall 1 Structured Cabling and Fiber', wbs: 'DH1', dur: 25, preds: [['D6010'], ['D6005'], ['S2030']] },
  { code: 'D6510', name: 'Data Hall 2 Busway, PDUs and CRAH Units', wbs: 'DH2', dur: 45, preds: [['E4050'], ['M5030']] },
  { code: 'D6520', name: 'Data Hall 2 Containment and Cabling', wbs: 'DH2', dur: 35, preds: [['D6510']] },
  { code: 'X7010', name: 'Level 2 Installation and Pre-Energization Inspection', wbs: 'CX', dur: 20, preds: [['E4020'], ['E4030']] },
  { code: 'X7020', name: 'Level 3 Pre-Functional Checks and Startup', wbs: 'CX', dur: 30, preds: [['E4060'], ['M5030'], ['M5035'], ['E4047'], ['U2530'], ['X7010']] },
  { code: 'X7030', name: 'Level 4 Functional Performance Testing', wbs: 'CX', dur: 25, preds: [['X7020'], ['M5050']] },
  { code: 'X7040', name: 'Level 5 Integrated Systems Test (IST)', wbs: 'CX', dur: 15, preds: [['X7030'], ['D6020']] },
  { code: 'T8010', name: 'Ready for Service - Data Hall 1', wbs: 'TURN', dur: 0, preds: [['X7040']], ms: 'finish' },
  { code: 'T8020', name: 'Level 3-5 Commissioning - Data Hall 2', wbs: 'CX', dur: 35, preds: [['X7040'], ['D6520']] },
  { code: 'T8030', name: 'Punch List and Closeout', wbs: 'TURN', dur: 20, preds: [['T8020']] },
  { code: 'T8040', name: 'Substantial Completion', wbs: 'TURN', dur: 0, preds: [['T8030'], ['T8010']], ms: 'finish' },
]

/** One crew per part of the job: its size (people working at once) and how many are available. */
const CREWS: Record<string, { name: string; size: number; max: number }> = {
  PRE: { name: 'Procurement and Expediting', size: 2, max: 14 }, SITE: { name: 'Civil Crew', size: 30, max: 60 }, SUB: { name: 'Utility and Substation Crew', size: 16, max: 32 },
  SHELL: { name: 'Structure and Envelope Crew', size: 60, max: 120 }, ELEC: { name: 'Electricians', size: 45, max: 100 }, MECH: { name: 'Mechanical and Controls Crew', size: 30, max: 70 },
  DH1: { name: 'Data Hall Fit-Out Crew', size: 30, max: 100 }, DH2: { name: 'Data Hall Fit-Out Crew', size: 30, max: 100 }, CX: { name: 'Commissioning Agents', size: 24, max: 48 }, TURN: { name: 'Closeout Crew', size: 15, max: 30 },
}
/** Equipment and materials in millions of US dollars, on top of the labor: about $600 million in all, or $10 million a megawatt. */
const MATERIAL_MUSD: Record<string, number> = {
  P1020: 14, P1030: 28, P1035: 0.2, P1040: 53, P1050: 48, P1060: 42, P1070: 26,
  S2010: 6, S2020: 14, S2030: 2, S2035: 0.6, S2040: 5, U2510: 8, U2520: 2, U2530: 9, C3010: 22, C3020: 26, C3030: 12, C3040: 18,
  E4010: 16, E4020: 4, E4030: 12, E4040: 8, E4045: 3, E4047: 0.5, E4050: 11, E4060: 30, M5010: 34, M5020: 6, M5030: 5, M5035: 1, M5050: 18,
  D6005: 1, D6010: 9, D6020: 14, D6510: 17, D6520: 14, X7010: 2, X7020: 4, X7030: 5, X7040: 4, T8020: 7, T8030: 2,
}
const LABOR_RATE = 96 // dollars an hour, loaded

/** Work actually done, in work days from Notice to Proceed: [started, finished]. Everything else had not finished by the last data date. */
const ACTUALS: Record<string, [start: number, finish?: number]> = {
  M1000: [0, 0], P1010: [0, 43], P1020: [0], P1030: [0], P1040: [0, 268], P1050: [0, 246], P1060: [0, 249], P1070: [43, 272],
  S2010: [43, 71], S2020: [71, 117], S2030: [117, 140], S2040: [211, 245], U2510: [71, 119],
  C3010: [71, 124], C3020: [124, 168], C3030: [168, 199], C3040: [168, 211], C3050: [211, 211],
  E4010: [211, 249], E4030: [270], E4040: [249, 278], E4045: [278], E4050: [279],
  M5010: [211, 271], M5020: [271, 290], M5030: [291], M5035: [290], M5050: [292], D6005: [299],
}

interface Update {
  version: string
  /** Work days from Notice to Proceed to the data date */
  at: number
  /** Remaining work days reported on that date for the work under way */
  remaining: Record<string, number>
  /** What the scheduler changed in this update; each change stays in the later ones */
  revise?: (rows: Row[]) => Row[]
}
const edit = (rows: Row[], code: string, change: Partial<Row>) => rows.map(r => (r.code === code ? { ...r, ...change } : r))
const after = (rows: Row[], code: string, row: Row) => rows.flatMap(r => (r.code === code ? [r, row] : [r]))

const UPDATES: Update[] = [
  { version: 'Baseline', at: 0, remaining: {} },
  {
    version: 'Update 1', at: 260,
    remaining: { P1020: 43, P1030: 28, P1040: 8, P1070: 12, E4040: 17, M5010: 10 },
    revise: rows => edit(rows, 'T8030', { preds: [['T8020'], ['S2040']] }),
  },
  {
    version: 'Update 2', at: 280,
    remaining: { P1020: 21, P1030: 24, E4030: 20, E4045: 23, E4050: 34, M5020: 11 },
    revise: rows => edit(rows, 'E4060', { dur: 30 }),
  },
  {
    version: 'Update 3', at: 300,
    // The switchgear slipped again and drives ready for service; the transformers land today.
    remaining: { P1020: 1, P1030: 13, E4030: 8, E4045: 3, E4050: 12, M5030: 14, M5035: 5, M5050: 41, D6005: 9 },
    revise: rows => {
      let r = after(rows, 'P1030', { code: 'P1035', name: 'Switchgear Breaker Retest and Release', wbs: 'PRE', dur: 5, preds: [['P1030']] })
      r = after(r, 'S2030', { code: 'S2035', name: 'Second Fiber Entrance to Meet-Me Room (CO-006)', wbs: 'SITE', dur: 15, preds: [['S2030']] })
      r = edit(r, 'E4020', { preds: [['E4010'], ['P1035']] })
      r = edit(r, 'D6020', { preds: [['D6010'], ['D6005'], ['S2030'], ['S2035']] })
      return edit(r, 'T8020', { preds: [['X7040', 'SS', 5], ['D6520']] })
    },
  },
]
/** Field work that cost more than planned; the equipment was bought at a fixed price. */
const OVERRAN = new Set(['S2020', 'C3010', 'E4030', 'E4050', 'M5050'])
const CURRENT = UPDATES[UPDATES.length - 1]

const pad = (n: number) => String(n).padStart(2, '0')
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
const nth = (y: number, m: number, weekday: number, n: number) => { const d = new Date(Date.UTC(y, m, 1)); d.setUTCDate(1 + ((weekday - d.getUTCDay() + 7) % 7) + 7 * (n - 1)); return d }
/** The holidays a US job calendar carries, on the day they are observed. */
function holidaysOf(y: number): string[] {
  const observed = (m: number, day: number) => { const d = new Date(Date.UTC(y, m, day)); d.setUTCDate(day + (d.getUTCDay() === 6 ? -1 : d.getUTCDay() === 0 ? 1 : 0)); return d }
  const memorial = nth(y, 4, 1, 5); if (memorial.getUTCMonth() !== 4) memorial.setUTCDate(memorial.getUTCDate() - 7)
  const thanks = nth(y, 10, 4, 4), friday = new Date(thanks); friday.setUTCDate(friday.getUTCDate() + 1)
  return [observed(0, 1), memorial, observed(6, 4), nth(y, 8, 1, 1), thanks, friday, observed(11, 25)].map(iso)
}
const holidays = new Map<number, Set<string>>()
function isHoliday(d: Date): boolean {
  const day = iso(d)
  // New Year's Day on a Saturday is observed in the year before, so the next year's list counts too.
  return [d.getUTCFullYear(), d.getUTCFullYear() + 1].some(y => { if (!holidays.has(y)) holidays.set(y, new Set(holidaysOf(y))); return holidays.get(y)!.has(day) })
}
const isWork = (d: Date) => d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !isHoliday(d)
function shift(from: Date, workdays: number): Date {
  const d = new Date(from); let left = Math.abs(workdays); const step = workdays < 0 ? -1 : 1
  while (!isWork(d)) d.setUTCDate(d.getUTCDate() + step)
  while (left > 0) { d.setUTCDate(d.getUTCDate() + step); if (isWork(d)) left-- }
  return d
}

interface Timing { es: number; ef: number; ls: number; lf: number; rem: number; status: 'TK_Complete' | 'TK_Active' | 'TK_NotStart' }

/**
 * The dates P6 would calculate for these rows at a data date (retained logic, 5-day calendar), as work-day
 * indexes. `contract` holds the Finish On or Before date of ready for service and the project's Must Finish By.
 */
function schedule(rows: Row[], at: number, remaining: Record<string, number>, contract: { rfs: number; finish: number } | null): Map<string, Timing> {
  const byCode = new Map(rows.map(r => [r.code, r]))
  // Predecessors first, whatever order the list is written in.
  const ordered: Row[] = []
  const visit = (r: Row) => { if (ordered.includes(r)) return; r.preds.forEach(([c]) => visit(byCode.get(c)!)); ordered.push(r) }
  rows.forEach(visit)
  const m = new Map<string, Timing>()
  for (const r of ordered) {
    const done = at > 0 ? ACTUALS[r.code] : undefined
    if (done && done[1] != null && done[1] <= at) { m.set(r.code, { es: done[0], ef: done[1], ls: done[0], lf: done[1], rem: 0, status: 'TK_Complete' }); continue }
    const rem = done && done[0] < at ? remaining[r.code] : undefined
    if (done && rem != null) { m.set(r.code, { es: done[0], ef: at + rem, ls: 0, lf: Infinity, rem, status: 'TK_Active' }); continue }
    const es = r.preds.reduce((v, [c, type = 'FS', lag = 0]) => Math.max(v, (type === 'SS' ? m.get(c)!.es : m.get(c)!.ef) + lag), at)
    m.set(r.code, { es, ef: es + r.dur, ls: 0, lf: Infinity, rem: r.dur, status: 'TK_NotStart' })
  }
  const end = contract?.finish ?? Math.max(...[...m.values()].map(t => t.ef))
  for (const r of [...ordered].reverse()) {
    const t = m.get(r.code)!
    if (t.status === 'TK_Complete') continue
    let lf = t.lf === Infinity ? end : t.lf
    if (r.code === 'T8010' && contract) lf = Math.min(lf, contract.rfs)
    t.lf = lf; t.ls = lf - t.rem
    for (const [c, type = 'FS', lag = 0] of r.preds) {
      const p = m.get(c)!
      if (p.status !== 'TK_Complete') p.lf = Math.min(p.lf, type === 'SS' ? t.ls - lag + p.rem : t.ls - lag)
    }
  }
  return m
}

/** Share of an activity's work that is done, from the days worked and the days left. */
const doneShare = (t: Timing, at: number) => (t.status === 'TK_Complete' ? 1 : t.status === 'TK_NotStart' ? 0 : Math.max(0.05, Math.min(0.95, (at - t.es) / (at - t.es + t.rem))))

export interface SampleFile { version: string; fileName: string; xer: string; dataDate: string }

export interface DataCenterSample {
  fileName: string
  /** P6 XER text */
  xer: string
  dataDate: string
  requiredDate: string
  documents: { title: string; docType: 'meeting' | 'email' | 'daily_report' | 'contract' | 'specification'; text: string }[]
  /** A delay event for the time impact analysis, matching item 1 of the meeting minutes */
  delayEvent: { title: string; description: string; responsibility: 'third_party'; eventStart: string; notifiedOn: string; fragnet: { activities: { code: string; name: string; duration: number }[]; relationships: { from: string; to: string; type: 'FS'; lag: number }[] } }
  register: { kind: 'risk' | 'issue' | 'pco' | 'change_order'; title: string; owner: string; dueInDays: number; impactDays: number | null; activityCodes: string[] }[]
}

/** Updated this morning (on a weekend or a holiday: the work day before), so yesterday's actuals are in. */
const dataDateOf = (today: string) => { const dd = new Date(`${today.slice(0, 10)}T00:00:00Z`); while (!isWork(dd)) dd.setUTCDate(dd.getUTCDate() - 1); return dd }
const IDS = ROWS.map(r => r.code)
const BASE = schedule(ROWS, 0, {}, null)

/** The sample's P6 files in order: the baseline, then each monthly update, the last one dated today. */
export function dataCenterSeries(today: string): SampleFile[] {
  const start = shift(dataDateOf(today), -CURRENT.at)
  let rows = ROWS
  return UPDATES.map(u => { rows = u.revise ? u.revise(rows) : rows; return xerOf(rows, u, start) })
}

function xerOf(rows: Row[], u: Update, start: Date): SampleFile {
  const bl = BASE
  const dd = shift(start, u.at)
  const dayAt = (i: number) => iso(shift(start, i))
  const begins = (i: number) => `${dayAt(i)} 08:00`
  const ends = (i: number) => `${dayAt(Math.max(0, i - 1))} 17:00` // work on [es, ef) ends the evening before index ef
  // The contract dates are the baseline ones: ready for service for Data Hall 1, then substantial completion.
  const rfs = bl.get('T8010')!.ef
  const required = dayAt(rfs - 1)
  const cur = schedule(rows, u.at, u.remaining, { rfs, finish: bl.get('T8040')!.ef })
  // Work added after the baseline has no baseline dates: P6 shows its planned dates.
  const planned = (code: string) => bl.get(code) ?? cur.get(code)!

  const wbsId = (w: string) => 20 + WBS.findIndex(x => x[0] === w)
  // Ids keep their value from one file to the next, as they do in one P6 database.
  const taskId = (code: string) => (IDS.indexOf(code) >= 0 ? 5000 + IDS.indexOf(code) : 6000 + rows.filter(r => !IDS.includes(r.code)).findIndex(r => r.code === code))
  const shiftBlock = '(0||0(s|08:00|f|12:00)())(0||1(s|13:00|f|17:00)())'
  // P6 stores a holiday as the day number counted from 12/30/1899.
  const years = [0, 1, 2, 3].map(n => start.getUTCFullYear() + n)
  const off = years.flatMap(holidaysOf).sort().map(d => Math.round((Date.parse(d) - Date.UTC(1899, 11, 30)) / 86_400_000))
  const clndr = `(0||CalendarData()((0||DaysOfWeek()((0||1()())${[2, 3, 4, 5, 6].map(d => `(0||${d}()(${shiftBlock}))`).join('')}(0||7()())))(0||Exceptions()(${off.map((d, i) => `(0||${i}(d|${d})())`).join('')}))))`
  const L: string[] = []
  const table = (name: string, fields: string[], rows: (string | number)[][]) => { L.push(`%T\t${name}`, `%F\t${fields.join('\t')}`, ...rows.map(r => `%R\t${r.join('\t')}`)) }
  L.push(`ERMHDR\t19.12\t${iso(dd)}\tProject\tadmin\tadmin\tdbxDatabaseNoName\tProject Management\tUSD`)
  table('CALENDAR', ['clndr_id', 'default_flag', 'clndr_name', 'proj_id', 'base_clndr_id', 'last_chng_date', 'clndr_type', 'day_hr_cnt', 'week_hr_cnt', 'month_hr_cnt', 'year_hr_cnt', 'rsrc_private', 'clndr_data'],
    [[100, 'Y', '5 Day x 8h', '', '', '', 'CA_Base', 8, 40, 172, 2000, 'N', clndr]])
  table('PROJECT', ['proj_id', 'proj_short_name', 'clndr_id', 'plan_start_date', 'plan_end_date', 'scd_end_date', 'last_recalc_date'],
    [[1, DC_SAMPLE_NAME, 100, `${iso(start)} 00:00`, `${dayAt(bl.get('T8040')!.ef - 1)} 17:00`, ends(cur.get('T8040')!.ef), `${iso(dd)} 00:00`]])
  table('SCHEDOPTIONS', ['schedoptions_id', 'proj_id', 'sched_retained_logic', 'sched_progress_override'], [[1, 1, 'Y', 'N']])
  table('PROJWBS', ['wbs_id', 'proj_id', 'obs_id', 'seq_num', 'proj_node_flag', 'status_code', 'wbs_short_name', 'wbs_name', 'parent_wbs_id'],
    [[10, 1, '', '', 'Y', '', 'DC60', DC_SAMPLE_NAME, ''], ...WBS.map(([id, name], i) => [20 + i, 1, '', i + 1, 'N', '', id, name, 10])])
  table('TASK', ['task_id', 'proj_id', 'wbs_id', 'clndr_id', 'phys_complete_pct', 'complete_pct_type', 'task_type', 'status_code', 'task_code', 'task_name', 'total_float_hr_cnt', 'free_float_hr_cnt', 'remain_drtn_hr_cnt', 'target_drtn_hr_cnt', 'cstr_date', 'act_start_date', 'act_end_date', 'late_start_date', 'late_end_date', 'early_start_date', 'early_end_date', 'target_start_date', 'target_end_date', 'cstr_type', 'driving_path_flag'],
    rows.map(r => {
      const b = planned(r.code), c = cur.get(r.code)!
      const type = r.ms === 'start' ? 'TT_Mile' : r.ms === 'finish' ? 'TT_FinMile' : 'TT_Task'
      const at = (i: number, end: boolean) => (r.ms === 'start' ? begins(i) : r.ms === 'finish' || end ? ends(i) : begins(i))
      const isRfs = r.code === 'T8010', open = c.status !== 'TK_Complete'
      const floatHours = open ? (c.lf - c.ef) * 8 : ''
      return [taskId(r.code), 1, wbsId(r.wbs), 100, Math.round(100 * doneShare(c, u.at)), 'CP_Phys', type, c.status, r.code, r.name, floatHours, '', c.rem * 8, r.dur * 8,
        isRfs ? `${required} 17:00` : '',
        c.status === 'TK_NotStart' ? '' : at(c.es, false), open ? '' : at(c.ef, true),
        open ? at(c.ls, false) : '', open ? at(c.lf, true) : '', open ? at(c.status === 'TK_Active' ? u.at : c.es, false) : '', open ? at(c.ef, true) : '',
        at(b.es, false), at(b.ef, true), isRfs ? 'CS_MEOB' : '', '']
    }))
  let n = 0
  table('TASKPRED', ['task_pred_id', 'task_id', 'pred_task_id', 'proj_id', 'pred_proj_id', 'pred_type', 'lag_hr_cnt'],
    rows.flatMap(r => r.preds.map(([c, type = 'FS', lag = 0]) => [++n, taskId(r.code), taskId(c), 1, 1, `PR_${type}`, lag * 8])))
  // Resources and costs: one crew per activity, with budget, actual and remaining cost, so resource loading and earned value have data.
  const crewIds = [...new Set(Object.values(CREWS).map(c => c.name))]
  const rid = (w: string) => 900 + crewIds.indexOf(CREWS[w].name)
  table('CURRTYPE', ['curr_id', 'decimal_digit_cnt', 'curr_symbol', 'decimal_symbol', 'curr_type', 'curr_short_name', 'base_exch_rate'], [[1, 2, '$', '.', 'US Dollar', 'USD', 1]])
  table('RSRC', ['rsrc_id', 'rsrc_short_name', 'rsrc_name', 'rsrc_type'], crewIds.map((nm, i) => [900 + i, nm.split(' ')[0].toUpperCase(), nm, 'RT_Labor']))
  table('RSRCRATE', ['rsrc_rate_id', 'rsrc_id', 'max_qty_per_hr', 'cost_per_qty', 'start_date'], crewIds.map((nm, i) => [950 + i, 900 + i, Math.max(...Object.values(CREWS).filter(c => c.name === nm).map(c => c.max)), LABOR_RATE, `${iso(start)} 00:00`]))
  let ar = 0
  table('TASKRSRC', ['taskrsrc_id', 'task_id', 'proj_id', 'rsrc_id', 'target_qty', 'target_qty_per_hr', 'remain_qty', 'remain_qty_per_hr', 'act_reg_qty', 'act_ot_qty', 'target_cost', 'act_reg_cost', 'act_ot_cost', 'remain_cost'],
    rows.filter(r => !r.ms).map(r => {
      const c = cur.get(r.code)!, crew = CREWS[r.wbs]
      const hours = r.dur * 8 * crew.size, remHours = c.rem * 8 * crew.size
      const done = doneShare(c, u.at)
      const budget = hours * LABOR_RATE + (MATERIAL_MUSD[r.code] ?? 0) * 1_000_000
      // The overrun shows in the actual and the remaining cost; the baseline is the budget.
      const late = u.at === 0 ? 1 : OVERRAN.has(r.code) ? 1.08 : 1.01
      const actual = Math.round(budget * done * late), remain = Math.round(budget * (1 - done) * late)
      return [++ar, taskId(r.code), 1, rid(r.wbs), hours, crew.size, remHours, c.status === 'TK_Complete' ? 0 : crew.size, Math.round(hours * done), 0, Math.round(budget), actual, 0, remain]
    }))
  L.push('%E')

  return { version: u.version, fileName: `Hyperscale-Data-Center-60MW-${u.version.replace(' ', '-')}.xer`, xer: L.join('\r\n') + '\r\n', dataDate: iso(dd) }
}

export function dataCenterSample(today: string): DataCenterSample {
  const dd = dataDateOf(today)
  const start = shift(dd, -CURRENT.at)
  const required = iso(shift(start, BASE.get('T8010')!.ef - 1))
  const files = dataCenterSeries(today)
  const now = files[files.length - 1]
  const us = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`
  const last = iso(shift(dd, -1))
  return {
    fileName: now.fileName, xer: now.xer, dataDate: now.dataDate, requiredDate: required,
    documents: [
      { title: `OAC meeting minutes ${us(last)}`, docType: 'meeting', text: [
        `Owner-Architect-Contractor meeting, ${us(last)}. Attendees: owner's representative, general contractor, electrical subcontractor, commissioning agent.`,
        'Item 1. The electrical subcontractor reported that the medium-voltage switchgear will be delayed by 3 weeks because the vendor failed the factory breaker test. A revised ship date is expected Friday.',
        'Item 2. The utility has not confirmed the energization date. The interconnect outage window is at risk if the transformers are not set this month.',
        'Item 3. The owner requested additional hot-aisle containment in Data Hall 2; the contractor will price it as a change order and expects it to add 5 days to the containment work.',
        'Item 4. The commissioning agent will issue the Level 3 pre-functional checklists by next Wednesday.',
        'Item 5. Next meeting same time next week.',
      ].join('\n\n') },
      { title: 'Email: generator fuel system inspection', docType: 'email', text: [
        'From: mechanical subcontractor project manager. To: general contractor superintendent. Subject: Generator fuel system inspection.',
        'The fire marshal inspection of the generator fuel system is on hold pending the revised tank venting detail from the engineer. We cannot fill the tanks until it passes.',
        'We will have the remaining four generators set by end of next week if the crane stays on site.',
      ].join('\n\n') },
      { title: `Daily field report ${us(last)}`, docType: 'daily_report', text: [
        `Daily field report, ${us(last)}. Weather clear. 212 workers on site.`,
        'Busway installation in Data Hall 1 continued on rows A through D. CRAH units 9 through 14 were set.',
        'The crew started Data Hall 1 containment and cable tray in row A ahead of the busway.',
        'BMS controls pulling is behind schedule in the electrical rooms because the conduit was not released; the crew lost 2 days.',
        'No safety incidents.',
      ].join('\n\n') },
      { title: 'Contract excerpt: time and schedule', docType: 'contract', text: [
        'ARTICLE 8. TIME.',
        '8.2 The Contractor shall give the Owner written notice of any delay or change affecting the Contract Time within seven (7) days of the event giving rise to it. Failure to give notice waives the claim.',
        '8.4 If Ready for Service of Data Hall 1 is not achieved by the required date, the Contractor shall pay liquidated damages of $50,000 per day for each calendar day of delay.',
        '8.6 The Contractor shall submit an updated schedule monthly with each application for payment.',
        '8.7 Float is not for the exclusive use of either party and belongs to the project.',
      ].join('\n\n') },
      { title: 'Specification 21 13 00 and 28 31 00 excerpt', docType: 'specification', text: [
        'SECTION 21 13 00. Each data hall and electrical room shall be protected by a double-interlock pre-action sprinkler system.',
        'SECTION 28 31 00. Provide aspirating smoke detection (VESDA) in each data hall, tied to the fire alarm system, and test it before the integrated systems test.',
      ].join('\n\n') },
    ],
    delayEvent: {
      title: 'Switchgear: three more weeks after the failed factory breaker test', responsibility: 'third_party', eventStart: last, notifiedOn: last,
      description: 'The vendor failed the factory breaker test and expects three more weeks (meeting minutes, item 1). Modeled as added work between fabrication and the retest.',
      fragnet: {
        activities: [{ code: 'TIA-01', name: 'Vendor correction after failed breaker test', duration: 15 }],
        relationships: [{ from: 'P1030', to: 'TIA-01', type: 'FS', lag: 0 }, { from: 'TIA-01', to: 'P1035', type: 'FS', lag: 0 }],
      },
    },
    register: [
      { kind: 'risk', title: 'Utility has not confirmed the energization date', owner: 'Owner’s representative', dueInDays: 10, impactDays: 10, activityCodes: ['U2530'] },
      { kind: 'issue', title: 'Generator fuel system inspection on hold for the venting detail', owner: 'Mechanical subcontractor', dueInDays: -2, impactDays: null, activityCodes: ['E4030'] },
      { kind: 'pco', title: 'PCO-014 Additional hot-aisle containment in Data Hall 2', owner: 'General contractor', dueInDays: 7, impactDays: 5, activityCodes: ['D6520'] },
      { kind: 'change_order', title: 'CO-006 Second fiber entrance for the meet-me room', owner: 'Owner', dueInDays: 14, impactDays: null, activityCodes: ['S2030'] },
    ],
  }
}
