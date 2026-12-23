import { NextResponse } from 'next/server'
import { api } from '@/lib/server/api'
import { basisFrom, basisLabel, loadScheduleData } from '@/lib/planning/service'
import { finishPosition } from '@/lib/analysis/finish-position'
import { flagLinks } from '@/lib/planning/driving'
import { floatPaths } from '@/lib/planning/float-paths'

/**
 * Float paths 1 to 5 into the contract milestone (or the last activity when there is none), or into
 * ?to=<activity id>: src/lib/planning/float-paths.ts. As submitted unless ?basis=scenario.
 */
export const GET = api<{ id: string }>({ permission: 'read', apiKey: true }, async (req, { params, auth }) => {
  const data = await loadScheduleData(params.id, auth.orgId, { basis: basisFrom(req.nextUrl.searchParams) })
  if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (!data.cpm) return NextResponse.json({ error: 'This schedule has no logic RunF9 can calculate, so it has no float paths.', code: 'no_logic' }, { status: 409 })
  const byId = new Map(data.activities.map(a => [a.id, a]))
  const want = req.nextUrl.searchParams.get('to')?.trim().toLowerCase().slice(0, 200)
  const pos = finishPosition(data.analysis)
  const last = data.analysis.drivingPath?.ids
  const end = want ? data.activities.find(a => a.activityId.toLowerCase() === want) : byId.get(pos.measured?.id ?? last?.[last.length - 1] ?? '')
  if (!end) return NextResponse.json({ error: want ? `No activity "${want.slice(0, 40)}" in this schedule.` : 'No finish activity could be identified.' }, { status: want ? 400 : 409 })
  const inProgress = new Set(data.activities.filter(a => a.actualStart && !a.actualFinish).map(a => a.id))
  const flagged = flagLinks(data.relationships, data.cpm.linkFloat, { progressMode: data.analysis.progressMode, inProgress })
  const row = (id: string) => {
    const a = byId.get(id)
    return a && { id: a.id, code: a.activityId, name: a.name, start: a.actualStart || a.earlyStart, finish: a.earlyFinish, totalFloat: a.totalFloat }
  }
  // A link Progress Override ignores cannot move anything, so it ranks nothing.
  const usable = flagged.map(l => (l.driving === false && (l.freeFloat ?? 1) <= 0 ? { ...l, freeFloat: null } : l))
  return NextResponse.json({
    basisLabel: basisLabel(data.basis, data.editsApplied), dataDate: data.schedule.dataDate,
    to: row(end.id), finished: !!end.actualFinish || end.status === 'complete',
    paths: floatPaths(usable, end.id).map(p => ({ path: p.path, relativeFloat: p.relativeFloat, joins: p.joins ? row(p.joins) ?? null : null, activities: p.ids.map(row).filter(Boolean) })),
  })
})
