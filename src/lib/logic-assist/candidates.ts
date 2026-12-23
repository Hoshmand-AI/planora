// The best few partners for a loose end, without scoring it against every activity.
//
// The score of a link depends on the two activities' kind of work and location (the base) plus small
// bonuses: same WBS group, closing two loose ends at once, agreeing with the file's order, and the
// firm's own pattern. So activities are grouped by kind of work and then by location, and the base is
// worked out once per pair of groups. Groups are visited from the highest possible score down and the
// search stops when no remaining group can reach the list. Inside a group the only differences are the
// bonuses and the distance in the file, so the nearest few on each side are enough. The result is
// exactly the one a full scan and sort gives (suggest.equality.test.ts).

import type { Classification } from './categories'
import { compareLocations, previousLocationGap, type Location, type LocationKind } from './locations'
import { locationFactor, NEXT_LOCATION_STRENGTH, relation, type Profiled } from './sequence'
import type { SequencingPattern } from './firm-patterns'

const WBS_BONUS = 0.05          // same WBS group
const BOTH_LOOSE_BONUS = 0.05   // closes two loose ends at once
const FILE_ORDER_BONUS = 0.03   // agrees with the file's activity order
const FIRM_BONUS = 0.1          // times the pattern's share: how the firm itself ties this work
const MAX_SCORE = 0.95
/** Strength of a link only the firm's own pattern supports, at the same location */
const FIRM_ONLY_STRENGTH = 0.5

/** The highest score a link with this base can reach: the bonuses added in the order scoring adds them. */
const bound = (base: number, pattern?: SequencingPattern) => {
  const v = base + WBS_BONUS + BOTH_LOOSE_BONUS + FILE_ORDER_BONUS
  return Math.min(MAX_SCORE, pattern ? v + FIRM_BONUS * pattern.share : v)
}

const emptyGroup = (): Group => ({ closing: [], other: [], closingByWbs: new Map(), otherByWbs: new Map() })
const PLACE_KINDS: readonly LocationKind[] = ['building', 'wing', 'level', 'area', 'side', 'grid']
const NOWHERE: Location = { tokens: [], key: '', label: '', fromWbs: false }

interface Member { id: string; at: number; wbs: string | null }
/** Activities in file order: those with the matching loose end themselves, and the others */
interface Group { closing: Member[]; other: Member[]; closingByWbs: Map<string, Member[]>; otherByWbs: Map<string, Member[]> }
interface Cell extends Group { loc: number }
interface Kind { index: number; cls: Classification; cells: Cell[]; all: Group }
/** The groups of one kind to look in from one location, each with its base score */
interface Look { group: Group; base: number }
/** How two kinds of work relate, whatever their locations; `most` bounds the score of any such link */
interface KindRelation { kind: Kind; strength: number | null; sameWork: boolean; confidence: number; pattern?: SequencingPattern; most: number }

export interface ScoredActivity { id: string; score: number }

