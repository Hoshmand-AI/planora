// Provenance for every generated report and spreadsheet export: which file the numbers came from
// (name and SHA-256 of the stored original), which RunF9 release calculated them, with which
// progress mode and calculation settings, and as of which data date. Forensic reviewers need this
// to reproduce a result; the SHA-256 ties the output to the exact bytes in schedule_files.
//
// CSV exports deliberately carry no provenance row (a comment row breaks re-import); provenance goes
// in report headers and in XLSX workbook metadata plus a "Provenance" sheet.

import { criticalRuleText, isMinutePrecise, lagCalendarText } from '@/lib/planning/cpm-input'
import type ExcelJS from 'exceljs'
import type { Schedule } from '@/lib/db'
import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import type { ProgressMode } from '@/lib/planning/types'
import { DEFAULT_DCMA_RULES, type DcmaRules } from '@/lib/analysis/dcma'
import { fmtDate } from '@/lib/format'
import { mdText } from '@/lib/md-text'
import { neutralizeFormula } from './csv'
import { exceptionRows, type ExceptionReport } from '@/lib/parsers/exceptions'

export interface ProvenanceSource {
  /** e.g. "Earlier update" / "Later update"; omitted for a single-schedule output */
  role?: string
  scheduleName: string
  version: string
  fileName: string
  /** SHA-256 of the stored original upload; null when the original was not kept (older uploads, generated plans) */
  sha256: string | null
  dataDate: string | null
  progressMode: ProgressMode
  /**
   * RunF9 edits applied to this source (a what-if scenario); 0 / omitted = the schedule as submitted.
   * A scenario's content is derived from the file, so its SHA-256 is not printed as the content's.
   */
  editsApplied?: number
}

/** "as submitted" | "with N RunF9 edits" */
export function sourceBasis(s: Pick<ProvenanceSource, 'editsApplied'>): string {
  const n = s.editsApplied ?? 0
  return n > 0 ? `with ${n} RunF9 edit${n === 1 ? '' : 's'}` : 'as submitted'
}

/** The SHA-256 line: the file's hash as submitted; for a scenario, what it was derived from. */
export function sourceSha(s: Pick<ProvenanceSource, 'sha256' | 'editsApplied'>): string {
  const n = s.editsApplied ?? 0
  if (n > 0) return s.sha256 ? `derived from ${s.sha256} with ${n} edit${n === 1 ? '' : 's'} (the content is not the original file)` : `not recorded (original file not retained); ${n} edit${n === 1 ? '' : 's'} applied`
  return s.sha256 || 'not recorded (original file not retained)'
}

export interface Provenance {
  sources: ProvenanceSource[]
  /** RunF9 release id (the same value /api/health reports as "release") */
  release: string
  /** Calculation settings in plain language */
  settings: string[]
  generatedAt: string
  /** What this output could not carry from the schedule (src/lib/export/exceptions.ts); omitted = not assessed */
  exceptions?: ExceptionReport | null
}

/** The running release: the same rule as GET /api/health. */
export function runf9Release(env: Record<string, string | undefined> = process.env): string {
  return env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) || env.RUNF9_RELEASE || 'local'
}

const MODE_TEXT: Record<ProgressMode, string> = { retained: 'Retained logic', override: 'Progress override' }

/** The calculation settings RunF9 applied to one schedule, in plain language. */
export function calculationSettings(s: Pick<Schedule, 'calendars' | 'defaultCalendarId' | 'options'>, analysis: Pick<ScheduleAnalysis, 'progressMode' | 'mustFinishBy' | 'finishMilestone'> | null, rules?: Partial<DcmaRules> | null): string[] {
  const cal = s.calendars?.find(c => c.id === s.defaultCalendarId) ?? s.calendars?.[0]
  const r = { ...DEFAULT_DCMA_RULES, ...(rules || {}) }
  const fm = analysis?.finishMilestone
  return [
    `CPM recalculation by RunF9 (dates and float from logic, durations, calendars and constraints, not from the file); out-of-sequence progress: ${MODE_TEXT[analysis?.progressMode ?? 'retained']}`,
    'Total float: most critical of start and finish float, in work days of each activity\'s own calendar; relationship lag on ' + lagCalendarText(s.options),
    // Said only where the schedule sets them, so the statement of an older schedule does not change.
    ...(isMinutePrecise(s.options) ? ['Durations and dates are calculated to the minute on each calendar\'s own working hours; days shown are hours ÷ the calendar\'s hours per day'] : []),
    ...(s.options?.criticalRule || isMinutePrecise(s.options) ? [`Critical: ${criticalRuleText(s.options?.criticalRule)}`] : []),
    `Float anchor: ${analysis?.mustFinishBy ? `required finish ${fmtDate(analysis.mustFinishBy)} (Must Finish By)` : 'project early finish'}`,
    `Finish milestone: ${fm ? `${fm.code} ${fm.name} (${fm.designated ? 'designated by the scheduler' : 'picked automatically'})` : 'none (project forecast finish)'}`,
    `Default calendar: ${cal ? cal.name : 'standard 5-day'}`,
    `Mandatory constraints (MSO/MFO): forecasts use the logic-driven date where a constraint overrules logic`,
    `DCMA thresholds: ${r.maxPct}% max offenders, ${r.minFsPct}% min FS, high float > ${r.highFloatDays} wd, high duration > ${r.highDurationDays} wd, CPLI/BEI >= ${r.indexTarget.toFixed(2)}; BEI/missed tasks count baseline finishes before the data date`,
  ]
}

