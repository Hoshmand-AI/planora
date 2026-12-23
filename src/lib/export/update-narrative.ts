// The monthly update narrative: the executive, critical path and variance reports as one document,
// and the package's cover page. Pure.

import { fmtDate } from '@/lib/format'
import { finishRows, type FinishPosition } from '@/lib/analysis/finish-position'
import { mdText } from '@/lib/md-text'
import { provenanceMarkdown, sourceBasis, sourceSha, type Provenance } from './provenance'
import { REPORT_TITLES, type ReportType } from './reports'

const cell = (v: string) => mdText(v.replace(/\s+/g, ' '))

/**
 * One document from several reports: each report's title becomes a section heading and its headings go
 * one level down; the preparation note, baseline line, basis and provenance, the same in all of them,
 * appear once. So does anything two reports both print: a table or paragraph already shown is not
 * repeated, and of two sections with the same heading (earned value) the later, fuller one is kept.
 */
export function combineReports(title: string, reports: { type: ReportType; markdown: string }[], prov: Provenance): string {
  const out = [`# ${title}`, '']
  const headings = (md: string) => new Set(md.split('\n').filter(l => l.startsWith('## ')).map(l => l.replace(/^## (?:\d+\. )?/, '')))
  const seen = new Set<string>()
  const once = (lines: string[]) => lines.join('\n').split(/\n{2,}/).filter(b => {
    if (b.length < 60 || b.startsWith('#')) return true
    if (seen.has(b)) return false
    seen.add(b)
    return true
  }).join('\n\n').split('\n')
  reports.forEach(({ type, markdown }, i) => {
    const later = reports.slice(i + 1).map(r => headings(r.markdown))
    const lines = markdown.split(/\n(?=## )/).filter((s, k) => k === 0 || /^## (\d+\. |Provenance)/.test(s) || !later.some(h => h.has(s.split('\n', 1)[0].slice(3)))).join('\n').split('\n')
    const p = lines.indexOf('## Provenance')
    if (p >= 0) {
      let end = p + 1
      while (end < lines.length && (!lines[end].trim() || lines[end].startsWith('|'))) end++
      lines.splice(p, end - p)
    }
    const body = lines.slice(lines[0]?.startsWith('# ') ? 1 : 0)
    const first = body.findIndex(l => l.startsWith('## '))
    const intro = first < 0 ? body : body.slice(0, first), rest = first < 0 ? [] : body.slice(first)
    if (i === 0) out.push(...intro, '')
    // "## 1. Project overview" under a numbered part reads as a sub-heading without its own number.
    out.push(`## ${i + 1}. ${REPORT_TITLES[type]}`, '', ...once(rest).map(l => (/^#{2,5} /.test(l) ? `#${l.replace(/^(#+) \d+\. /, '$1 ')}` : l)), '')
  })
  return [...out, ...provenanceMarkdown(prov)].join('\n').replace(/\n{3,}/g, '\n\n')
}

export interface PackageFile { name: string; what: string; sha256: string }

export function packageCover(o: { project: string; version: string; dataDate: string | null; finish: FinishPosition | null; /** null = no earlier update; left out = nothing it could be compared with (a published plan) */ previous?: string | null; prov: Provenance; files: PackageFile[]; notes: string[] }): string {
  const s = o.prov.sources[0]
  return [
    `# Schedule update package — ${mdText(`${o.project} (${o.version})`)}`, '',
    '| Item | Value |', '|---|---|',
    `| Data date | ${o.dataDate ? fmtDate(o.dataDate) : 'Not set in the file'} |`,
    ...(o.finish?.lead ? finishRows(o.finish) : [['Forecast finish', '—']]).map(([k, v]) => `| ${cell(k)} | ${cell(v)} |`),
    ...(o.previous === undefined ? [] : [`| Compared with | ${cell(o.previous ?? 'No earlier update')} |`]),
    `| Source file | ${cell(s?.fileName ?? '—')} |`, `| Source SHA-256 | ${s ? sourceSha(s) : '—'} |`, `| Basis | ${s ? sourceBasis(s) : 'as submitted'} |`, '',
    '## Contents', '', '| File | What it is | SHA-256 |', '|---|---|---|',
    ...o.files.map(f => `| ${cell(f.name)} | ${cell(f.what)} | ${f.sha256} |`), '',
    ...(o.notes.length ? ['## Notes', '', ...o.notes.map(n => `- ${n}`), ''] : []),
    ...provenanceMarkdown(o.prov),
  ].join('\n')
}
