// The whole-schedule answer (GET /api/schedules?id=…&compact=1) written as tables: each field name once instead
// of on every row, a value all rows share once, and relationship ends as positions in the activity list. Lossless:
// expandSchedule gives back exactly the default answer. About a third of its size. Pure, used by server and page.

type Row = Record<string, unknown>
export interface PackedRows { fields: string[]; same: Row; rows: unknown[][] }

const same = (a: unknown, b: unknown) => a === b || (a !== null && typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b))

export function packRows(rows: readonly object[]): PackedRows {
  const list = rows as readonly Row[]
  const names = [...new Set(list.flatMap(r => Object.keys(r)))]
  const shared = names.filter(f => list.length > 0 && list.every(r => f in r && same(r[f], list[0][f])))
  const fields = names.filter(f => !shared.includes(f))
  return {
    fields, same: Object.fromEntries(shared.map(f => [f, list[0][f]])),
    // A field a row does not have is left out of the default answer too: written as [] (no field of these rows is a list).
    rows: list.map(r => fields.map(f => (r[f] === undefined ? [] : r[f]))),
  }
}
export function unpackRows(p: PackedRows): Row[] {
  return p.rows.map(r => {
    const out: Row = { ...p.same }
    p.fields.forEach((f, i) => { if (!Array.isArray(r[i])) out[f] = r[i] })
    return out
  })
}

const ENDS = ['predecessorId', 'successorId']
export function compactSchedule<T extends { activities: readonly { id: string }[]; relationships: readonly object[] }>(full: T) {
  const at = new Map(full.activities.map((a, i) => [a.id, i]))
  const relationships = packRows(full.relationships)
  // An end that is not in the list keeps its id.
  relationships.fields.forEach((f, i) => { if (ENDS.includes(f)) for (const r of relationships.rows) r[i] = at.get(r[i] as string) ?? r[i] })
  return { ...full, compact: 1 as const, activities: packRows(full.activities), relationships }
}
/** The default answer from a compact one; anything else (an error, an older server's answer) passes through. */
export function expandSchedule(d: any): any {
  if (d?.compact !== 1) return d
  const { compact: _, ...rest } = d
  const activities = unpackRows(d.activities)
  const relationships = unpackRows(d.relationships)
  for (const r of relationships) for (const f of ENDS) if (typeof r[f] === 'number') r[f] = activities[r[f] as number].id
  return { ...rest, activities, relationships }
}
