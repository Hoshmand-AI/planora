'use client'

// Exporting an uploaded schedule: one list of formats, used by the project header and by Analysis tools. A schedule
// marked CUI or classified is not offered the formats that cannot carry its marking, and one without relationships not the
// ones that need the calculated network (the server refuses them too).

import { useState } from 'react'
import { Download, Loader2 } from 'lucide-react'
import { Popover } from './Popover'
import { fileNameOf } from '@/lib/content-disposition'

export type ExportBasis = 'submitted' | 'scenario'
const FORMATS: { id: string; label: string; unmarkedOnly?: boolean }[] = [
  { id: 'pdf', label: 'PDF Gantt' }, { id: 'xer', label: 'Primavera P6 (.xer)' }, { id: 'xml', label: 'MS Project (.xml)' }, { id: 'xlsx-p6', label: 'Excel, P6 layout' }, { id: 'xlsx-import', label: 'Excel for import' },
  { id: 'lookahead-xlsx', label: 'Excel, 3-week look-ahead' }, { id: 'recalc-xlsx', label: 'Excel, file vs RunF9 dates' }, { id: 'csv', label: 'CSV', unmarkedOnly: true }, { id: 'ipmdar', label: 'IPMDAR schedule dataset (.zip)', unmarkedOnly: true },
  { id: 'package', label: 'Monthly update package (.zip)' }, { id: 'original', label: 'Original file as uploaded' },
]
export const isRestricted = (classification: string | null | undefined) => classification === 'cui' || classification === 'classified'
/** What a schedule without relationships can still be saved as */
const WITHOUT_LOGIC = new Set(['lookahead-xlsx', 'recalc-xlsx', 'package', 'original'])
export const exportFormats = (classification: string | null | undefined, hasLogic = true) => FORMATS.filter(f => (!f.unmarkedOnly || !isRestricted(classification)) && (hasLogic || WITHOUT_LOGIC.has(f.id)))
const NO_LOGIC_NOTE = 'This schedule has no relationships between its activities, so the PDF Gantt and the P6, MS Project and other schedule formats are not offered.'
export const exportUrl = (scheduleId: string, format: string, basis: ExportBasis) => format === 'package' ? `/api/schedules/${encodeURIComponent(scheduleId)}/package` : `/api/schedules/${encodeURIComponent(scheduleId)}/export?${new URLSearchParams({ format, ...(basis === 'scenario' && format !== 'original' ? { basis } : {}) })}`

/** Saves the file (true once it is saved), or says why it could not be made: a plain link would replace the page with the error. */
export function useDownload() {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const save = async (format: string, url: string): Promise<boolean> => {
    if (busy) return false
    setBusy(format); setError('')
    try {
      const r = await fetch(url)
      if (!r.ok) { const d = await r.json().catch(() => ({})); setError(d.error || 'The file could not be made. Try again.'); return false }
      const name = fileNameOf(r.headers.get('content-disposition')) ?? 'schedule'
      const href = URL.createObjectURL(await r.blob())
      const a = document.createElement('a')
      a.href = href; a.download = name; a.click()
      setTimeout(() => URL.revokeObjectURL(href), 10_000)
      return true
    } catch { setError('Could not reach RunF9. Check your connection and try again.'); return false } finally { setBusy('') }
  }
  return { busy, error, save }
}

const basisNote = (basis: ExportBasis, edits: number) => basis === 'scenario'
  ? `The what-if scenario with ${edits} RunF9 edit${edits === 1 ? '' : 's'}; the file says it is derived from the original.`
  : `The schedule as submitted${edits ? ', without the edits made in RunF9' : ''}.`

