'use client'

// The project overview's first answer: will we finish on time? The forecast finish, how it compares with the
// required date (or the baseline when there is none), and a ribbon from the start to the forecast. The answer is
// set at the section-heading size: the page title above it stays the largest text on the page.

import { fmtDate } from '@/lib/format'
import { countedTo, isStale, staleNote } from '@/lib/analysis/data-age'
import { lateOn, measuredName, missedBy, type FinishPosition } from '@/lib/analysis/finish-position'

type Status = 'on_track' | 'attention' | 'at_risk' | 'complete' | 'no_baseline'

// The verdict is a pill in the palette's status colors (status text on its tint, AA contrast);
// with nothing to compare against it is plain muted text.
const PILL: Record<Status, string> = {
  at_risk: 'bg-status-at-risk-bg text-status-at-risk', attention: 'bg-status-attention-bg text-status-attention',
  on_track: 'bg-status-on-track-bg text-status-on-track', complete: 'bg-status-complete-bg text-status-complete', no_baseline: 'text-warm-600',
}
// Ribbon marks (palette): progress to the data date in blue with a dark tick, target grey, forecast lighter blue.
const FORECAST = '#4A82D6', TARGET = '#5C5C5C', DATA_DATE = '#2B63C1'

const day = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000
const plural = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'day' : 'days'}`

export function FinishHero({ status, position: p, projectStart, dataDate, reason, note, withEdits, action }: {
  status: Status
  /** The one source of the dates and days shown here (src/lib/analysis/finish-position.ts); null while it loads */
  position: FinishPosition | null
  projectStart: string | null
  dataDate: string | null
  reason?: string | null
  note?: string | null
  /** The same finish with the edits made in RunF9, when they move it, and whose it is when there are two */
  withEdits?: { date: string; who: string | null } | null
  /** The form that sets the milestone and the required date, beside the dates it changes */
  action?: React.ReactNode
}) {
  const now = new Date()
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  // The date held against the required date leads: the milestone's, or the last activity's for a Must Finish By.
  const lead = p?.lead ?? null, beside = p?.beside ?? null
  const forecast = lead?.date ?? null
  // An old file cannot say what is late today, so its days are counted to its data date and its age is said (data-age.ts).
  const asOf = countedTo(dataDate, todayIso)
  const age = dataDate && status !== 'complete' && isStale(dataDate, todayIso) ? staleNote(dataDate, todayIso) : null
  const late1 = p ? lateOn(p, asOf) : { days: null, overdue: false }
  const target = p?.required ? { label: 'Required', date: p.required.date } : p?.baseline ? { label: 'Baseline', date: p.baseline.date } : null
  // Required date or baseline: the days are always this forecast against that date.
  const diff = p?.required ? late1.days : p?.baseline ? p.baseline.days : null
  const what = target?.label === 'Required' ? 'the required' : 'the baseline finish'
  // A required date that has passed with the work unfinished: the file still shows the old date, so the days are counted to today.
  const overdue = late1.overdue
  const verdict = status === 'complete' ? 'The project is complete.'
    : !p ? ''
    : diff == null ? (forecast ? 'No required date or baseline to compare with yet.' : 'No forecast finish yet.')
    : overdue ? `Required ${fmtDate(target!.date)}, not finished`
    : diff > 0 ? `${plural(diff)} after ${what} ${fmtDate(target!.date)}`
    : diff < 0 ? `${plural(-diff)} ahead of ${what} ${fmtDate(target!.date)}`
    : `On ${what} ${fmtDate(target!.date)}`
  // Said of an old file, the comparison is the one it made at its data date.
  const asOfText = age && p?.required && diff != null ? `, as of ${fmtDate(dataDate)}` : ''
  const pill = diff == null && status !== 'complete' ? PILL.no_baseline : p?.required && status !== 'complete' ? (diff! > 0 ? PILL.at_risk : p.projectMissed ? PILL.attention : PILL.on_track) : PILL[status]
  const today = overdue ? asOf : null
  // Ribbon: start to the latest of forecast, target, last activity and data date (and today, when the required date has passed).
  const start = projectStart?.slice(0, 10) ?? null
  const dd = dataDate?.slice(0, 10) ?? null
  const otherDate = beside?.date ?? null, otherLabel = beside?.last ? 'Last activity' : 'Milestone'
  const ends = [forecast, target?.date, otherDate, dd, today].filter((d): d is string => !!d).map(day)
  const lo = start ? day(start) : null
  const hi = ends.length ? Math.max(...ends) : null
  const span = lo != null && hi != null && hi > lo ? hi - lo : null
  const at = (iso: string) => span ? Math.max(0, Math.min(100, ((day(iso) - lo!) / span) * 100)) : 0
  const late = target && forecast && diff != null && diff > 0

  return (
    <section aria-labelledby="finish-h" className="rise-in rounded-[14px] border border-warm-200 bg-white text-ink p-5 md:p-6">
      {/* The answer is this section's heading, the first thing under the page title: the forecast finish, with the verdict
          beside it (under it on a phone). A date that has already passed is not an answer, so then it is how late the work is. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="finish-h" className="text-heading font-semibold tabular-nums">
          {overdue ? `${plural(diff!)} overdue` : <><span className="font-normal text-warm-600">{beside && lead ? `${lead.activity?.name ?? 'Last activity'}${lead.finished ? ' finished' : ''}` : lead?.finished ? 'Finished' : 'Forecast finish'}</span> {forecast ? fmtDate(forecast) : '—'}</>}
        </h2>
        {verdict && <p role="status" className={`text-body font-semibold leading-snug ${pill === PILL.no_baseline ? '' : 'rounded-lg px-2.5 py-1'} ${pill}`}>{verdict}{asOfText}</p>}
      </div>
      {/* The milestone and the last activity finish on different days: both said and named, so neither is mistaken for the other. */}
      {beside && <p className="mt-2 text-body text-warm-600">{lead?.last ? <>{measuredName(beside.activity)} {beside.finished ? 'finished' : 'is forecast'} </> : 'Last activity '}<span className="font-semibold tabular-nums text-ink">{fmtDate(beside.date)}</span>{!lead?.last && beside.activity ? ` (${beside.activity.code} ${beside.activity.name})` : ''}{p?.projectMissed ? <>, <span className="font-semibold text-status-at-risk">{missedBy(p.projectMissed)}</span></> : ''}.</p>}
      {!beside && p?.projectMissed && <p className="mt-2 text-body font-semibold text-status-at-risk">Also {missedBy(p.projectMissed)}.</p>}
      {age && <p className="mt-2 text-body font-medium text-status-attention leading-relaxed max-w-3xl">{age}</p>}
      {withEdits && <p className="mt-2 text-body text-warm-600">With the edits made in RunF9{withEdits.who ? `, ${withEdits.who} finishes` : ':'} <span className="font-semibold tabular-nums text-ink">{fmtDate(withEdits.date)}</span>. The dates here are the schedule as submitted.</p>}
      {/* One line of explanation; the rest is under "Why this status". */}
      {overdue ? <p className="mt-2 text-body text-warm-600 leading-relaxed max-w-3xl">The schedule still shows {fmtDate(forecast!)}, a date that has passed.{age ? '' : ' Upload an update or record progress to get a real forecast.'}</p>
        : reason && <p className="mt-2 text-body text-warm-600 leading-relaxed max-w-3xl">{reason}</p>}
      {note && <p className="mt-2 text-body text-warm-600 leading-relaxed max-w-3xl">{note}</p>}

      {span != null && (
        <div className="mt-5">
          <div className="relative h-2.5 rounded-full bg-warm-200" aria-hidden="true">
            {/* Blue to the data date (done), green from there to the finish (remaining), red past the required date. */}
            {dd && (forecast || target) && <div className="absolute inset-y-0 rounded-r-full bg-bar-todo" style={{ left: `${at(dd)}%`, right: `${100 - at(late ? target!.date : (forecast ?? target!.date))}%` }} />}
            {dd && <div className="grow-x absolute inset-y-0 left-0 rounded-full bg-bar-done" style={{ width: `${at(dd)}%` }} />}
            {late && <div className="absolute inset-y-0 rounded-r-lg bg-bar-critical" style={{ left: `${at(target!.date)}%`, right: `${100 - at(today ?? forecast!)}%` }} />}
            {dd && <Tick left={at(dd)} color="#262626" />}
            {target && <Tick left={at(target.date)} color={TARGET} />}
            {forecast && !today && <Tick left={at(forecast)} color={FORECAST} />}
            {otherDate && !today && <Tick left={at(otherDate)} color="#A3A3A3" />}
            {today && <Tick left={at(today)} color="#262626" />}
          </div>
          <dl className="mt-3 grid grid-cols-2 sm:flex sm:flex-wrap gap-x-6 gap-y-2 text-body">
            {start && <Item label="Start" date={start} dot="#A3A3A3" />}
            {dd && <Item label="Data date" date={dd} dot={DATA_DATE} />}
            {target && <Item label={target.label} date={target.date} dot={TARGET} />}
            {forecast && !today && <Item label={lead?.finished ? 'Finished' : beside && lead?.last ? 'Last activity' : 'Forecast'} date={forecast} dot={FORECAST} />}
            {otherDate && !today && <Item label={otherLabel} date={otherDate} dot="#A3A3A3" />}
            {today && <Item label="Today" date={today} dot="#A64848" />}
          </dl>
        </div>
      )}
      {action}
    </section>
  )
}

function Tick({ left, color }: { left: number; color: string }) {
  return <span className="absolute -top-1 h-[18px] w-[3px] -translate-x-1/2 rounded-full" style={{ left: `${left}%`, background: color }} />
}

function Item({ label, date, dot }: { label: string; date: string; dot: string }) {
  // On a phone the label sits above its date, so four items make an even two-by-two grid; on a wide screen they run in a line.
  return (
    <div className="grid grid-cols-[8px_1fr] items-center gap-x-1.5 sm:flex">
      <span aria-hidden="true" className="h-2 w-2 rounded-full max-sm:row-span-2" style={{ background: dot }} />
      <dt className="text-warm-600 whitespace-nowrap">{label}</dt>
      <dd className="font-semibold tabular-nums whitespace-nowrap max-sm:col-start-2">{fmtDate(date)}</dd>
    </div>
  )
}
