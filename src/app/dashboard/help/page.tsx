'use client'

// How RunF9 calculates, written for someone who knows P6. Every statement here describes the code: the CPM engine
// (src/lib/planning/cpm.ts), the importers (src/lib/parsers), the exporters (src/lib/export) and the AI gateway
// (src/lib/llm/provider.ts). When one of those changes what a scheduler would see, change the line here too.

import { Button, PageHeader } from '@/components/ui'
import { openHelp } from '@/components/HelpPanel'

const CALC: [string, string][] = [
  ['Dates', 'RunF9 recalculates every file that has logic and reports its own dates and float. The dates in your file are kept beside them, and an upload says where the two differ. A file without relationships keeps its listed dates, with no float and no critical path.'],
  ['Data date', 'Remaining work is scheduled from the data date. Nothing not yet done is placed before it.'],
  ['Progress', 'Retained logic or progress override, taken from the P6 scheduling options in the file. Retained logic is used when the file does not say. You can change it under Analysis tools, How RunF9 schedules this file. The P6 option Actual Dates is not modeled: retained logic is used, and the upload says so.'],
  ['Calendars', 'Each activity runs on its own calendar, with its work week and holidays. Hours are converted to work days, and dates are whole days.'],
  ['Lags', 'Counted on the predecessor’s calendar, the P6 default. FS, SS, FF and SF links, with lags and leads.'],
  ['Constraints', 'Start and Finish On, On or Before, and On or After work as in P6. Mandatory Start and Finish override logic, as in P6; RunF9 then also shows the finish logic alone would give.'],
  ['Total float', 'The lesser of start float and finish float, in work days on the activity’s calendar (finish float once work has started). It is measured to the project’s Must Finish By date when the file has one, otherwise to the latest early finish. Must Finish By can make it negative.'],
  ['Critical', 'An open activity with total float of zero or less. Finished work, level of effort and WBS summaries are never critical.'],
  ['Longest path', 'Traced back from the latest finish through the links that drive each date, whatever the float. P6’s longest path stops at a mandatory constraint that sets a date. RunF9 flags that constraint and traces the driving path on through it, to the logic behind it.'],
  ['Baseline', 'One baseline is used for variance, missed tasks and BEI, and it is named on the Overview under Why this status. It can be the one you chose for the project, an earlier upload, the P6 baseline inside the file, or the file’s own target dates.'],
]

const FILES: { name: string; reads: string; writes: string }[] = [
  { name: 'Primavera P6 (.xer)', reads: 'Activities, WBS, logic, calendars, primary constraints, progress, resources, costs and the project baseline when it was exported with the file.', writes: 'Your original file with RunF9’s dates and float written in. Codes, UDFs and notebooks come back as they were.' },
  { name: 'Primavera P6 (.xml)', reads: 'The same as XER.', writes: 'Exports as XER, built from what RunF9 read.' },
  { name: 'Microsoft Project (.xml)', reads: 'Tasks, links, calendars, constraints, deadlines, progress, resources and Baseline (0). A .mpp file must be saved as XML first.', writes: 'Project XML. It has no setting for retained logic, so check the calculation options there.' },
  { name: 'Excel or CSV', reads: 'The columns you have: ID, name, duration, dates and predecessors. Without predecessors there is no float.', writes: 'A P6-style layout, an import workbook, a 3-week look-ahead, or CSV. These leave out calendars; the P6 layout has no logic.' },
  { name: 'PDF, Word or PowerPoint', reads: 'The activity table, as printed. Check the count: a picture of a schedule carries no logic.', writes: 'Not written back. Reports download separately.' },
]

const NOT_SENT = [
  'Anything at all, when AI is off for your organization. Dates, checks, comparisons and reports work without it.',
  'Projects marked CUI or classified, when the model is outside your network.',
  'Interview answers marked “Can’t share”.',
  'Document passages that contain instructions aimed at an AI.',
  'Site photos, voice notes and phone positions.',
]

const LIMITS = [
  'Dates are whole days. Work shorter than a day, shifts and hours of the day are rounded, so a chain of very short activities can differ from P6.',
  'Only the primary constraint is used. Secondary constraints and As Late As Possible are reported at import, not applied.',
  'One project per file. Other projects in an XER are listed but not read, and links to them are skipped.',
  'Resource dependent activities follow their activity calendar, not the resource’s calendar.',
  'Activity codes, UDFs and resource curves are kept in your file but not analyzed.',
  'P6 can define critical by longest path or by a float limit. RunF9 uses total float of zero or less, and shows the longest path separately.',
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
          <p className="mt-3 text-body text-warm-600">Every upload lists what was converted, assumed or left out. Your original file is kept and can be downloaded.</p>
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