/** Label/value rows (dates MM/DD/YYYY). */
export function provenanceRows(p: Provenance): [string, string][] {
  const rows: [string, string][] = []
  for (const s of p.sources) {
    const pre = s.role ? `${s.role}: ` : ''
    rows.push([`${pre}Schedule`, `${s.scheduleName} (${s.version})`])
    rows.push([`${pre}Source file`, s.fileName || '—'])
    rows.push([`${pre}Basis`, sourceBasis(s)])
    rows.push([`${pre}SHA-256`, sourceSha(s)])
    rows.push([`${pre}Data date`, s.dataDate ? fmtDate(s.dataDate) : '—'])
    rows.push([`${pre}Progress mode`, MODE_TEXT[s.progressMode]])
  }
  rows.push(['RunF9 version (release)', p.release])
  p.settings.forEach((x, i) => rows.push([i === 0 ? 'Calculation settings' : '', x]))
  rows.push(['Generated', `${fmtDate(p.generatedAt)} ${p.generatedAt.slice(11, 16)} UTC`])
  if (p.exceptions) rows.push(...exceptionRows(p.exceptions, 'Export exceptions (not written or converted)'))
  return rows
}

export const PROVENANCE_HEADING = '## Provenance'

/** Markdown header block for reports. Pipes and line breaks in file names cannot break the table. */
export function provenanceMarkdown(p: Provenance): string[] {
  const cell = (v: string) => mdText(v.replace(/\|/g, '/').replace(/\s+/g, ' '))
  return [PROVENANCE_HEADING, '', '| Item | Value |', '|---|---|', ...provenanceRows(p).map(([k, v]) => `| ${cell(k)} | ${cell(v)} |`), '']
}

/** Adds the provenance block to a report unless it already has one (AI-written reports). */
export function withProvenance(markdown: string, p: Provenance | null | undefined): string {
  if (!p || markdown.includes(PROVENANCE_HEADING)) return markdown
  return `${markdown.trimEnd()}\n\n${provenanceMarkdown(p).join('\n')}`
}

/**
 * Workbook metadata (title, subject, keywords = SHA-256s, description) and a "Provenance" sheet.
 * Call it before adding other sheets to make Provenance the first sheet.
 */
export function addProvenance(wb: ExcelJS.Workbook, p: Provenance, title: string): ExcelJS.Worksheet {
  wb.creator = 'RunF9'
  wb.title = title
  wb.subject = p.sources.map(s => `${s.scheduleName} (${s.version})`).join(' vs ')
  wb.keywords = p.sources.map(s => s.sha256 ? (s.editsApplied ? `derived-from-sha256:${s.sha256}` : `sha256:${s.sha256}`) : '').filter(Boolean).join(' ')
  wb.description = provenanceRows(p).map(([k, v]) => (k ? `${k}: ${v}` : v)).join('\n')
  wb.company = `RunF9 ${p.release}`
  const ws = wb.addWorksheet('Provenance')
  ws.columns = [{ header: 'Item', key: 'k', width: 34 }, { header: 'Value', key: 'v', width: 110 }]
  for (const [k, v] of provenanceRows(p)) ws.addRow({ k: neutralizeFormula(k), v: neutralizeFormula(v) })
  ws.getRow(1).font = { bold: true }
  ws.getColumn(2).alignment = { wrapText: true, vertical: 'top' }
  ws.pageSetup = { ...ws.pageSetup, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1' }
  return ws
}

/** Builds the provenance of one or more loaded schedules (reads only the file name and hash, org-scoped). */
export async function loadProvenance(
  orgId: string,
  items: { role?: string; schedule: Pick<Schedule, 'id' | 'name' | 'version' | 'fileName' | 'dataDate' | 'calendars' | 'defaultCalendarId'> & { options?: Schedule['options'] }; analysis: ScheduleAnalysis | null; editsApplied?: number }[],
  rules?: Partial<DcmaRules> | null,
): Promise<Provenance> {
  const { getScheduleFileMeta } = await import('@/lib/db')
  const sources: ProvenanceSource[] = []
  for (const it of items) {
    const meta = await getScheduleFileMeta(it.schedule.id, orgId).catch(() => undefined)
    sources.push({
      role: it.role, scheduleName: it.schedule.name, version: it.schedule.version, fileName: meta?.fileName || it.schedule.fileName,
      sha256: meta?.sha256 ?? null, dataDate: it.schedule.dataDate, progressMode: it.analysis?.progressMode ?? 'retained',
      ...(it.editsApplied ? { editsApplied: it.editsApplied } : {}),
    })
  }
  const first = items[0]
  const settings = first ? calculationSettings(first.schedule, first.analysis, rules) : []
  // The statement is the first schedule's; where another one is calculated differently, that is said too.
  const basis = (x: (typeof items)[number]) => `relationship lag on ${lagCalendarText(x.schedule.options)}; critical: ${criticalRuleText(x.schedule.options?.criticalRule)}; ${isMinutePrecise(x.schedule.options) ? 'to the minute' : 'whole work days'}`
  for (const it of items.slice(1)) if (basis(it) !== basis(first)) settings.push(`${it.role ?? it.schedule.version} is calculated with other settings: ${basis(it)}`)
  return { sources, release: runf9Release(), settings, generatedAt: new Date().toISOString() }
}
