'use client'

// What is inside the "Upload a schedule" dialog: the form, one question step when only the scheduler can decide
// something (which project of the file, whether it is an update of a project RunF9 has, the data date a file lacks),
// and what was imported. An ordinary file is one click.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { X } from 'lucide-react'
import { Disclosure } from '@/components/Disclosure'
import { FileSourcePicker } from '@/components/FileSourcePicker'
import { ImportExceptions } from '@/components/ImportExceptions'
import { WorkspaceSelect } from '@/components/WorkspaceSelect'
import { fmtDate } from '@/lib/format'
import type { ExceptionReport } from '@/lib/parsers/exceptions'
import { PROJECT_TYPES, PROJECT_TYPE_LABELS } from '@/lib/planning/types'
import { findUpload, phaseText, prepareUpload, sendUpload, sizeHint, uploadsOf, UploadTooLarge, withFile, type UploadLimits, type UploadPhase } from '@/lib/upload-client'
import { MAX_SCHEDULE_BYTES, tooLargeMessage } from '@/lib/upload-limit'
import { choiceNote, seriesQuestionText } from '@/lib/upload-questions'
import { nameWithId } from '@/lib/project-id'
import type { SeriesQuestion } from '@/lib/server/upload-series'

interface Summary {
  activitiesImported: number; relationshipsImported: number; calendarsImported: number; classifiedPct: number; dataQuestions: number
  warnings: string[]; importExceptions?: ExceptionReport | null; updateOf?: { name: string; projectCode?: string | null } | null
  /** Said when the upload took its project's security marking, or was given one the project does not have */
  marking?: { note: string } | null
}
interface Questions {
  projects?: { id: string; name: string; activities: number | null; dataDate: string | null }[]
  updateOf?: SeriesQuestion
  dataDate?: { latestActual: string | null; suggested: string | null }
}
/** The project the dialog was opened from: the file is an update of it unless the person says otherwise. */
export interface UploadTarget { id: string; name: string; projectCode?: string | null }

const field = 'w-full bg-white border border-warm-300 rounded-lg px-3 py-2 text-body text-warm-700'
const small = 'bg-white border border-warm-300 rounded-lg px-2 py-2 text-body text-warm-700'
const primary = 'pressable w-full bg-accent-600 text-white h-10 rounded-lg text-body font-semibold hover:bg-accent-700 transition-colors disabled:opacity-60'

