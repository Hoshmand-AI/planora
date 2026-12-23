'use client'

// How RunF9 calculates, written for someone who knows P6. Every statement here describes the code: the CPM engine
// (src/lib/planning/cpm.ts, options in cpm-input.ts), the baseline (src/lib/analysis/baseline.ts), the contract milestone
// (src/lib/analysis/finish-milestone.ts, src/lib/planning/contract-target.ts), the importers (src/lib/parsers), the exporters (src/lib/export) and the AI gateway
// (src/lib/llm/provider.ts). When one of those changes what a scheduler would see, change the line here too.

import { Button, PageHeader } from '@/components/ui'
import { openHelp } from '@/components/HelpPanel'

const CALC: [string, string][] = [
  ['Dates', 'RunF9 recalculates every file that has logic and reports its own dates and float. An upload says where the file’s own dates differ, and Export, Excel, file vs RunF9 dates lists every difference. A file without relationships keeps its listed dates, with no float and no critical path.'],
  ['Hours', 'P6 and MS Project files are calculated to the minute, on the working hours each calendar gives for each weekday and exception: ten-hour shifts, short Fridays, nights, 24-hour work. Screens show dates without the time, and days of duration and float to two decimals, in the calendar’s hours per day as P6 shows them. Spreadsheets, PDF and Word files are calculated in whole work days, except RunF9’s own Excel for import workbook, which keeps the exact hours.'],
  ['Data date', 'Remaining work is scheduled from the data date, at the time of day in the file. Nothing not yet done is placed before it. When a spreadsheet, PDF or Word file reports progress and has no data date, RunF9 asks for it.'],
  ['Progress', 'Retained logic or progress override, taken from the P6 scheduling options in the file. Retained logic is used when the file does not say. You can change it under Analysis tools, How RunF9 schedules this file.'],
  ['Suspended work', 'The remaining work of a suspended activity starts on its resume date.'],
  ['Calendars', 'Each activity runs on its own calendar, with its work week, shifts, holidays and exceptions.'],
  ['Lags', 'Counted on the calendar the P6 file names: predecessor (the P6 default), successor, project default or 24-hour. MS Project lags are counted on the successor’s calendar, and elapsed lags around the clock. FS, SS, FF and SF links, with lags and leads.'],
  ['Constraints', 'Start and Finish On, On or Before, and On or After work as in P6, for the primary and the secondary constraint. Mandatory Start and Finish override logic, as in P6; RunF9 then also shows the finish logic alone would give. A secondary constraint beside a mandatory one is not used.'],
  ['Other projects', 'Work that waits for another project is held at the external early start in the file. Without one, it is held at the other project’s own dates when that project is in the file, else at the early start P6 gave it. Work that another project waits for is limited only by the external late finish in the file. Without one, the link is not followed, float can be larger than in P6, and the upload says so. When the file’s options say to ignore other projects, nothing is held.'],
  ['Total float', 'The lesser of start float and finish float, in work days on the activity’s calendar (finish float once work has started). It is measured to the project’s Must Finish By date when the file has one, otherwise to the latest early finish. Must Finish By, a late constraint or an external late finish can make it negative.'],
  ['Critical', 'Open work that meets the file’s own definition in P6: total float at or below its limit, or being on the longest path. Without one, total float of zero or less. The Overview says which is used. Finished work, level of effort and WBS summaries are never critical.'],
  ['Longest path', 'Traced back from the latest finish through the links that drive each date, whatever the float. P6’s longest path stops at a mandatory constraint that sets a date. RunF9 flags that constraint and traces the driving path on through it, to the logic behind it. The Longest path filter on the Gantt chart shows its open work.'],
  ['Float paths', 'Analysis tools lists the five chains closest to moving the contract milestone. Path 1 drives it; each next path shows how many work days it can slip first. On the Gantt chart, Trace what drives this shows the driving chain into any open activity.'],
  ['Contract milestone', 'The forecast, baseline variance, recovery and risk are measured on one milestone. RunF9 picks a completion milestone by its name, finish constraint and place in the logic, and the Overview names it. The required date is that milestone’s Finish On, Finish On or Before or Mandatory Finish date. Without one it is the file’s Must Finish By, which the last activity must meet, as in P6: the days late, recovery and chance of meeting it are then those of the last activity. When the milestone has its own date and the last activity misses Must Finish By, the Overview says that too. You can change the milestone and the required date on the Overview. A date entered there is held against the milestone and does not change float.'],
  ['Baseline', 'One baseline is used for variance, missed tasks and BEI, and the Overview names it under Why this status. In order: the upload you chose or labelled Baseline, the P6 baseline inside the file, the project’s first upload, then the file’s own baseline or target dates.'],
]

const FILES: { name: string; reads: string; writes: string }[] = [
  { name: 'Primavera P6 (.xer)', reads: 'Activities, WBS, logic, calendars, constraints, progress, suspend and resume dates, external dates, scheduling options, resources, costs, and the project baseline when it was exported with the file. An XER that was cut off is refused unless you choose to import what is there.', writes: 'Your original file with RunF9’s dates and float written in. Codes, UDFs and notebooks come back as they were.' },
  { name: 'Primavera P6 (.xml)', reads: 'The same as XER.', writes: 'Exports as XER, built from what RunF9 read: level of effort activities, codes, UDFs and notebooks are left out.' },
  { name: 'Microsoft Project (.xml)', reads: 'Tasks, links, calendars, constraints, deadlines, progress, resources and Baseline (0). A manually scheduled task gets a Start On or After constraint at its date. A .mpp file must be saved as XML first.', writes: 'Project XML. It has no setting for retained logic, so check the calculation options there.' },
  { name: 'Excel or CSV', reads: 'The columns you have: ID, name, duration, dates, progress and predecessors. Summary rows become the WBS. The upload says which sheet was read and how dates and durations were understood. Without predecessors there is no float.', writes: 'A P6-style layout (no logic), an import workbook, a 3-week look-ahead, or CSV. P6 and MS Project do not read calendars from the import workbook: set them there.' },
  { name: 'PDF, Word or PowerPoint', reads: 'The activity table, as printed. Check the count: a picture of a schedule carries no logic.', writes: 'A PDF Gantt when the schedule has relationships. Without them: the 3-week look-ahead and the original file. Written reports download as PDF or Word.' },
]

