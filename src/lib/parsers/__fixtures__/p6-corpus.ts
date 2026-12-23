// Small XERs as P6 writes them, each with the dates P6 calculates worked out by hand (see the comment on
// each case). The files carry those dates in P6's own fields, so an import can be checked three ways: the
// calculation gives them, the comparison with the file finds nothing, and an export gives the file back.
//
// Written by its own few lines rather than by RunF9's exporter, so a mistake there cannot hide here.

type Row = Record<string, string | number>
const table = (name: string, rows: Row[]) => {
  if (!rows.length) return ''
  const fields = [...new Set(rows.flatMap(r => Object.keys(r)))]
  return [`%T\t${name}`, `%F\t${fields.join('\t')}`, ...rows.map(r => `%R\t${fields.map(f => r[f] ?? '').join('\t')}`)].join('\r\n') + '\r\n'
}
export const xerOf = (tables: Record<string, Row[]>, end = true) =>
  `ERMHDR\t19.12\t2026-01-05\tProject\tadmin\tadmin\tdbx\tProject Management\tUSD\r\n${Object.entries(tables).map(([n, r]) => table(n, r)).join('')}${end ? '%E\r\n' : ''}`

/** One week of P6 clndr_data: each day's periods as "08:00-12:00 13:00-17:00" (Sunday first), and exceptions by serial day number. */
export function clndr(week: string[], exceptions: Record<number, string> = {}): string {
  const spans = (t: string) => t.split(' ').filter(Boolean).map((p, i) => { const [s, f] = p.split('-'); return `(0||${i}(s|${s}|f|${f})())` }).join('')
  return `(0||CalendarData()((0||DaysOfWeek()(${week.map((t, d) => `(0||${d + 1}()(${spans(t)}))`).join('')}))(0||VIEW(ShowTotal|Y)())(0||Exceptions()(${Object.entries(exceptions).map(([d, t], i) => `(0||${i}(d|${d})(${spans(t)}))`).join('')}))))`
}
const day = '08:00-12:00 13:00-17:00', ten = '07:00-12:00 12:30-17:30', nine = '07:00-12:00 12:30-16:30'
const cal = (id: number, name: string, hoursPerDay: number, week: string[], exceptions?: Record<number, string>): Row =>
  ({ clndr_id: id, default_flag: 'N', clndr_name: name, day_hr_cnt: hoursPerDay, clndr_data: clndr(week, exceptions) })
export const FIVE = cal(1, '5x8', 8, ['', day, day, day, day, day, ''])
/** Ten-hour shifts Monday to Thursday, with P6's default setting of 8 hours per day */
export const TEN = cal(2, '4x10', 8, ['', ten, ten, ten, ten, '', ''])
export const NINES = cal(3, '9-9-9-9-4', 8, ['', nine, nine, nine, nine, '07:00-11:00', ''])
export const ALWAYS = cal(4, '24x7', 8, Array(7).fill('00:00-00:00'))
/** Nights from Monday 19:00 to Friday 05:00; P6 keeps each shift as two parts, before and after midnight */
export const NIGHT = cal(5, 'Nights', 10, ['', '19:00-00:00', '00:00-05:00 19:00-00:00', '00:00-05:00 19:00-00:00', '00:00-05:00 19:00-00:00', '00:00-05:00', ''])

/** Early and late dates as "MM-DD HH:MM" of 2026; float in hours. */
interface Dates { es: string; ef: string; ls: string; lf: string; tf: number; ff: number }
const at = (s: string) => `2026-${s}`
interface TaskIn extends Dates { code: string; cal: Row; hours: number; type?: string; more?: Row }
const task = (id: number, t: TaskIn): Row => ({
  task_id: id, proj_id: 1, wbs_id: 11, clndr_id: t.cal.clndr_id, complete_pct_type: 'CP_Drtn', task_type: t.type ?? 'TT_Task', status_code: 'TK_NotStart', task_code: t.code, task_name: `Work ${t.code}`,
  target_drtn_hr_cnt: t.hours, remain_drtn_hr_cnt: t.hours, total_float_hr_cnt: t.tf, free_float_hr_cnt: t.ff,
  early_start_date: at(t.es), early_end_date: at(t.ef), restart_date: at(t.es), reend_date: at(t.ef),
  late_start_date: at(t.ls), late_end_date: at(t.lf), rem_late_start_date: at(t.ls), rem_late_end_date: at(t.lf), ...t.more,
})
const pred = (id: number, from: number, to: number, type = 'FS', hours = 0): Row => ({ task_pred_id: id, task_id: to, pred_task_id: from, proj_id: 1, pred_proj_id: 1, pred_type: `PR_${type}`, lag_hr_cnt: hours })
const file = (o: { calendar: Row; others?: Row[]; start: string; dataDate?: string; finish: string; tasks: Row[]; preds: Row[]; options?: Row; project?: Row }): Record<string, Row[]> => ({
  CALENDAR: [{ ...o.calendar, default_flag: 'Y' }, ...(o.others ?? [])],
  PROJECT: [{ proj_id: 1, proj_short_name: 'CORPUS', clndr_id: o.calendar.clndr_id, plan_start_date: at(o.start), plan_end_date: '', scd_end_date: at(o.finish), last_recalc_date: at(o.dataDate ?? o.start), critical_drtn_hr_cnt: 0, critical_path_type: 'CT_TotFloat', ...o.project }],
  SCHEDOPTIONS: [{ schedoptions_id: 1, proj_id: 1, sched_retained_logic: 'Y', sched_progress_override: 'N', sched_calendar_on_relationship_lag: 'rcal_Predecessor', ...o.options }],
  PROJWBS: [{ wbs_id: 10, proj_id: 1, seq_num: 1, proj_node_flag: 'Y', wbs_short_name: 'CORPUS', wbs_name: 'Corpus', parent_wbs_id: '' }, { wbs_id: 11, proj_id: 1, seq_num: 10, proj_node_flag: 'N', wbs_short_name: 'W', wbs_name: 'Work', parent_wbs_id: 10 }],
  TASK: o.tasks, TASKPRED: o.preds,
})

