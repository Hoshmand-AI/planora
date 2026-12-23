// Rules applied when a schedule is uploaded or re-tagged: progress mode from the file, firm-history
// inclusion, and update-series consistency. Pure (dates in text are MM/DD/YYYY), so unit tested.

import type { ProgressMode } from './types'
import { historyInclusionWarning, isAsBuilt, type UploadOrigin } from './history-selection'
import { fmtDate } from '@/lib/format'

const MODE_LABEL: Record<ProgressMode, string> = { retained: 'Retained Logic', override: 'Progress Override' }

/**
 * Progress mode for an upload: the scheduler's explicit choice, else the file's own P6 setting
 * (SCHEDOPTIONS), else Retained Logic (P6's default). Warns when the choice differs from the file.
 */
export function resolveProgressMode(chosen: ProgressMode | null | undefined, fileMode: ProgressMode | null | undefined): { mode: ProgressMode; warning: string | null } {
  if (chosen && fileMode && chosen !== fileMode) {
    return { mode: chosen, warning: progressModeWarning(chosen, fileMode) }
  }
  return { mode: chosen ?? fileMode ?? 'retained', warning: null }
}

/** Warning when the progress mode RunF9 schedules with differs from the file's own setting (null when not). */
export function progressModeWarning(chosen: ProgressMode, fileMode: ProgressMode | null | undefined): string | null {
  if (!fileMode || chosen === fileMode) return null
  return `The file was scheduled in P6 with ${MODE_LABEL[fileMode]}, but RunF9 is scheduling it with ${MODE_LABEL[chosen]}, so out-of-sequence work and float can differ from P6. The P6 export carries the ${MODE_LABEL[chosen]} setting.`
}

export interface HistoryDecision {
  inHistory: boolean
  historyOverride: boolean
  warnings: string[]
}

/**
 * Whether an upload calibrates firm history:
 *  - a re-imported RunF9 export or a third-party schedule: never by default;
 *  - otherwise as-built schedules (every activity except LOE / WBS summaries has an actual finish) by default;
 *  - an explicit inHistory=true on a schedule that is not as-built is kept with a warning, and only
 *    counts when `override` is also set (the explicit "include anyway").
 */
export function decideHistory(input: {
  requested: boolean | null
  override?: boolean
  origin: UploadOrigin | null
  runf9Export: boolean
  workCount: number
  openCount: number
}): HistoryDecision {
  const warnings: string[] = []
  const asBuilt = isAsBuilt(input)
  if (input.runf9Export) {
    warnings.push('This file is a RunF9 export re-imported (it was produced by RunF9), so it is not used for firm history: its durations are RunF9\'s own, not the project\'s record.')
    return { inHistory: false, historyOverride: false, warnings }
  }
  if (input.origin === 'third_party') {
    if (input.requested) warnings.push('Third-party schedules do not calibrate firm history; only your own projects do. It was left out of firm history.')
    return { inHistory: false, historyOverride: false, warnings }
  }
  const inHistory = input.requested ?? asBuilt
  const historyOverride = inHistory && !asBuilt && !!input.override
  if (inHistory && !asBuilt) {
    const w = historyInclusionWarning(input, historyOverride)
    if (w) warnings.push(w)
  }
  return { inHistory, historyOverride, warnings }
}

interface SeriesMember { id: string; version: string; dataDate: string | null; uploadedAt: string; projectType: string | null; region: string | null; grossSqft: number | null }

/** Latest upload of the series (by upload time) other than `exceptId`. */
const latestOf = (series: SeriesMember[], exceptId?: string) =>
  series.filter(s => s.id !== exceptId).reduce<SeriesMember | null>((m, s) => (!m || Date.parse(s.uploadedAt) > Date.parse(m.uploadedAt) ? s : m), null)

/**
 * Project tags for a new upload of a series: what the upload states, else what the latest earlier
 * upload of the same project carries (a later update rarely repeats the facility type).
 */
