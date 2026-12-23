'use client'

// The download bar of a written report: PDF first, Word second, the Markdown text under "More formats".
// The server renders the file from the exact text it wrote (it checks the seal), so the file a client
// receives is the report on screen.

import { useState } from 'react'
import { Download } from 'lucide-react'
import { MoreMenu } from './MoreMenu'
import { buttonClass } from './ui'

export function ReportDownloads({ scheduleId, reportType, content, seal, main = true }: {
  scheduleId: string; reportType: string; content: string; seal: string
  /** False where the page already has its one main button */
  main?: boolean
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const get = async (format: 'pdf' | 'docx' | 'md') => {
    setBusy(format); setError('')
    try {
      const r = await fetch(`/api/schedules/${scheduleId}/report`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reportType, content, seal, format }) })
      if (!r.ok) { setError((await r.json().catch(() => ({}))).error || 'The file could not be made. Try again.'); return }
      const url = URL.createObjectURL(await r.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') ?? '')?.[1] ?? `report.${format}`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch { setError('Could not reach RunF9. Check your connection and try again.') } finally { setBusy(null) }
  }
  return (
    <div className="print:hidden">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => get('pdf')} disabled={busy !== null} className={main ? buttonClass.primary : buttonClass.secondary}><Download size={14} aria-hidden /> {busy === 'pdf' ? 'Making the PDF…' : 'Download PDF'}</button>
        <button type="button" onClick={() => get('docx')} disabled={busy !== null} className={buttonClass.secondary}>{busy === 'docx' ? 'Making the file…' : 'Word'}</button>
        <MoreMenu label="More formats" trigger="More formats" items={[{ label: 'Markdown (.md)', onSelect: () => get('md') }]} />
      </div>
      {error && <p role="alert" className="mt-2 text-body text-status-at-risk">{error}</p>}
    </div>
  )
}
