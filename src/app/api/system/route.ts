import { NextResponse } from 'next/server'
import { api } from '@/lib/server/api'
import { llmStatus } from '@/lib/llm/provider'
import { effectiveUploadLimit, MAX_SCHEDULE_BYTES } from '@/lib/upload-limit'

/**
 * Where AI calls go (cloud / on-prem / offline), whether the deployment is air-gapped, and the largest schedule file:
 * `file` for what RunF9 reads, `sent` for what may pass through one request here (after compression).
 */
export const GET = api({ permission: 'read' }, async (_req, { auth: ctx }) => {
  return NextResponse.json({ llm: llmStatus(), scheduleUpload: { file: MAX_SCHEDULE_BYTES, sent: effectiveUploadLimit(MAX_SCHEDULE_BYTES) } })
})