export function inheritSeriesProfile(series: SeriesMember[], given: { projectType: string | null; region: string | null; grossSqft: number | null }): { projectType: string | null; region: string | null; grossSqft: number | null; inherited: string[] } {
  const prev = latestOf(series)
  const inherited: string[] = []
  const pick = <T>(k: 'projectType' | 'region' | 'grossSqft', v: T | null): T | null => {
    if (v !== null && v !== undefined && v !== '') return v
    const p = prev?.[k] as T | null | undefined
    if (p !== null && p !== undefined) { inherited.push(k); return p }
    return null
  }
  return { projectType: pick('projectType', given.projectType), region: pick('region', given.region), grossSqft: pick('grossSqft', given.grossSqft), inherited }
}

/** The label of an upload that turns out to be older than what the project already has. */
export const EARLIER_LABEL = 'Earlier update'
const isEarlierLabel = (version: string) => version.startsWith(EARLIER_LABEL)

/**
 * The label of an upload whose version was not typed: `first` for a project's first upload, then Update 1, 2…; an
 * upload dated before the project's newest one is an "Earlier update", never the next number, and does not count as one.
 */
export function automaticVersion(series: Pick<SeriesMember, 'version' | 'dataDate'>[], dataDate: string | null, first = 'Baseline'): string {
  if (!series.length) return first
  const day = dataDate?.slice(0, 10)
  if (day && series.some(s => s.dataDate && s.dataDate.slice(0, 10) > day)) {
    return series.some(s => isEarlierLabel(s.version)) ? `${EARLIER_LABEL} (${fmtDate(day)})` : EARLIER_LABEL
  }
  const numbered = series.map(s => Number(/^update (\d{1,4})$/i.exec(s.version.trim())?.[1] ?? 0))
  return `Update ${Math.max(series.filter(s => !isEarlierLabel(s.version)).length, ...numbered.map(n => n + 1))}`
}

/**
 * Which upload to open after one is added: the new one, unless it is an older update of the project that is open.
 * Adding last month's file must not make last month the current state.
 */
export function openAfterUpload<T extends { projectKey?: string | null; workspaceId?: string | null; dataDate?: string | null }>(open: T | null, added: T): T {
  const same = !!open && !!added.projectKey && open.projectKey === added.projectKey && (open.workspaceId ?? null) === (added.workspaceId ?? null)
  return same && open!.dataDate && added.dataDate && added.dataDate.slice(0, 10) < open!.dataDate.slice(0, 10) ? open! : added
}

/**
 * Warning when a new upload's data date is earlier than (or equal to) one already in the series: the
 * series is read in data-date order, so an out-of-order upload changes which update is "previous".
 */
export function seriesDataDateWarning(series: SeriesMember[], dataDate: string | null, version: string): string | null {
  if (!dataDate) return null
  const later = series.filter(s => s.dataDate && s.dataDate.slice(0, 10) > dataDate.slice(0, 10))
  if (later.length) {
    const top = later.reduce((m, s) => (s.dataDate! > m.dataDate! ? s : m))
    // RunF9 already labelled it as what it is, so there is nothing to check.
    if (isEarlierLabel(version)) return `This file's data date, ${fmtDate(dataDate)}, is earlier than "${top.version}" (${fmtDate(top.dataDate)}), so it was added as an earlier update.`
    return `Out of order: this upload's data date ${fmtDate(dataDate)} is earlier than ${later.length === 1 ? `"${top.version}"` : `${later.length} uploads already in this series (latest "${top.version}"`} (data date ${fmtDate(top.dataDate)}${later.length === 1 ? '' : ')'}). The series is ordered by data date, so "${version}" sits before ${later.length === 1 ? 'it' : 'them'} in comparisons and trends; check the version label and data date.`
  }
  const same = series.find(s => s.dataDate && s.dataDate.slice(0, 10) === dataDate.slice(0, 10))
  if (same) return `"${same.version}" in this series has the same data date (${fmtDate(dataDate)}); comparisons between them show no progress period.`
  return null
}
