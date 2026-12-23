// The PDF Gantt of an uploaded schedule: the plan layout (./pdf.ts) with the figures a monthly update
// is read by on its first page. Pure apart from rendering.

import type { GeneratedSchedule } from '@/lib/planning/types'
import type { ScheduleAnalysis } from '@/lib/analysis/schedule-analysis'
import type { DcmaReport } from '@/lib/planning/types'
import { fmtDate } from '@/lib/format'
import { finishLabel, finishPosition, measuredName, type FinishDate } from '@/lib/analysis/finish-position'
import { exportPdf, type GanttFilter } from './pdf'
import type { ExportMarking } from './markings'

export function uploadFacts(g: GeneratedSchedule, analysis: ScheduleAnalysis, dcma?: DcmaReport | null): [string, string][] {
  const done = g.activities.filter(a => a.actualFinish || a.status === 'complete').length
  const v = analysis.varianceDays, pos = finishPosition(analysis)
  return [
    ['Data date', fmtDate(g.dataDate)],
    // Each date with its activity, the one held against the required date first; the lateness is among the status reasons below.
    ...[pos.lead, pos.beside].filter((f): f is FinishDate => !!f).map((f): [string, string] => [f.last || !f.activity ? finishLabel(f) : measuredName(f.activity), fmtDate(f.date)]),
    pos.required ? [`Required finish (${pos.required.source})`, fmtDate(pos.required.date)] : ['Variance against baseline', v == null ? 'No baseline' : v === 0 ? 'On baseline' : `${Math.abs(v)} days ${v > 0 ? 'late' : 'early'}`],
    ['Activities', `${g.activities.length} (${done} complete)`],
    dcma ? ['DCMA 14-point', `${dcma.passed} of ${dcma.applicable} pass`] : ['Lowest total float', analysis.minFloat == null ? '—' : `${analysis.minFloat} work days`],
  ]
}

export function exportUploadGantt(g: GeneratedSchedule, name: string, analysis: ScheduleAnalysis, o: { filter?: GanttFilter; preparedBy?: string; marking?: ExportMarking | null; dcma?: DcmaReport | null } = {}): Promise<Uint8Array> {
  const baseline = analysis.baseline && analysis.baseline.source !== 'none' ? analysis.baseline.header : null
  return exportPdf({ ...g, notes: [...analysis.statusReasons, ...(baseline ? [`${baseline}. Drawn as the thin grey bar under each activity.`] : [])] }, name, null, { ...o, baseline, facts: uploadFacts(g, analysis, o.dcma) })
}
