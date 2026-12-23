// Links that run against the usual order of work, as the brief lists them. A wrong link copied to every floor is one
// thing to look at, not ten: the same pair of trades becomes one line with its count and an example. Pure.

import type { LogicAssistResult } from '@/lib/logic-assist/suggest'

export interface LogicLine { text: string; reason: string; /** How many links the line stands for */ links: number }

export function outOfSequenceLines(r: Pick<LogicAssistResult, 'suggestions' | 'profiles'>): LogicLine[] {
  const groups = new Map<string, LogicAssistResult['suggestions']>()
  for (const s of r.suggestions) {
    if (s.kind !== 'out_of_sequence') continue
    const key = `${r.profiles[s.predecessor.id]?.stageLabel ?? ''}>${r.profiles[s.successor.id]?.stageLabel ?? ''}`
    groups.set(key, [...(groups.get(key) ?? []), s])
  }
  const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s)
  return [...groups.entries()].map(([key, list]) => {
    const s = list[0], [from, to] = key.split('>')
    const one = `${s.predecessor.code} ${s.predecessor.name} → ${s.successor.code} ${s.successor.name}`
    return { text: list.length === 1 ? one : `${cap(from)} before ${to}: ${list.length} links, e.g. ${one}`, reason: s.reason, links: list.length }
  }).sort((a, b) => b.links - a.links)
}