/** The formats as buttons, with what each export carries (Analysis tools). */
export function ExportFormats({ scheduleId, classification, hasLogic = true, basis, editsCount }: { scheduleId: string; classification: string | null; /** The file has relationships */ hasLogic?: boolean; basis: ExportBasis; editsCount: number }) {
  const { busy, error, save } = useDownload()
  // An edit made in RunF9 can add the first relationship.
  const all = hasLogic || basis === 'scenario'
  return (
    <>
      <div className="flex flex-wrap gap-2 text-body">
        {exportFormats(classification, all).map(f => (
          <button key={f.id} type="button" disabled={!!busy} onClick={() => save(f.id, exportUrl(scheduleId, f.id, basis))} className="inline-flex items-center gap-1.5 rounded-lg border border-warm-300 px-3.5 py-1.5 text-ink hover:bg-warm-100 disabled:text-warm-600">{busy === f.id && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}{f.label}</button>
        ))}
      </div>
      {error && <p role="alert" className="mt-2 text-body text-status-at-risk">{error}</p>}
      {!all && <p className="text-caption text-warm-700 mt-2">{NO_LOGIC_NOTE}</p>}
      <p className="text-caption text-warm-600 mt-2">{all && <>PDF Gantt of part of the schedule: {[['critical', 'critical activities'], ['lookahead', '3-week look-ahead']].map(([id, label], i) => <span key={id}>{i ? ' or ' : ''}<button type="button" data-compact disabled={!!busy} onClick={() => save('pdf', `${exportUrl(scheduleId, 'pdf', basis)}&filter=${id}`)} className="font-medium text-accent-600 hover:underline">{label}</button></span>)}. </>}The monthly update package holds the narrative in PDF and Word, {all && 'the PDF Gantt, '}the changes since the previous update, the look-ahead and the schedule file, as submitted.</p>
      <p className="text-caption text-warm-600 mt-2">Exports keep the file&apos;s activity IDs, WBS, progress and required finish. {basisNote(basis, editsCount)} The original file is stored with its SHA-256, recorded in the audit log.</p>
      {isRestricted(classification)
        ? <p className="text-caption text-warm-700 mt-1">This schedule is marked {classification === 'cui' ? 'CUI' : 'classified'}: every export carries the banner and designation markings, and CSV is not offered because it cannot carry them.</p>
        : all && <p className="text-caption text-warm-600 mt-1">The IPMDAR dataset follows the DoD Schedule Performance Dataset format, version 1.0, and carries the UNCLASSIFIED marking only when this schedule&apos;s classification is set to Unclassified; otherwise the marking is left for you to fill. Run it through the government&apos;s validator and add your contract details before you submit it.</p>}
    </>
  )
}

/** The same formats behind one button in the project header. */
export function ExportMenu({ scheduleId, classification, hasLogic = true, editsCount }: { scheduleId: string; classification: string | null; hasLogic?: boolean; editsCount: number }) {
  const { busy, error, save } = useDownload()
  const [basis, setBasis] = useState<ExportBasis>('submitted')
  const used: ExportBasis = editsCount ? basis : 'submitted', all = hasLogic || used === 'scenario'
  return (
    <Popover icon={<Download size={14} aria-hidden="true" />} label="Export" panelLabel="Export this schedule">
      {editsCount > 0 && (
        <fieldset className="mb-2 space-y-1 border-b border-warm-200 pb-2 text-body text-ink">
          <legend className="sr-only">Which schedule</legend>
          <label className="flex min-h-[32px] items-center gap-2"><input type="radio" name="export-basis" checked={used === 'submitted'} onChange={() => setBasis('submitted')} /> As submitted</label>
          <label className="flex min-h-[32px] items-center gap-2"><input type="radio" name="export-basis" checked={used === 'scenario'} onChange={() => setBasis('scenario')} /> With {editsCount} RunF9 edit{editsCount === 1 ? '' : 's'}</label>
        </fieldset>
      )}
      <ul className="-mx-2">
        {exportFormats(classification, all).map(f => (
          <li key={f.id}><button type="button" disabled={!!busy} onClick={() => save(f.id, exportUrl(scheduleId, f.id, used))} className="flex h-10 w-full items-center justify-between gap-2 rounded-lg px-2 text-left text-body font-medium text-ink hover:bg-warm-100 disabled:text-warm-600">{f.label}{busy === f.id && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}</button></li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 text-body text-status-at-risk">{error}</p>}
      <p className="mt-2 text-caption text-warm-600">{basisNote(used, editsCount)}{isRestricted(classification) ? ` It is marked ${classification === 'cui' ? 'CUI' : 'classified'}, so CSV and IPMDAR are not offered.` : ''}{all ? '' : ` ${NO_LOGIC_NOTE}`}</p>
    </Popover>
  )
}
