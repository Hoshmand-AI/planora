import { api, json } from '@/lib/server/api'
import { parsePlace, placeMarking } from '@/lib/server/feedback'

/**
 * GET ?page=&from=&scheduleId= → { restricted, because }: whether feedback written here is treated as controlled,
 * by the same check POST /api/feedback makes. The dialog asks before it says where the message goes.
 */
export const GET = api({ permission: 'read' }, async (req, { auth }) => {
  const q = req.nextUrl.searchParams
  return json(await placeMarking(parsePlace({ page: q.get('page'), from: q.get('from'), scheduleId: q.get('scheduleId') }), auth.orgId))
})
