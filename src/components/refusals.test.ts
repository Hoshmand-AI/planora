import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (f: string) => fs.readFileSync(path.join(process.cwd(), 'src', f), 'utf8')

describe('a refusal is shown on the page it was asked from', () => {
  // A plain link to a file the server can refuse (license, marking, rate limit) replaces the page with the error's JSON: useDownload() keeps the page.
  it.each(['app/dashboard/plan/[id]/page.tsx', 'app/dashboard/time-impact/page.tsx', 'components/EarnedValue.tsx', 'components/ScheduleTools.tsx', 'components/MasterSchedule.tsx'])('downloads in %s do not leave the page', f => {
    expect(read(f)).toContain('useDownload()')
    expect(read(f)).not.toMatch(/href=\{`(\/api\/|\$\{base\})|location\.(href|assign)[^\n]*format=/)
  })
  // Without a connection fetch() throws, which left the buttons waiting: postJson() answers with the reason instead.
  it.each(['app/dashboard/time-impact/page.tsx', 'app/dashboard/site/page.tsx', 'components/ResourcesPanel.tsx'])('deleting in %s survives a lost connection', f => {
    expect(read(f)).not.toMatch(/fetch\([^\n]*method: 'DELETE'/)
  })
  it('reverting an edit does too', () => {
    const src = read('components/UploadedScheduleEdits.tsx')
    expect(src.slice(src.indexOf('const revert ='), src.indexOf('const previewText ='))).not.toContain('fetch(')
  })
})