const NOT_SENT = [
  'Anything at all, when AI is off for your organization. Dates, checks, comparisons and reports work without it.',
  'Projects marked CUI or classified, when the model is outside your network. A marking on one upload covers the whole project.',
  'Interview answers marked “Can’t share”.',
  'Document passages that contain instructions aimed at an AI.',
  'Site photos, voice notes and phone positions.',
]

const LIMITS = [
  'As Late As Possible is reported at import, not applied: the activity is scheduled as soon as possible.',
  'Expected finish dates are reported, not applied: the remaining duration is used.',
  'The P6 progress option Actual Dates is not modeled: retained logic is used, and the upload says so.',
  'Holidays that a P6 calendar only inherits from its base calendar are not read. The calendar’s own work week and exceptions are used.',
  'Uploads made by an earlier version are read again from the original file RunF9 kept. Where that file cannot be used, the dates come from what was stored then, and the Overview says so and what to do.',
  'Resource dependent activities follow their activity calendar, not the resource’s calendar. RunF9 does not level resources when it recalculates.',
  'One project per file. When an XER or P6 XML holds several, RunF9 asks which to import; links from the others become external dates, and links to them are not followed: only an external late finish in the file limits float there.',
  'MS Project elapsed durations are converted to work days, five for every seven calendar days.',
  'Activity codes, UDFs and resource curves are kept in your original file but not analyzed.',
  'The delay windows split movement by recalculating each update. They support a forensic opinion; they are not one.',
]

const SECTIONS = [['dates', 'Dates and float'], ['files', 'What each file carries'], ['ai', 'What is never sent to AI'], ['limits', 'Known limits']] as const

function Card({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="scroll-mt-16 rounded-[14px] border border-warm-200 bg-white p-5 md:p-6">
      <h2 id={`${id}-h`} className="mb-3 text-heading font-semibold text-ink">{title}</h2>
      {children}
    </section>
  )
}
const Bullets = ({ items }: { items: string[] }) => <ul className="max-w-[80ch] list-disc space-y-2 pl-5 text-body text-warm-700">{items.map(x => <li key={x}>{x}</li>)}</ul>

export default function HelpPage() {
  return (
    <>
      <PageHeader>
        <div className="flex flex-wrap items-start justify-between gap-3 pb-4">
          <div className="min-w-0">
            <h1 className="page-title">How RunF9 calculates</h1>
            <nav aria-label="On this page" className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-body">
              {SECTIONS.map(([id, label]) => <a key={id} href={`#${id}`} className="font-medium text-accent-600 hover:underline">{label}</a>)}
            </nav>
          </div>
          <Button variant="secondary" onClick={openHelp}>Ask us a question</Button>
        </div>
      </PageHeader>
      <div className="mx-auto max-w-6xl space-y-5 px-5 py-6 md:px-8">
        <Card id="dates" title="Dates and float">
          <dl className="divide-y divide-warm-200 text-body">
            {CALC.map(([term, text]) => (
              <div key={term} className="grid gap-x-6 gap-y-0.5 py-3 first:pt-0 last:pb-0 md:grid-cols-[9rem_minmax(0,1fr)]">
                <dt className="font-semibold text-ink">{term}</dt>
                <dd className="max-w-[80ch] text-warm-700">{text}</dd>
              </div>
            ))}
          </dl>
        </Card>
        <Card id="files" title="What each file carries">
          <dl className="divide-y divide-warm-200 text-body">
            {FILES.map(f => (
              <div key={f.name} className="grid gap-x-6 gap-y-1 py-3 first:pt-0 md:grid-cols-[13rem_minmax(0,1fr)_minmax(0,1fr)]">
                <dt className="font-semibold text-ink">{f.name}</dt>
                <dd className="text-warm-700"><span className="font-medium text-ink">Read: </span>{f.reads}</dd>
                <dd className="text-warm-700"><span className="font-medium text-ink">Written: </span>{f.writes}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 max-w-[80ch] text-body text-warm-600">Every upload lists what was converted, assumed or left out. Your original file is kept and can be downloaded. Exports keep the file’s own WBS. The PDF Gantt, P6, MS Project, CSV, P6-style Excel, import workbook and IPMDAR exports need relationships between the activities. The monthly update package, under Export, puts the narrative, PDF Gantt, comparison with the previous update, look-ahead and schedule file in one ZIP.</p>
        </Card>
        <Card id="ai" title="What is never sent to AI">
          <Bullets items={NOT_SENT} />
          <p className="mt-3 max-w-[80ch] text-body text-warm-700">AI writes words and suggests changes. It never sets a date: dates, float and checks come from the calculation above.</p>
        </Card>
        <Card id="limits" title="Known limits"><Bullets items={LIMITS} /></Card>
      </div>
    </>
  )
}
