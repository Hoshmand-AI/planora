// One mistyped date, a hand-made "Active" column and a group title above a single activity: small things in ordinary
// files that changed every date, took work out, or filed it under the wrong heading.
import { describe, expect, it } from 'vitest'
import { parseSpreadsheet } from './excel-parser'
import type { ParsedSchedule } from './types'

const csv = (...rows: string[]) => parseSpreadsheet(Buffer.from(rows.join('\n')), 't.csv', 's')
const dates = (p: ParsedSchedule) => p.activities.map(a => [a.earlyStart, a.earlyFinish])
const record = (p: ParsedSchedule, field: string) => p.exceptions!.records.find(r => r.field === field)

describe('one mistyped date does not turn the file round', () => {
  const HEAD = 'Activity ID,Activity Name,Duration,Start,Finish'
  it('keeps month/day when the durations fit it, and names the impossible date', async () => {
    const p = await csv(HEAD, 'A1,a,5,3/2/2026,3/6/2026', 'A2,b,5,3/9/2026,31/3/2026', 'A3,c,5,4/6/2026,4/10/2026')
    expect(dates(p)[0]).toEqual(['2026-03-02', '2026-03-06'])
    expect(dates(p)[2]).toEqual(['2026-04-06', '2026-04-10'])
    expect(p.activities[1].earlyStart).toBe('2026-03-09')
    expect(p.warnings[0]).toMatch(/month\/day\/year, because that order fits the durations\. 31\/3\/2026 can only be day\/month\/year/)
    expect(p.exceptions!.records.some(r => r.severity === 'loss' && r.examples.some(e => e.includes('31/3/2026')))).toBe(true)
  })
  it('and the other way round for a day/month file', async () => {
    const p = await csv(HEAD, 'A1,a,5,2/3/2026,6/3/2026', 'A2,b,5,9/3/2026,3/31/2026', 'A3,c,5,6/4/2026,10/4/2026')
    expect(dates(p)[0]).toEqual(['2026-03-02', '2026-03-06'])
    expect(dates(p)[2]).toEqual(['2026-04-06', '2026-04-10'])
  })
  it('a real day/month file stays one, also when its durations fit neither order', async () => {
    const p = await csv(HEAD, 'A1,a,5,02/03/2026,06/03/2026', 'A2,b,5,09/03/2026,13/03/2026', 'A3,c,5,06/04/2026,10/04/2026')
    expect(dates(p)[0]).toEqual(['2026-03-02', '2026-03-06'])
    const hours = await csv(HEAD, 'A1,a,40,02/03/2026,06/03/2026', 'A2,b,40,09/03/2026,13/03/2026', 'A3,c,40,06/04/2026,10/04/2026')
    expect(dates(hours)[0]).toEqual(['2026-03-02', '2026-03-06'])
  })
})

describe('an Active column', () => {
  const rows = ['A1,a,5,3/2/2026,3/6/2026,N', 'A2,b,5,3/9/2026,3/13/2026,Y', 'A3,c,5,3/16/2026,3/20/2026,N']
  it('takes nothing out of a sheet that is not from MS Project', async () => {
    const p = await csv('Activity ID,Activity Name,Duration,Start,Finish,Active', ...rows)
    expect(p.activities).toHaveLength(3)
    expect(record(p, 'Column "Active"')).toMatchObject({ disposition: 'dropped', count: 3 })
    expect(p.warnings.join('\n')).toMatch(/2 rows marked No were imported as work/)
  })
  it('leaves inactive MS Project tasks out, as a loss', async () => {
    const p = await csv('ID,Active,Task Mode,Task Name,Duration,Start,Finish', '1,Yes,Auto Scheduled,a,5 days,3/2/2026,3/6/2026', '2,No,Auto Scheduled,b,5 days,3/9/2026,3/13/2026')
    expect(p.activities.map(a => a.name)).toEqual(['a'])
    expect(record(p, 'Active')).toMatchObject({ severity: 'loss', count: 1, examples: ['b'] })
  })
  it('rows numbered 1, 2, 3 are a sign of MS Project too', async () => {
    const p = await csv('ID,Active,Task Name,Duration', '1,Yes,a,5 days', '2,No,b,5 days')
    expect(p.activities.map(a => a.name)).toEqual(['a'])
  })
  it('so are its own durations and dates, without an ID column', async () => {
    const own = ['No,a,5 days,Mon 3/2/26,Fri 3/6/26,0%', 'Yes,b,5 days,Mon 3/9/26,Fri 3/13/26,0%']
    const p = await csv('Active,Task Name,Duration,Start,Finish,% Complete', ...own)
    expect(p.activities.map(a => a.name)).toEqual(['b'])
    expect(record(p, 'Active')).toMatchObject({ severity: 'loss', count: 1, examples: ['a'] })
    // With coded IDs, or ordinary durations and dates, the sheet can be from anywhere: the work stays in, and the note does not say where it is from.
    const coded = await csv('Active,Activity ID,Task Name,Duration,Start,Finish', 'No,A1,a,5 days,Mon 3/2/26,Fri 3/6/26', 'Yes,A2,b,5 days,Mon 3/9/26,Fri 3/13/26')
    const plain = await csv('Active,Task Name,Duration,Start,Finish', 'No,a,5,3/2/26,3/6/26', 'Yes,b,5,3/9/26,3/13/26')
    for (const s of [coded, plain]) {
      expect(s.activities).toHaveLength(2)
      expect(s.warnings.join('\n')).toMatch(/nothing else in this sheet shows that it comes from there\. If it does, add the ID column/)
    }
  })
})

describe('group titles of one kind are read alike', () => {
  it('a title above one activity, after one above two', async () => {
    const p = await csv('Activity ID,Activity Name,Duration,Start,Finish', 'Phase 1,,10,3/2/2026,3/13/2026', 'A1,a,5,3/2/2026,3/6/2026', 'A2,b,5,3/9/2026,3/13/2026', 'Phase 2,,5,3/16/2026,3/20/2026', 'A3,c,5,3/16/2026,3/20/2026')
    expect(p.activities.map(a => [a.activityId, a.wbs])).toEqual([['A1', 'Phase 1'], ['A2', 'Phase 1'], ['A3', 'Phase 2']])
    expect(record(p, 'Rows taken as group titles')).toMatchObject({ severity: 'loss', count: 2 })
  })
  it('an activity that only lacks its name stays work when nothing proves a title', async () => {
    const p = await csv('Activity ID,Activity Name,Duration,Start,Finish', 'A1,a,5,3/2/2026,3/6/2026', 'A2,b,5,3/9/2026,3/13/2026', 'Phase 2,,5,3/16/2026,3/20/2026', 'A3,c,5,3/16/2026,3/20/2026')
    expect(p.activities).toHaveLength(4)
  })
})