export function candidateFinder(o: {
  /** 'pred': look for predecessors of the subject; 'succ': for successors */
  side: 'pred' | 'succ'
  /** Activities that may be proposed, in file order */
  pool: { id: string; wbs?: string | null }[]
  /** Position of every activity in the file */
  order: Map<string, number>
  prof: Map<string, Profiled>
  firm: Map<string, SequencingPattern>
  /** True for an activity that has the matching loose end itself */
  closes: (id: string) => boolean
  limit: number
}): (subject: { id: string; wbs?: string | null }, subjectIsLoose: boolean) => ScoredActivity[] {
  const { limit } = o
  const locIndex = new Map<string, number>()
  const locs: Location[] = []
  const locOf = (l: Location): number => {
    const k = `${l.key}#${l.tokens.map(t => t.order).join(',')}`
    let i = locIndex.get(k)
    if (i === undefined) { i = locs.length; locs.push(l); locIndex.set(k, i) }
    return i
  }
  const kindIndex = new Map<string, Kind>()
  const kinds: Kind[] = []
  const kindOf = (c: Classification): Kind => {
    const k = `${c.stage}|${c.modifier}|${c.trade}|${c.confidence}|${c.shoringRemoval ?? false}`
    let v = kindIndex.get(k)
    if (!v) { v = { index: kinds.length, cls: c, cells: [], all: emptyGroup() }; kinds.push(v); kindIndex.set(k, v) }
    return v
  }

  const add = (g: Group, m: Member, closing: boolean) => {
    ;(closing ? g.closing : g.other).push(m)
    if (!m.wbs) return
    const groups = closing ? g.closingByWbs : g.otherByWbs
    const l = groups.get(m.wbs)
    if (l) l.push(m); else groups.set(m.wbs, [m])
  }

  const cells = new Map<string, Cell>()
  for (const a of o.pool) {
    const p = o.prof.get(a.id)!
    if (!p.cls.stage) continue // work of an unknown kind relates to nothing
    const kind = kindOf(p.cls), loc = locOf(p.loc)
    const key = `${kind.index}:${loc}`
    let cell = cells.get(key)
    if (!cell) { cell = { loc, ...emptyGroup() }; cells.set(key, cell); kind.cells.push(cell) }
    const m: Member = { id: a.id, at: o.order.get(a.id)!, wbs: a.wbs || null }
    const closing = o.closes(a.id)
    add(cell, m, closing)
    add(kind.all, m, closing)
  }
  const pooled = kinds.length

  // Kinds of work that can be linked with the subject's kind, best possible score first.
  const relationsOf = new Map<number, KindRelation[]>()
  const related = (subject: Kind): KindRelation[] => {
    const have = relationsOf.get(subject.index)
    if (have) return have
    const out: KindRelation[] = []
    for (let i = 0; i < pooled; i++) {
      const kind = kinds[i]
      const P = o.side === 'pred' ? kind.cls : subject.cls, S = o.side === 'pred' ? subject.cls : kind.cls
      if (!P.stage || !S.stage) continue
      const plain = !P.modifier && !S.modifier
      const pattern = plain ? o.firm.get(`${P.stage}>${S.stage}`) : undefined
      const strength = relation({ cls: P, loc: NOWHERE }, { cls: S, loc: NOWHERE })?.strength ?? null
      const sameWork = plain && P.stage === S.stage
      if (strength === null && !sameWork && !pattern) continue
      const confidence = Math.sqrt(Math.max(0.05, Math.min(P.confidence, S.confidence)))
      const r: KindRelation = { kind, strength, sameWork, confidence, pattern, most: 0 }
      r.most = bound(Math.max(strength ?? 0, sameWork ? NEXT_LOCATION_STRENGTH : 0, pattern ? FIRM_ONLY_STRENGTH : 0) * confidence, pattern)
      out.push(r)
    }
    out.sort((x, y) => y.most - x.most)
    relationsOf.set(subject.index, out)
    return out
  }

  // How the subject's location relates to each other location, worked out once: the location factor, negative when the
  // successor's location is the next one after the predecessor's.
  const factorsOf = new Map<number, Float64Array>()
  // Shortcut for the usual case: two locations that disagree on two kinds of place are simply different.
  // Each location is kept as one number per kind; -1 marks a location naming two places of one kind.
  const placeIds = new Map<string, number>()
  const places: Int32Array[] = []
  const placesOf = (i: number): Int32Array => places[i] ??= (() => {
    const v = new Int32Array(PLACE_KINDS.length)
    for (const t of locs[i].tokens) {
      const k = PLACE_KINDS.indexOf(t.kind), key = `${t.kind}:${t.value}`
      let id = placeIds.get(key)
      if (id === undefined) { id = placeIds.size + 1; placeIds.set(key, id) }
      v[k] = v[k] ? -1 : id
    }
    return v
  })()
  const plainlyDifferent = (a: Int32Array, b: Int32Array): boolean => {
    let n = 0
    for (let k = 0; k < a.length; k++) {
      if (a[k] < 0 || b[k] < 0) return false
      if (a[k] && b[k] && a[k] !== b[k]) n++
    }
    return n > 1
  }
  const DIFFERENT = locationFactor('different')
  const factor = (subjectLoc: number, other: number): number => {
    let f = factorsOf.get(subjectLoc)
    if (!f || f.length <= other) { const g = new Float64Array(locs.length); if (f) g.set(f); factorsOf.set(subjectLoc, g); f = g }
    if (!f[other]) {
      if (plainlyDifferent(placesOf(subjectLoc), placesOf(other))) return f[other] = DIFFERENT
      const from = locs[o.side === 'pred' ? other : subjectLoc], to = locs[o.side === 'pred' ? subjectLoc : other]
      f[other] = locationFactor(compareLocations(from, to)) * (previousLocationGap(from, to) === 1 ? -1 : 1)
    }
    return f[other]
  }

  // Where to look for one kind of work from one location. Most locations usually share the lowest base (they are
  // simply elsewhere), so they are searched together as the whole kind: a nearer activity that belongs to a
  // better location was already considered at its own, higher base.
  const looksOf = new Map<string, Look[]>()
  const looks = (subject: Kind, subjectLoc: number, r: KindRelation): Look[] => {
    const key = `${subject.index}:${r.kind.index}:${subjectLoc}`
    const have = looksOf.get(key)
    if (have) return have
    const found: { group: Cell; base: number }[] = []
    let lowest = Infinity, atLowest = 0
    for (const cell of r.kind.cells) {
      const signed = factor(subjectLoc, cell.loc), f = Math.abs(signed)
      let base: number
      if (r.sameWork && signed < 0) base = NEXT_LOCATION_STRENGTH * r.confidence
      else if (r.strength !== null) base = r.strength * f * r.confidence
      else if (r.pattern && locs[subjectLoc].key === locs[cell.loc].key) base = FIRM_ONLY_STRENGTH * f * r.confidence
      else continue
      found.push({ group: cell, base })
      if (base < lowest) { lowest = base; atLowest = 1 } else if (base === lowest) atLowest++
    }
    const together = found.length === r.kind.cells.length && atLowest > 1
    const out: Look[] = together ? found.filter(x => x.base > lowest) : found
    out.sort((x, y) => y.base - x.base)
    if (together) out.push({ group: r.kind.all, base: lowest })
    looksOf.set(key, out)
    return out
  }

  return (subject, subjectIsLoose) => {
    const p = o.prof.get(subject.id)!
    if (!p.cls.stage) return []
    const at = o.order.get(subject.id)!, wbs = subject.wbs || null, subjectLoc = locOf(p.loc)
    const best: (ScoredActivity & { at: number })[] = []
    const better = (score: number, pos: number, b: { score: number; at: number }) => {
      if (score !== b.score) return score > b.score
      const x = Math.abs(pos - at), y = Math.abs(b.at - at)
      return x !== y ? x < y : pos < b.at
    }
    const consider = (m: Member, base: number, both: boolean, pattern?: SequencingPattern) => {
      let v = base
      if (wbs && m.wbs === wbs) v += WBS_BONUS
      if (both) v += BOTH_LOOSE_BONUS
      if (o.side === 'pred' ? m.at < at : at < m.at) v += FILE_ORDER_BONUS
      if (pattern) v += FIRM_BONUS * pattern.share
      const score = Math.min(MAX_SCORE, v)
      if (best.length === limit && !better(score, m.at, best[limit - 1])) return
      if (best.some(b => b.id === m.id)) return
      let i = best.length
      while (i > 0 && better(score, m.at, best[i - 1])) i--
      best.splice(i, 0, { id: m.id, score, at: m.at })
      if (best.length > limit) best.pop()
    }
    /** The nearest `limit` members on each side of the subject in the file. */
    const nearest = (list: Member[] | undefined, base: number, both: boolean, pattern?: SequencingPattern) => {
      if (!list) return
      let lo = 0, hi = list.length
      while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].at < at) lo = mid + 1; else hi = mid }
      for (let i = lo - 1, n = 0; i >= 0 && n < limit; i--, n++) consider(list[i], base, both, pattern)
      const from = lo < list.length && list[lo].at === at ? lo + 1 : lo // never the subject itself
      for (let i = from, n = 0; i < list.length && n < limit; i++, n++) consider(list[i], base, both, pattern)
    }

    const kind = kindOf(p.cls)
    for (const r of related(kind)) {
      if (best.length === limit && r.most < best[limit - 1].score) break
      for (const { group, base } of looks(kind, subjectLoc, r)) {
        if (best.length === limit && bound(base, r.pattern) < best[limit - 1].score) break
        nearest(group.closing, base, subjectIsLoose, r.pattern)
        nearest(group.other, base, false, r.pattern)
        // The same WBS group scores higher, so its nearest members count even when others are nearer.
        if (wbs) {
          nearest(group.closingByWbs.get(wbs), base, subjectIsLoose, r.pattern)
          nearest(group.otherByWbs.get(wbs), base, false, r.pattern)
        }
      }
    }
    return best.map(({ id, score }) => ({ id, score }))
  }
}