export interface CorpusCase {
  name: string
  tables: Record<string, Row[]>
  /** MS Project has a place for everything in it, so that export gives the same dates and float too */
  msp: boolean
}

export const CORPUS: CorpusCase[] = [
  {
    // Mon 5 Jan 07:00. A, 80 h = 8 shifts: 5, 6, 7, 8, 12, 13, 14, 15 Jan. B, 40 h = 4 shifts: 19 to 22 Jan.
    // C, 20 h = 2 shifts: 19, 20 Jan; it may slip 2 shifts (20 h, shown as 2.5 days of 8). Read as 8-hour
    // days, A alone would take 10 shifts and the project would end on 28 Jan.
    name: '4x10 calendar set to 8 hours per day', msp: true,
    tables: file({
      calendar: TEN, start: '01-05 07:00', finish: '01-22 17:30',
      tasks: [
        task(101, { code: 'A', cal: TEN, hours: 80, es: '01-05 07:00', ef: '01-15 17:30', ls: '01-05 07:00', lf: '01-15 17:30', tf: 0, ff: 0 }),
        task(102, { code: 'B', cal: TEN, hours: 40, es: '01-19 07:00', ef: '01-22 17:30', ls: '01-19 07:00', lf: '01-22 17:30', tf: 0, ff: 0 }),
        task(103, { code: 'C', cal: TEN, hours: 20, es: '01-19 07:00', ef: '01-20 17:30', ls: '01-21 07:00', lf: '01-22 17:30', tf: 20, ff: 20 }),
        task(104, { code: 'F', cal: TEN, hours: 0, type: 'TT_FinMile', es: '01-22 17:30', ef: '01-22 17:30', ls: '01-22 17:30', lf: '01-22 17:30', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102), pred(2, 101, 103), pred(3, 102, 104), pred(4, 103, 104)],
    }),
  },
  {
    // A, 40 h: four days of 9 (36 h) and Friday's 4, to Fri 9 Jan 11:00. B, 20 h: 9 + 9 on Mon and Tue, 2 h on
    // Wed 14 Jan, to 09:00. C, 4 h, ends Mon 12 Jan 11:00; from there to Wed 09:00 is 1 + 4 h on Monday, 9 on
    // Tuesday and 2 on Wednesday: 16 h of float. Its late start is 4 h before Wed 09:00: Tue 14:30.
    name: '9-9-9-9-4 week', msp: true,
    tables: file({
      calendar: NINES, start: '01-05 07:00', finish: '01-14 09:00',
      tasks: [
        task(101, { code: 'A', cal: NINES, hours: 40, es: '01-05 07:00', ef: '01-09 11:00', ls: '01-05 07:00', lf: '01-09 11:00', tf: 0, ff: 0 }),
        task(102, { code: 'B', cal: NINES, hours: 20, es: '01-12 07:00', ef: '01-14 09:00', ls: '01-12 07:00', lf: '01-14 09:00', tf: 0, ff: 0 }),
        task(103, { code: 'C', cal: NINES, hours: 4, es: '01-12 07:00', ef: '01-12 11:00', ls: '01-13 14:30', lf: '01-14 09:00', tf: 16, ff: 16 }),
        task(104, { code: 'F', cal: NINES, hours: 0, type: 'TT_FinMile', es: '01-14 09:00', ef: '01-14 09:00', ls: '01-14 09:00', lf: '01-14 09:00', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102), pred(2, 101, 103), pred(3, 102, 104), pred(4, 103, 104)],
    }),
  },
  {
    // A runs around the clock: 264 h = 11 days from Mon 5 Jan 08:00 to Fri 16 Jan 08:00. B, 8 h on the
    // 5x8 calendar, starts that same morning and ends at 17:00.
    name: '24x7 calendar set to 8 hours per day', msp: true,
    tables: file({
      calendar: FIVE, others: [ALWAYS], start: '01-05 08:00', finish: '01-16 17:00',
      tasks: [
        task(101, { code: 'A', cal: ALWAYS, hours: 264, es: '01-05 08:00', ef: '01-16 08:00', ls: '01-05 08:00', lf: '01-16 08:00', tf: 0, ff: 0 }),
        task(102, { code: 'B', cal: FIVE, hours: 8, es: '01-16 08:00', ef: '01-16 17:00', ls: '01-16 08:00', lf: '01-16 17:00', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102)],
    }),
  },
  {
    // A, 25 h: 5 before and 5 after midnight on Mon and Tue nights (20 h), then Wed 19:00 to midnight, which P6
    // writes as Thu 8 Jan 00:00. B, 10 h, goes straight on: 00:00 to 05:00, then Thu 19:00 to midnight.
    name: 'night shift across midnight', msp: true,
    tables: file({
      calendar: NIGHT, start: '01-05 19:00', finish: '01-09 00:00',
      tasks: [
        task(101, { code: 'A', cal: NIGHT, hours: 25, es: '01-05 19:00', ef: '01-08 00:00', ls: '01-05 19:00', lf: '01-08 00:00', tf: 0, ff: 0 }),
        task(102, { code: 'B', cal: NIGHT, hours: 10, es: '01-08 00:00', ef: '01-09 00:00', ls: '01-08 00:00', lf: '01-09 00:00', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102)],
    }),
  },
  {
    // Four 4 h tasks: Mon morning, Mon afternoon, Tue morning, Tue afternoon. Rounded to days: Thu.
    name: 'half-day tasks', msp: true,
    tables: file({
      calendar: FIVE, start: '01-05 08:00', finish: '01-06 17:00',
      tasks: [['01-05 08:00', '01-05 12:00'], ['01-05 13:00', '01-05 17:00'], ['01-06 08:00', '01-06 12:00'], ['01-06 13:00', '01-06 17:00']]
        .map(([es, ef], i) => task(101 + i, { code: `T${i + 1}`, cal: FIVE, hours: 4, es, ef, ls: es, lf: ef, tf: 0, ff: 0 })),
      preds: [pred(1, 101, 102), pred(2, 102, 103), pred(3, 103, 104)],
    }),
  },
  {
    // Lags on the 24-hour calendar. The pour ends Mon 5 Jan 17:00; 168 h later is Mon 12 Jan 17:00, so Strip
    // starts Tue 13 Jan 08:00. Test starts 28 h after the pour started: Tue 6 Jan 12:00, so 13:00 after lunch,
    // and its 8 h end Wed 7 Jan 12:00. From there to Tue 13 Jan 17:00: 4 + 8 + 8 + 8 + 8 = 36 h of float.
    name: 'lags on a 24-hour calendar', msp: true,
    tables: file({
      calendar: FIVE, start: '01-05 08:00', finish: '01-13 17:00', options: { sched_calendar_on_relationship_lag: 'rcal_24Hour' },
      tasks: [
        task(101, { code: 'Pour', cal: FIVE, hours: 8, es: '01-05 08:00', ef: '01-05 17:00', ls: '01-05 08:00', lf: '01-05 17:00', tf: 0, ff: 0 }),
        task(102, { code: 'Strip', cal: FIVE, hours: 8, es: '01-13 08:00', ef: '01-13 17:00', ls: '01-13 08:00', lf: '01-13 17:00', tf: 0, ff: 0 }),
        task(103, { code: 'Test', cal: FIVE, hours: 8, es: '01-06 13:00', ef: '01-07 12:00', ls: '01-13 08:00', lf: '01-13 17:00', tf: 36, ff: 36 }),
      ],
      preds: [pred(1, 101, 102, 'FS', 168), pred(2, 101, 103, 'SS', 28)],
    }),
  },
  {
    // The data date is Fri 13 Mar 17:00, the end of the shift: A's remaining 40 h start Mon 16 Mar 08:00 and end
    // Fri 20 Mar; B's 40 h end Fri 27 Mar. (Read as the start of that Friday, both would be a day early.)
    name: 'data date at 17:00', msp: true,
    tables: file({
      calendar: FIVE, start: '03-02 08:00', dataDate: '03-13 17:00', finish: '03-27 17:00',
      tasks: [
        task(101, { code: 'A', cal: FIVE, hours: 80, es: '03-16 08:00', ef: '03-20 17:00', ls: '03-16 08:00', lf: '03-20 17:00', tf: 0, ff: 0, more: { status_code: 'TK_Active', remain_drtn_hr_cnt: 40, act_start_date: '2026-03-06 08:00' } }),
        task(102, { code: 'B', cal: FIVE, hours: 40, es: '03-23 08:00', ef: '03-27 17:00', ls: '03-23 08:00', lf: '03-27 17:00', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102)],
    }),
  },
  {
    // Work in another project holds A until Wed 1 Apr 08:00 (its 40 h end Tue 7 Apr) and needs it by Fri 3 Apr
    // 17:00: two days (16 h) late. Its late start is 40 h before that: Mon 30 Mar.
    name: 'dates from another project', msp: false,
    tables: file({
      calendar: FIVE, start: '01-05 08:00', finish: '04-14 17:00',
      tasks: [
        task(101, { code: 'A', cal: FIVE, hours: 40, es: '04-01 08:00', ef: '04-07 17:00', ls: '03-30 08:00', lf: '04-03 17:00', tf: -16, ff: 0, more: { external_early_start_date: '2026-04-01 08:00', external_late_end_date: '2026-04-03 17:00' } }),
        task(102, { code: 'B', cal: FIVE, hours: 40, es: '04-08 08:00', ef: '04-14 17:00', ls: '04-08 08:00', lf: '04-14 17:00', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102)],
    }),
  },
  {
    // A stopped on 16 Jan and resumes Mon 2 Mar: its remaining 40 h end Fri 6 Mar, B's 8 h Mon 9 Mar. (From the
    // data date, 19 Jan, A would end on 23 Jan.)
    name: 'suspended work', msp: false,
    tables: file({
      calendar: FIVE, start: '01-05 08:00', dataDate: '01-19 08:00', finish: '03-09 17:00',
      tasks: [
        task(101, { code: 'A', cal: FIVE, hours: 80, es: '03-02 08:00', ef: '03-06 17:00', ls: '03-02 08:00', lf: '03-06 17:00', tf: 0, ff: 0, more: { status_code: 'TK_Active', remain_drtn_hr_cnt: 40, act_start_date: '2026-01-12 08:00', suspend_date: '2026-01-16 17:00', resume_date: '2026-03-02 08:00' } }),
        task(102, { code: 'B', cal: FIVE, hours: 8, es: '03-09 08:00', ef: '03-09 17:00', ls: '03-09 08:00', lf: '03-09 17:00', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102)],
    }),
  },
  {
    // A may not start before Mon 2 Feb and should finish by Tue 3 Feb 17:00: its 40 h end Fri 6 Feb, 3 days (24 h)
    // late. Its late start is 40 h before Tue 3 Feb 17:00: Wed 28 Jan. B follows on Mon 9 Feb.
    name: 'a pair of constraints', msp: true,
    tables: file({
      calendar: FIVE, start: '01-05 08:00', finish: '02-09 17:00',
      tasks: [
        task(101, { code: 'A', cal: FIVE, hours: 40, es: '02-02 08:00', ef: '02-06 17:00', ls: '01-28 08:00', lf: '02-03 17:00', tf: -24, ff: 0, more: { cstr_type: 'CS_MSOA', cstr_date: '2026-02-02 08:00', cstr_type2: 'CS_MEOB', cstr_date2: '2026-02-03 17:00' } }),
        task(102, { code: 'B', cal: FIVE, hours: 8, es: '02-09 08:00', ef: '02-09 17:00', ls: '02-09 08:00', lf: '02-09 17:00', tf: 0, ff: 0 }),
      ],
      preds: [pred(1, 101, 102)],
    }),
  },
  {
    // Exceptions with their own hours: Fri 9 Jan is off (serial 46031) and Sat 10 Jan (46032) is worked 08:00 to
    // 12:00. A, 36 h: Mon to Thu is 32, the last 4 on Saturday morning. B, 8 h, on Mon 12 Jan.
    name: 'a day off and a half Saturday', msp: true,
    tables: (() => {
      const c = cal(1, '5x8 with exceptions', 8, ['', day, day, day, day, day, ''], { 46031: '', 46032: '08:00-12:00' })
      return file({
        calendar: c, start: '01-05 08:00', finish: '01-12 17:00',
        tasks: [
          task(101, { code: 'A', cal: c, hours: 36, es: '01-05 08:00', ef: '01-10 12:00', ls: '01-05 08:00', lf: '01-10 12:00', tf: 0, ff: 0 }),
          task(102, { code: 'B', cal: c, hours: 8, es: '01-12 08:00', ef: '01-12 17:00', ls: '01-12 08:00', lf: '01-12 17:00', tf: 0, ff: 0 }),
        ],
        preds: [pred(1, 101, 102)],
      })
    })(),
  },
]
