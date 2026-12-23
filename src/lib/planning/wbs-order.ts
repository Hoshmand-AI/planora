// The order of a file's work breakdown structure. On its own so that the browser can use it without the file parsers.

import type { WbsNode } from './types'

/** The nodes in the source's order, parents before their children; `seq` is the position. A parent not in the list (or a loop) makes a top node. */
export function orderWbs(nodes: { id: string; parentId: string | null; code: string; name: string; seq?: number | null; fullCode?: boolean }[]): WbsNode[] {
  const byId = new Map(nodes.map(n => [n.id, n]))
  const under = new Map<string | null, typeof nodes>()
  for (const n of nodes) {
    const parent = n.parentId && n.parentId !== n.id && byId.has(n.parentId) ? n.parentId : null
    under.set(parent, [...(under.get(parent) ?? []), n])
  }
  const out: WbsNode[] = [], seen = new Set<string>()
  const walk = (parentId: string | null, list: typeof nodes) => {
    const stack = [...list].sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || 0).reverse().map(n => ({ n, parentId }))
    while (stack.length) {
      const { n, parentId: p } = stack.pop()!
      if (seen.has(n.id)) continue
      seen.add(n.id)
      out.push({ id: n.id, parentId: p, code: n.code, name: n.name, seq: out.length, ...(n.fullCode ? { fullCode: true } : {}) })
      const kids = [...(under.get(n.id) ?? [])].sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || 0)
      for (const k of kids.reverse()) stack.push({ n: k, parentId: n.id })
    }
  }
  walk(null, under.get(null) ?? [])
  // Nodes that only reach each other (a loop in a damaged file): kept, from the first one on.
  for (const n of nodes) if (!seen.has(n.id)) walk(null, [n])
  return out
}
