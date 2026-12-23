// The import warning that compares the file's own finish dates and float with RunF9's
// recalculation. Only the fields that differ are listed: by more than one day, or by any working time when
// the schedule is calculated to the minute. Pure, so it is unit tested.

import type { SourceType } from '@/lib/db'
import type { KeptReason, RecalcDifference, RecalcField, ScheduleAnalysis } from './schedule-analysis'
import { fmtDate, fmtDay } from '@/lib/format'

const DAY = 86_400_000
const dayGap = (a: string, b: string) => Math.abs(Math.round((Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / DAY))

/** A date of the file and RunF9's beside it; with their times when they fall on the same day. */
export function datePair(file: string, runf9: string): [string, string] {
  const timed = file.slice(0, 10) === runf9.slice(0, 10) && file.length > 10 && runf9.length > 10
  return [file, runf9].map(x => fmtDate(x) + (timed ? ` ${x.slice(11, 16)}` : '')) as [string, string]
}

/** What differs for one activity, in plain words; empty when nothing does (more than 1 day apart, or as the comparison to the minute found). */
export function describeDifference(d: RecalcDifference): string {
  const parts: string[] = []
  const date = (key: RecalcField, label: string, f: string | null | undefined, p: string | null | undefined) => {
    if (!f || !p || !(d.differs ? d.differs.includes(key) : dayGap(f, p) > 1)) return
    const [file, runf9] = datePair(f, p)
    parts.push(`${label} file ${file} / RunF9 ${runf9}`)
  }
  date('start', 'start', d.fileStart, d.runf9Start)
  date('finish', 'finish', d.fileFinish, d.runf9Finish)
  date('lateStart', 'late start', d.fileLateStart, d.runf9LateStart)
  date('lateFinish', 'late finish', d.fileLateFinish, d.runf9LateFinish)
  if (d.fileFloat != null && d.runf9Float != null && (d.differs ? d.differs.includes('float') : Math.abs(d.fileFloat - d.runf9Float) > 1)) parts.push(`float file ${d.fileFloat}d / RunF9 ${d.runf9Float}d`)
  return parts.length ? `${d.code}: ${parts.join(', ')}` : ''
}

type Recalc = NonNullable<ScheduleAnalysis['recalc']>
/**
 * A comparison stored before started work was left out of the early-start check (P6 writes its remaining
 * start there, RunF9 its actual start): those differences are dropped, and activities with no other
 * difference no longer count. `started` = codes of activities with an actual start.
 */
export function withoutStartedStarts(recalc: Recalc | null | undefined, started: ReadonlySet<string>): Recalc | null {
  if (!recalc || recalc.precision) return recalc ?? null
  const samples = recalc.samples.map(s => (started.has(s.code) ? { ...s, fileStart: null } : s)).filter((s, i) => s === recalc.samples[i] || !!describeDifference(s))
  return { ...recalc, samples, differing: recalc.differing - (recalc.samples.length - samples.length) }
}

/** An upload an earlier version stored that could not be brought up to date just now. */
export const NOT_CURRENT_NOTE = 'An earlier version of RunF9 stored this upload, and it could not be read again from its original file just now. These dates are calculated from what was stored then and can differ from the file. Open the project again in a few minutes.'
const KEPT_WHY: Record<Exclude<KeptReason, 'built' | 'incomplete'>, string> = {
  no_original: 'RunF9 has no copy of its original file',
  unreachable: 'the original file could not be fetched from your cloud storage',
  unreadable: 'its original file could not be read again',
  fewer: 'RunF9 now finds fewer activities in its original file than were stored',
  other_schedule: 'most of its stored activities are not in the original file as RunF9 reads it now',
  in_use: 'activities that edits, risk inputs, delay events or a master schedule refer to are no longer found in its original file',
}
/** What can change it. Where the same bytes always give the same answer, reading them again is not offered. */
const NEXT_STEP: Partial<Record<KeptReason, string>> = {
  unreadable: ' To correct it, upload a new export of this schedule.',
  fewer: ' To see the file as RunF9 reads it now, choose "Use the new reading" on the Overview.',
  other_schedule: ' Upload the file again and choose the project to add it as RunF9 reads it now.',
  in_use: ' Once nothing refers to them any more, read the original file again on the Overview.',
}
export const rereadActions = (a: Pick<ScheduleAnalysis, 'reread'>): { again: boolean; accept: boolean } => {
  const reason = a.reread?.from === 'stored' ? a.reread.reason : null
  return { again: reason === 'unreachable' || reason === 'in_use', accept: reason === 'fewer' }
}
/** What the dates of an upload rest on when an earlier version stored it and its original file could not be used; null when it was read again, or never needed it. */
export function rereadNote(a: Pick<ScheduleAnalysis, 'reread'> & Partial<Pick<ScheduleAnalysis, 'mustFinishBy'>>, sourceType?: SourceType | null): string | null {
  if (a.reread?.from !== 'stored') return null
  const { reason, at, found, finishMoved } = a.reread
  if (reason === 'built' && finishMoved === false) return `This schedule was built in RunF9 with an earlier version. Its float was calculated again on ${fmtDay(at)}${a.mustFinishBy ? ' against the required finish in the plan' : ''}; its forecast finish did not change.`
  if (reason === 'built') return `This schedule was built in RunF9 with an earlier version. Its dates and float were calculated again on ${fmtDay(at)} and moved.`
  if (reason === 'incomplete') return 'Part of this upload is missing: an earlier version of RunF9 did not finish storing it. Delete it and upload the file again.'
  const lost = sourceType === 'p6_xer' || sourceType === 'p6_xml' || sourceType === 'ms_xml' ? ` That version kept whole days only, so part-day durations and lags${sourceType === 'p6_xml' ? ', and calendar holidays,' : ''} may be missing and the dates can differ from ${sourceType === 'ms_xml' ? 'MS Project' : 'P6'}.` : ''
  return `This forecast was calculated on ${fmtDay(at)} from what an earlier version of RunF9 stored, because ${reason === 'fewer' && found ? `RunF9 now finds only ${found} activit${found === 1 ? 'y' : 'ies'} in its original file, fewer than were stored` : KEPT_WHY[reason]}.${lost}${NEXT_STEP[reason] ?? ''}`
}

/** Notes about how RunF9 calculated the dates (src/lib/planning/complete-schedule.ts). */
const CALC_NOTE = /^(RunF9 recalculated all|The file did not include calculated dates|This file has no activity relationships|RunF9 could not recalculate)/
/** Notes that describe the file's own dates, only true when read from the uploaded file itself. */
const FILE_CALC_NOTE = /^(RunF9 recalculated all|The file did not include calculated dates)/
const DIFF_NOTE = /open activities have (a finish (date )?or total float|dates or total float) in the file that differs?/

/**
 * The import notes shown for a stored schedule: the notes recorded at upload, plus the calculation
 * note from this read only when upload recorded none (and, once RunF9 has analyzed the file, never
 * one that would describe RunF9's stored dates as "the file's"). The file-vs-RunF9 comparison is
 * rebuilt from the stored samples so older uploads lose the misleading wording. No duplicates.
 */
export function importNotes(stored: string[], loadNote: string | null, analyzedBefore: boolean, recalc: Parameters<typeof recalcWarning>[0]): string[] {
  const out: string[] = []
  for (const w of stored) {
    const text = DIFF_NOTE.test(w) ? recalcWarning(recalc) : w
    if (text && !out.includes(text)) out.push(text)
  }
  if (loadNote && !out.some(w => CALC_NOTE.test(w)) && !(analyzedBefore && FILE_CALC_NOTE.test(loadNote))) out.unshift(loadNote)
  return out
}

export function recalcWarning(recalc: { compared: number; differing: number; samples: RecalcDifference[]; precision?: 'minute' } | null | undefined): string | null {
  if (!recalc || recalc.differing <= 0) return null
  const examples = recalc.samples.map(describeDifference).filter(Boolean).slice(0, 3)
  return `${recalc.differing} of ${recalc.compared} open activities have dates or total float in the file that differ from RunF9's recalculation${recalc.precision ? '' : ' by more than 1 day'}${examples.length ? ` (e.g. ${examples.join('; ')})` : ''}; the QA/QC report lists every one.`
}
