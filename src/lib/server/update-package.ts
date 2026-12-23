// The monthly update package: cover page, narrative (PDF and Word), PDF Gantt, comparison with the
// previous update, 3-week look-ahead and the schedule file, in one ZIP. Every part comes from the same
// exporters the single downloads use, on the schedule as submitted; no model is called.

import { createHash } from 'crypto'
import type { AuthContext } from '@/lib/auth'
import { getScheduleFile } from '@/lib/db'
import { fmtDate } from '@/lib/format'
import { finishPosition } from '@/lib/analysis/finish-position'
import type { LoadedUpdate } from '@/lib/planning/compare-service'
import { comparePair } from '@/lib/planning/compare-service'
import { assessScheduleDcma } from '@/lib/planning/dcma-service'
import { uploadedToGenerated } from '@/lib/planning/uploaded'
import { exportComparisonXlsx, exportLookaheadXlsx, lookaheadRows } from '@/lib/export/analysis-xlsx'
import { preparedLine, renderDocument } from '@/lib/export/doc'
import { exportMarking, markXer, XerMarkingError } from '@/lib/export/markings'
import { loadProvenance } from '@/lib/export/provenance'
import { NO_VERSION_COMPARISON, type ReportType } from '@/lib/export/reports'
import { combineReports, packageCover, type PackageFile } from '@/lib/export/update-narrative'
import { exportUploadGantt } from '@/lib/export/upload-gantt'
import { wbsText } from '@/lib/export/wbs'
import { exportXer } from '@/lib/export/xer'
import { zipFiles, type ZipEntry } from '@/lib/export/zip'
import { encodeXer } from '@/lib/parsers/xer-codec'
import { entitlementsFor } from './entitlements'
import { previousUpdate, ruleBasedReport } from './report-service'
import { projectClassification } from './classification'
import { projectIdOf } from '@/lib/project-id'

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const slugOf = (s: string) => s.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 80) || 'schedule'
const NARRATIVE: ReportType[] = ['executive_summary', 'critical_path', 'variance']

export interface UpdatePackage { zip: Buffer; fileName: string; files: PackageFile[]; marking: string | null }

export async function buildUpdatePackage(auth: Pick<AuthContext, 'orgId' | 'orgName' | 'name' | 'settings' | 'plan'>, data: LoadedUpdate): Promise<UpdatePackage> {
  const { schedule, analysis } = data
  const prev = await previousUpdate(auth.orgId, schedule, 'submitted')
  const built = schedule.sourceType === 'generated'
  const marking = exportMarking(await projectClassification(schedule.id, auth.orgId), { controlledBy: auth.orgName, poc: auth.name })
  const slug = slugOf(`${projectIdOf(schedule)}-${schedule.version}`)
  const title = `${schedule.name} (${schedule.version})`
  const today = fmtDate(new Date().toISOString())
  const prepared = preparedLine(today, auth.name, auth.orgName)
  const prov = await loadProvenance(auth.orgId, [{ schedule, analysis }], auth.settings.quality)

  const entries: ZipEntry[] = []
  const files: PackageFile[] = []
  const notes: string[] = []
  const add = (name: string, what: string, body: Buffer) => { entries.push({ name, data: body }); files.push({ name, what, sha256: sha(body) }) }

  const allowed = entitlementsFor(auth.plan).reports
  const comparison = prev ? comparePair(prev, data) : null
  const { dcma } = await assessScheduleDcma(data, auth.orgId, auth.settings.quality)
  const reports = []
  for (const type of NARRATIVE.filter(t => allowed.includes(t))) reports.push({ type, markdown: await ruleBasedReport(auth, data, type, 'submitted', { prev, comparison, dcma, provenance: prov }) })
  const narrative = combineReports(`Schedule update narrative — ${title}`, reports, prov)
  const meta = { title: `Schedule update narrative — ${title}`, marking, prepared }
  add(`2-${slug}-narrative.pdf`, 'Update narrative: executive summary, critical path, variance', (await renderDocument('pdf', narrative, meta)).body)
  add(`2-${slug}-narrative.docx`, 'The same narrative in Word, for editing', (await renderDocument('docx', narrative, meta)).body)

  const g = data.cpm ? uploadedToGenerated(schedule, data.activities, data.relationships, data.cpm, analysis, [], { wbs: data.wbs }) : null
  if (g) {
    add(`3-${slug}-gantt.pdf`, 'Schedule layout with the data date and baseline', Buffer.from(await exportUploadGantt(g, title, analysis, { preparedBy: auth.name, marking, dcma })))
  } else notes.push('No schedule layout: the file has no relationships to schedule from.')

  if (prev && comparison) {
    const both = await loadProvenance(auth.orgId, [{ role: 'Earlier update', schedule: prev.schedule, analysis: prev.analysis }, { role: 'Later update', schedule, analysis }], auth.settings.quality)
    add(`4-${slug}-changes-since-${slugOf(prev.schedule.version)}.xlsx`, `Every change since ${prev.schedule.version}`, await exportComparisonXlsx(comparison, both, marking))
  } else notes.push(built ? NO_VERSION_COMPARISON : 'No comparison: this is the first update of the project in RunF9.')

  if (schedule.dataDate) add(`5-${slug}-3-week-look-ahead.xlsx`, 'Work under way or starting in the next three weeks', await exportLookaheadXlsx(lookaheadRows(data.activities, data.relationships, schedule.dataDate, 21, schedule.options, wbsText(data.wbs, schedule.sourceType)), prov, { project: title, dataDate: schedule.dataDate, days: 21 }, marking))
  else notes.push('No look-ahead: the file has no data date.')

  // The schedule itself: the file exactly as uploaded, or for CUI a P6 file that carries the marking.
  const original = marking ? undefined : await getScheduleFile(schedule.id, auth.orgId).catch(() => undefined)
  if (original) add(`6-${original.fileName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')}`, 'The schedule file exactly as uploaded', Buffer.from(original.content))
  else if (g) {
    const exported = uploadedToGenerated(schedule, data.fileActivities, data.relationships, data.cpm, analysis, [], { wbs: data.wbs })
    try {
      add(`6-${slug}.xer`, `The schedule as a P6 file${marking ? `, carrying the ${marking.banner} marking` : ''}`, Buffer.from(encodeXer(markXer(exportXer(exported, schedule.name, { exportedBy: auth.name, projectShortName: projectIdOf(schedule), progressMode: analysis.progressMode }), marking))))
    } catch (err) {
      if (!(err instanceof XerMarkingError)) throw err
      notes.push('No schedule file: a P6 file could not carry the required marking.')
    }
  }

  const cover = await renderDocument('pdf', packageCover({
    project: schedule.name, version: schedule.version, dataDate: schedule.dataDate, finish: finishPosition(analysis),
    previous: prev ? `${prev.schedule.version}${prev.schedule.dataDate ? `, data date ${fmtDate(prev.schedule.dataDate)}` : ''}` : built ? undefined : null, prov, files, notes,
  }), { title: `Schedule update package — ${title}`, marking, prepared })
  entries.unshift({ name: `1-${slug}-cover.pdf`, data: cover.body })
  return { zip: zipFiles(entries), fileName: `${slug}-update-package.zip`, files: [{ name: `1-${slug}-cover.pdf`, what: 'Cover', sha256: sha(cover.body) }, ...files], marking: marking?.banner ?? null }
}