export function UploadDialog({ target, limits, canManageStorage, onClose, onUploaded }: {
  target: UploadTarget | null
  limits: UploadLimits | null
  canManageStorage: boolean
  onClose: () => void
  /** The upload is stored: refresh the lists and, while the dialog is still open, show it behind the dialog */
  onUploaded: (scheduleId: string, show: boolean) => Promise<void>
}) {
  const [phase, setPhase] = useState<UploadPhase | null>(null)
  const [error, setError] = useState('')
  /** The file is a P6 export that was cut off: it can still be imported, with what is missing said first */
  const [cutOff, setCutOff] = useState(false)
  const [questions, setQuestions] = useState<Questions | null>(null)
  const [done, setDone] = useState<{ scheduleId: string; version: string; summary: Summary | null; /** The file is the one of an upload RunF9 already has: nothing was imported */ duplicate?: string } | null>(null)
  const pending = useRef<{ form: FormData; sha256: string | null; before: string[] | null; fileName: string } | null>(null)
  const open = useRef(true)
  useEffect(() => { open.current = true; return () => { open.current = false } }, [])
  const busy = !!phase
  // The button that was pressed goes away or is switched off, and the keyboard with it. It moves to the heading of each
  // new step, which says what is asked now, and waits on the dialog while a file is sent, so Escape keeps closing it.
  const heading = useRef<HTMLHeadingElement>(null)
  const step = done ?? questions
  const shown = useRef(step)
  useEffect(() => { if (busy) heading.current?.closest<HTMLElement>('[role="dialog"]')?.focus() }, [busy])
  useEffect(() => { if (shown.current !== step) { shown.current = step; heading.current?.focus() } }, [step])

  /** Sends what is pending; the server answers with the import, or with what it needs to know first. */
  const send = async () => {
    const p = pending.current
    if (!p) return
    const r = await sendUpload('/api/schedules', p.form, setPhase)
    if (r.kind === 'too_large') { setError(tooLargeMessage('schedule', limits?.sent)); return }
    if (r.kind === 'unknown') {
      // The connection dropped or timed out. The upload may well have been saved: look before saying anything.
      setPhase({ step: 'checking' })
      const found = await findUpload(p.sha256, p.before)
      if (found) { await onUploaded(found.id, open.current); setDone({ scheduleId: found.id, version: found.version, summary: null }); return }
      setError('The connection was lost, so RunF9 cannot tell whether the upload finished. It may still be saving: look at your projects in a minute. Sending the same file again will not add it twice.')
      return
    }
    const d = r.data as { error?: string; code?: string; needsAnswer?: boolean; questions?: Questions; schedule?: { id: string; version: string }; summary?: Summary; duplicate?: boolean; warning?: string }
    if (r.status >= 400 || (!d.needsAnswer && !d.schedule)) { setError(d.error || 'The upload did not finish, and nothing was saved. Try again.'); setCutOff(d.code === 'xer_cut_off'); return }
    if (d.needsAnswer) { setQuestions(d.questions ?? {}); return }
    await onUploaded(d.schedule!.id, open.current)
    setQuestions(null)
    setDone({ scheduleId: d.schedule!.id, version: d.schedule!.version, summary: d.duplicate ? null : d.summary ?? null, ...(d.duplicate ? { duplicate: d.warning ?? 'RunF9 already has this file, so no new update was created.' } : {}) })
  }
  const attempt = async (work: () => Promise<void>) => {
    setError(''); setCutOff(false); setPhase({ step: 'preparing' })
    try { await work() } catch (e) {
      setError(e instanceof UploadTooLarge ? e.message : 'The file could not be read. Choose it again.')
    } finally { setPhase(null) }
  }

  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    void attempt(async () => {
      form.set('ask', 'true')
      if (target && form.get('project') === 'separate') form.set('separate', 'true')
      else if (target) form.set('seriesOf', target.id)
      form.delete('project')
      const file = form.get('file')
      let sha256: string | null = null, fileName = String(form.get('sourceKey') || '').split('/').pop() || 'the file'
      if (file instanceof File) {
        const ready = await prepareUpload(file, limits ?? { file: MAX_SCHEDULE_BYTES, sent: MAX_SCHEDULE_BYTES })
        withFile(form, file.name, ready)
        sha256 = ready.sha256; fileName = file.name
      }
      // What RunF9 has of this file already, so that a lost connection is not taken for one of those.
      pending.current = { form, sha256, before: await uploadsOf(sha256), fileName }
      await send()
    })
  }
  const answer = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const given = new FormData(e.currentTarget), p = pending.current
    if (!p || !questions) return
    if (questions.projects) p.form.set('projectId', String(given.get('projectId') ?? ''))
    if (questions.updateOf) {
      // The question named every project the file may belong to, so "separate" is meant.
      const chosen = String(given.get('updateOf') ?? '')
      if (chosen !== SEPARATE) { p.form.set('seriesOf', chosen); p.form.delete('separate') } else { p.form.delete('seriesOf'); p.form.set('separate', 'true') }
      p.form.set('confirmSeries', 'true')
    }
    // Left empty, the file is imported without one, and the schedule says what that means.
    if (questions.dataDate) p.form.set('dataDate', String(given.get('dataDate') ?? ''))
    void attempt(send)
  }

  const s = done?.summary
  return (
    <>
      {/* Mobile drag handle */}
      <div className="md:hidden w-10 h-1 bg-warm-300 rounded-full mx-auto mb-4 -mt-2" />

      <div className="flex items-center justify-between mb-5">
        <h2 id="upload-dialog-h" ref={heading} tabIndex={-1} className="text-heading font-semibold text-ink focus:outline-none">{done ? (done.duplicate ? 'RunF9 already has this file' : 'Schedule imported') : questions ? 'Before it is imported' : target ? 'Upload a schedule update' : 'Upload a schedule'}</h2>
        <button type="button" onClick={onClose} aria-label="Close" className="text-warm-600 hover:text-ink"><X size={18} /></button>
      </div>

      {error && <div role="alert" className="bg-status-at-risk-bg border-l-2 border-status-at-risk text-status-at-risk text-body px-3 py-2 rounded-md mb-4">{error}</div>}
      {cutOff && !busy && (
        <div className="mb-4 text-body text-warm-600">
          <p>Only the original has every activity and relationship. To look at what is there, import it as it is; the schedule will say it is incomplete.</p>
          <button type="button" onClick={() => { pending.current?.form.set('allowIncomplete', 'true'); void attempt(send) }} className="mt-1 font-semibold text-accent-600 hover:underline">Import what is there</button>
        </div>
      )}

      {done ? (
        <div className="space-y-3">
          {s ? (
            <div className="bg-warm-100 border border-warm-200 rounded-lg p-4 text-body text-warm-600 space-y-1">
              {s.updateOf && <div>Added to <span className="font-semibold text-ink">{nameWithId(s.updateOf)}</span> as {done.version}.</div>}
              <div><span className="font-semibold text-ink">{s.activitiesImported.toLocaleString()}</span> activities, <span className="font-semibold text-ink">{s.relationshipsImported.toLocaleString()}</span> relationships, {s.calendarsImported} calendars imported.</div>
              <div>{s.classifiedPct}% of activities mapped to standard work categories.</div>
              {s.marking && <div className="font-medium text-ink">{s.marking.note}</div>}
              {s.warnings.slice(0, 4).map((w, i) => <div key={i} className="text-warm-500">· {w}</div>)}
            </div>
          ) : <p role="status" className="text-body text-warm-700">{done.duplicate ? `${done.duplicate} It is open behind this window.` : 'The connection dropped, but the upload finished. It is open behind this window.'}</p>}
          {s?.importExceptions && (
            <div className="bg-warm-100 border border-warm-200 rounded-lg p-4 max-h-[40vh] overflow-y-auto">
              <ImportExceptions report={s.importExceptions} />
            </div>
          )}
          {s && s.dataQuestions > 0 && (
            <div className="border-l-2 border-status-attention bg-status-attention-bg text-body text-warm-700 px-3 py-2 rounded-md">
              RunF9 has {s.dataQuestions} question{s.dataQuestions > 1 ? 's' : ''} about this file&apos;s data (calendars, dates, progress).
            </div>
          )}
          <div className="flex gap-2">
            {s && s.dataQuestions > 0 && (
              <Link href={`/dashboard/quality?schedule=${done.scheduleId}`} onClick={onClose} className="flex-1 text-center bg-accent-600 text-white py-2.5 rounded-lg text-body font-semibold hover:bg-accent-700 transition-colors pressable shadow-sm">Review data questions</Link>
            )}
            <button type="button" onClick={onClose} className={`flex-1 py-2.5 rounded-lg text-body transition-colors ${s && s.dataQuestions > 0 ? 'border border-warm-300 text-ink font-semibold hover:bg-warm-100' : 'bg-accent-600 text-white font-semibold hover:bg-accent-700 pressable shadow-sm'}`}>Done</button>
          </div>
        </div>
      ) : questions && (
        <form onSubmit={answer} key={JSON.stringify(questions)} className="space-y-5">
          <p className="text-body text-warm-600 break-words">{pending.current?.fileName}</p>
          {questions.projects && (
            <fieldset>
              <legend className="text-subhead font-semibold text-ink mb-1">Which project?</legend>
              <p className="text-body text-warm-600 mb-2">This file holds {questions.projects.length} projects. RunF9 imports one at a time.</p>
              <div className="max-h-56 overflow-y-auto divide-y divide-warm-200 border-y border-warm-200">
                {questions.projects.map((p, i) => (
                  <Choice key={p.id} name="projectId" value={p.id} defaultChecked={i === largest(questions.projects!)} label={p.name}
                    note={[p.activities != null ? `${p.activities.toLocaleString()} activities` : '', p.dataDate ? `data date ${fmtDate(p.dataDate)}` : ''].filter(Boolean).join(' · ')} />
                ))}
              </div>
            </fieldset>
          )}
          {questions.updateOf && (
            <fieldset>
              <legend className="text-subhead font-semibold text-ink mb-1">What is it an update of?</legend>
              <p className="text-body text-warm-600 mb-2 break-words">{seriesQuestionText(questions.updateOf, target)}</p>
              <div className="max-h-72 overflow-y-auto divide-y divide-warm-200 border-y border-warm-200">
                {/* What the file's contents point to is preselected; otherwise the scheduler picks. */}
                {questions.updateOf.choices.map(c => (
                  <Choice key={c.scheduleId} name="updateOf" value={c.scheduleId} required defaultChecked={c.scheduleId === questions.updateOf!.suggested} label={nameWithId(c)} note={choiceNote(c)} />
                ))}
                <Choice name="updateOf" value={SEPARATE} required label="None: it is a separate project" />
              </div>
            </fieldset>
          )}
          {questions.dataDate && (
            <div>
              <label htmlFor="upload-data-date" className="block text-subhead font-semibold text-ink mb-1">Data date</label>
              <p id="upload-data-date-hint" className="text-body text-warm-600 mb-2">
                The file reports progress but not the date it was recorded.{questions.dataDate.latestActual ? ` Its last actual date is ${fmtDate(questions.dataDate.latestActual)}.` : ''} Remaining work is scheduled from the data date; without one the forecast is too early.
              </p>
              <input id="upload-data-date" type="date" name="dataDate" defaultValue={questions.dataDate.suggested ?? ''} aria-describedby="upload-data-date-hint" className={field} />
            </div>
          )}
          <div className="space-y-2">
            <button type="submit" disabled={busy} className={primary}>{phase ? phaseText(phase) : 'Import'}</button>
            {!busy && <button type="button" onClick={() => { setQuestions(null); setError('') }} className="w-full py-2 text-body font-medium text-accent-600 hover:underline">Choose another file</button>}
          </div>
        </form>
      )}

      {/* Kept (hidden) while a question is open, so going back finds everything as it was. */}
      {!done && (
        <form onSubmit={submit} hidden={!!questions}>
          {target && (
            <label className="block mb-4 text-caption font-semibold text-warm-600">Project
              <select name="project" defaultValue="update" className={`mt-1.5 ${field} font-normal`}>
                <option value="update">Update of {nameWithId(target)}</option>
                <option value="separate">Start a separate project</option>
              </select>
            </label>
          )}
          <div className="mb-4">
            <FileSourcePicker accept=".xer,.xml,.pmxml,.pdf,.xlsx,.xlsm,.csv,.docx,.pptx" canManage={canManageStorage}
              hint={`Primavera P6 (.xer or P6 XML), MS Project (.xml), Excel, CSV, PDF, Word (.docx) or PowerPoint (.pptx). ${sizeHint(limits)}`.trim()} />
          </div>
          {!target && <div className="mb-4 empty:hidden"><WorkspaceSelect /></div>}
          <div className="mb-4">
            <label className="block text-caption font-semibold text-warm-600">Classification
              <select name="classification" defaultValue="" className="mt-1.5 w-full bg-white border border-warm-300 rounded-lg px-2 py-2 text-body text-warm-700 font-normal">
                <option value="">Not set: an update is marked like its project</option>
                <option value="unclassified">Unclassified</option>
                <option value="cui">CUI</option>
                <option value="classified">Classified</option>
              </select>
            </label>
            <p className="text-caption text-warm-600 mt-1.5">CUI schedules are never sent to a cloud AI model and their exports carry CUI markings.</p>
          </div>
          {/* What few uploads need is folded: the tags for firm history, whose schedule it is, and a version label. */}
          <div className="mb-5">
            <Disclosure title="More options" meta="firm history, version label">
              <div className="space-y-4">
                <div>
                  <div id="upload-tag-h" className="block text-caption font-semibold text-warm-600 mb-1.5">Tag for firm history</div>
                  <div role="group" aria-labelledby="upload-tag-h" className="grid grid-cols-3 gap-2">
                    <select name="projectType" aria-label="Facility type" defaultValue="" className={`col-span-3 ${small}`}>
                      <option value="">Facility type…</option>
                      {PROJECT_TYPES.map(t => <option key={t} value={t}>{PROJECT_TYPE_LABELS[t]}</option>)}
                    </select>
                    <input name="region" aria-label="State" placeholder="State (e.g. CA)" maxLength={2} className={`${small} uppercase placeholder:normal-case`} />
                    <input name="grossSqft" type="number" min={0} aria-label="Gross square feet" placeholder="Gross sf" className={`col-span-2 ${small}`} />
                  </div>
                  <p className="text-caption text-warm-600 mt-1.5">Tagged schedules with actual dates teach RunF9 how your projects really perform. Used only for your firm.</p>
                </div>
                <div>
                  <label className="block text-caption font-semibold text-warm-600">Whose schedule
                    <select name="origin" defaultValue="" className={`mt-1.5 w-full ${small} font-normal`}>
                      <option value="">Not stated</option>
                      <option value="own">Our own project</option>
                      <option value="third_party">Third-party (we review it)</option>
                    </select>
                  </label>
                  <p className="text-caption text-warm-600 mt-1.5">Third-party schedules and RunF9 re-imports never calibrate firm history.</p>
                </div>
                <div>
                  <label htmlFor="upload-version" className="block text-caption font-semibold text-warm-600 mb-1.5">Version label</label>
                  <input id="upload-version" type="text" name="version" defaultValue="" maxLength={40} placeholder={target ? 'Automatic: Update 1, 2…' : 'Automatic: Baseline, or First upload'} aria-describedby="upload-version-hint" className={field} />
                  <p id="upload-version-hint" className="text-caption text-warm-600 mt-1.5">A project&apos;s first file is labelled Baseline when it has no progress yet. Type Baseline to measure updates against a file that has some.</p>
                </div>
              </div>
            </Disclosure>
          </div>
          <button type="submit" disabled={busy} className={primary}>{phase && !questions ? phaseText(phase) : 'Upload'}</button>
        </form>
      )}
      {/* Large schedules take a while: say what is happening, once per step. */}
      <p role="status" className="sr-only">{phase && (phase.step === 'sending' ? 'Sending…' : phaseText(phase))}</p>
    </>
  )
}

const SEPARATE = 'separate'
const largest = (p: NonNullable<Questions['projects']>) => p.reduce((m, x, i) => ((x.activities ?? 0) > (p[m].activities ?? 0) ? i : m), 0)

function Choice({ name, value, label, note, defaultChecked, required }: { name: string; value: string; label: string; note?: string; defaultChecked?: boolean; required?: boolean }) {
  return (
    <label className="flex items-start gap-3 py-2.5 cursor-pointer">
      <input type="radio" name={name} value={value} defaultChecked={defaultChecked} required={required} className="mt-1 accent-accent-600" />
      <span className="min-w-0"><span className="block text-body text-ink break-words">{label}</span>{note && <span className="block text-caption text-warm-600">{note}</span>}</span>
    </label>
  )
}
