// WBS used by the P6-style exports: Project → Phase → (work package when split into segments) → activity.
// Activities keep CPM order (early start) inside each node, like a P6 layout grouped by WBS.

import type { CanonicalCategory, GeneratedSchedule, PlanActivity, CpmTimes, ProjectType } from '@/lib/planning/types'
import { PHASES, isCivilType, type SourceWbs, type WbsNode as SourceNode } from '@/lib/planning/types'
import { orderWbs } from '@/lib/planning/wbs-order'

export interface WbsNode {
  code: string          // e.g. "PLN.03.02", unique in the schedule
  path: string          // the code without the project ("03.02")
  short: string         // the node's own part of it ("02")
  name: string
  level: number         // 1 = phase, 2 = work package
  start: string | null
  finish: string | null
  critical: boolean
  children: WbsNode[]
  activities: PlanActivity[]
}

export interface WbsRow {
  kind: 'wbs' | 'activity'
  level: number         // indentation depth: wbs level, or parent level + 1 for activities
  code: string          // WBS code or activity ID
  name: string
  node?: WbsNode
  activity?: PlanActivity
  times?: CpmTimes
  wbsCode: string       // WBS code the row belongs to
}

export const PHASE_LABELS: Record<string, string> = {
  preconstruction: 'Preconstruction', design: 'Design', permitting: 'Permits & Approvals', procurement: 'Procurement',
  sitework: 'Sitework', structure: 'Structure', envelope: 'Building Envelope', mep: 'MEP Systems',
  interiors: 'Interiors', commissioning: 'Commissioning', closeout: 'Closeout',
}

/**
 * Civil / infrastructure work has no envelope, MEP or interiors: bridges, rail lines and plants are
 * described in their own terms (pilot finding: a bridge's overview read "MEP Systems, Interiors").
 */
const CIVIL_PHASE_LABELS: Record<string, string> = {
  ...PHASE_LABELS, sitework: 'Civil & Sitework', structure: 'Structures', envelope: 'Enclosures', mep: 'Systems & Equipment',
  interiors: 'Finishes', commissioning: 'Testing, Startup & Acceptance',
}
const CIVIL_TYPE_PHASE_LABELS: Partial<Record<ProjectType, Record<string, string>>> = {
  highway_bridge: { sitework: 'Right-of-Way, Roadway & Drainage', structure: 'Bridge Structure', commissioning: 'Traffic Switch & Acceptance' },
  transit_rail: { sitework: 'Right-of-Way & Civil', structure: 'Structures, Platforms & Guideway', mep: 'Track, Traction Power & Train Control', commissioning: 'Systems Testing & Safety Certification' },
  water_wastewater: { sitework: 'Civil, Yard Piping & Restoration', structure: 'Process Structures', mep: 'Process, Electrical & Controls' },
  utility_power: { structure: 'Foundations & Steel Structures', mep: 'Electrical Equipment, Bus & Protection', commissioning: 'Testing, Outage & Energization' },
  industrial_process: { structure: 'Foundations & Steel', mep: 'Process Equipment, Electrical & Controls' },
  aviation: { sitework: 'Airfield Civil, Paving & Lighting', structure: 'Structures & Pavement Cure', mep: 'NAVAIDs & Airfield Systems', commissioning: 'Flight Check, Reopening & Acceptance' },
  marine_civil_works: { sitework: 'Cofferdams, Excavation & Tunneling', structure: 'Mass Concrete & Marine Structures', mep: 'Gates, Machinery & Systems', commissioning: 'Operational Testing & Acceptance' },
  environmental_remediation: { procurement: 'Work Plans, Submittals & Procurement', sitework: 'Excavation, Transport & Disposal', mep: 'Treatment Systems', commissioning: 'Sampling, Laboratory & Regulator Acceptance' },
  epc_industrial: { design: 'Engineering (FEED, P&IDs, HAZOP, IFC)', structure: 'Foundations & Steel', mep: 'Equipment, Piping, Electrical & Instrumentation', commissioning: 'Mechanical Completion, Commissioning & Startup' },
}
/** Categories that only occur in civil networks: an uploaded schedule with these is described as civil work. */
const CIVIL_ONLY = new Set<CanonicalCategory>([
  'row_utilities', 'traffic_control', 'in_water_work', 'substructure', 'superstructure', 'deck', 'roadway', 'drainage',
  'pipeline', 'process_structures', 'process_equipment', 'track_systems', 'controls_scada', 'startup_testing', 'cutover',
  'signals_lighting', 'erosion_control', 'restoration', 'concrete_cure', 'tunneling', 'mass_concrete', 'remediation', 'sampling_analysis',
])

/**
 * Phase names for this project: building names for buildings, civil names for civil types (or, when the
 * type is not known, for a network whose activities are clearly civil).
 */
export function phaseLabelsFor(projectType?: string | null, categories: Iterable<string> = []): Record<string, string> {
  if (projectType && isCivilType(projectType)) return { ...CIVIL_PHASE_LABELS, ...CIVIL_TYPE_PHASE_LABELS[projectType as ProjectType] }
  if (projectType) return PHASE_LABELS
  let civil = 0, total = 0
  for (const c of categories) { total++; if (CIVIL_ONLY.has(c as CanonicalCategory)) civil++ }
  return total && civil / total >= 0.15 ? CIVIL_PHASE_LABELS : PHASE_LABELS
}

export function projectCode(name: string): string {
  const letters = name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean).map(w => w[0]).join('').toUpperCase()
  return (letters || 'PLN').slice(0, 6)
}

const minD = (a: string | null, b: string | null) => (!a ? b : !b ? a : a < b ? a : b)
const maxD = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b)

/** The project's own code above an uploaded file's WBS: at most 40 characters, P6's limit for a project ID. */
function sourceRoot(code: string): string {
  const clean = code.replace(/\s+/g, ' ').trim()
  const cut = clean.slice(0, 41), atWord = cut.lastIndexOf(' ')
  return clean.length <= 40 ? clean : (atWord >= 20 ? cut.slice(0, atWord) : clean.slice(0, 40)).trim()
}

/** `nodes` holds every node, also those without activities; `rows` only the ones with work under them. */
export function buildWbs(s: GeneratedSchedule, projectName: string): { root: string; nodes: WbsNode[]; rows: WbsRow[] } {
  const t = s.cpm?.times || {}
  const root = (s.sourceWbs && sourceRoot(s.sourceWbs.code)) || projectCode(projectName)
  const order = (a: PlanActivity, b: PlanActivity) => (t[a.id]?.earlyStart || '').localeCompare(t[b.id]?.earlyStart || '') || a.code.localeCompare(b.code)
  const nodes: WbsNode[] = []
  // Uploaded schedules keep their own WBS, not RunF9's phases: the file's nodes, or else the path text of the activities. A file
  // whose work all sits on the project has no bands (small P6 schedules are often built this way).
  if (s.sourceWbs?.nodes.length) return buildFileWbs(s, root, order, t)
  if (s.activities.some(a => a.wbs)) return buildSourceWbs(s, root, order, t)
  if (s.sourceWbs) return buildFileWbs(s, root, order, t)
  let pi = 0
  // Generated plans: judge by the template work packages (permits and procurement are shared by every type).
  const work = s.activities.filter(a => a.id.startsWith('t-'))
  const labels = phaseLabelsFor(null, (work.length ? work : s.activities).map(a => a.category))
  for (const phase of PHASES) {
    const acts = s.activities.filter(a => a.phase === phase).sort(order)
    if (!acts.length) continue
    pi++
    const no = String(pi).padStart(2, '0')
    const node: WbsNode = { code: `${root}.${no}`, path: no, short: no, name: labels[phase] || phase, level: 1, start: null, finish: null, critical: false, children: [], activities: [] }
    // Segmented activities ("t-finishes#1..n") become a level-2 work package.
    const packages = new Map<string, PlanActivity[]>()
    for (const a of acts) {
      const base = a.id.includes('#') ? a.id.split('#')[0] : ''
      if (base) packages.set(base, [...(packages.get(base) || []), a])
    }
    let wi = 0
    const pkgNode = new Map<string, WbsNode>()
    for (const a of acts) {
      const base = a.id.includes('#') ? a.id.split('#')[0] : ''
      if (base && packages.get(base)!.length > 1) {
        let pn = pkgNode.get(base)
        if (!pn) {
          wi++
          const sub = String(wi).padStart(2, '0')
          pn = { code: `${node.code}.${sub}`, path: `${node.path}.${sub}`, short: sub, name: a.name.replace(/ — (Level|Levels|Area|Sequence) .*$/, ''), level: 2, start: null, finish: null, critical: false, children: [], activities: [] }
          pkgNode.set(base, pn)
          node.children.push(pn)
        }
        pn.activities.push(a)
      } else {
        node.activities.push(a)
      }
    }
    const roll = (n: WbsNode) => {
      for (const c of n.children) roll(c)
      for (const x of [...n.activities, ...n.children]) {
        const tm = 'id' in x ? t[(x as PlanActivity).id] : undefined
        const st = tm ? tm.earlyStart : (x as WbsNode).start
        const fi = tm ? tm.earlyFinish : (x as WbsNode).finish
        n.start = minD(n.start, st ?? null)
        n.finish = maxD(n.finish, fi ?? null)
        n.critical = n.critical || (tm ? tm.critical : (x as WbsNode).critical)
      }
    }
    roll(node)
    nodes.push(node)
  }

  return { root, nodes, rows: emitRows(nodes, t) }
}

function emitRows(nodes: WbsNode[], t: Record<string, CpmTimes>): WbsRow[] {
  const rows: WbsRow[] = []
  const emit = (n: WbsNode) => {
    rows.push({ kind: 'wbs', level: n.level, code: n.code, name: n.name, node: n, wbsCode: n.code })
    // Interleave loose activities and packages in start order.
    const items: { start: string; row: () => void }[] = [
      ...n.activities.map(a => ({ start: t[a.id]?.earlyStart || '', row: () => rows.push({ kind: 'activity' as const, level: n.level + 1, code: a.code, name: a.name, activity: a, times: t[a.id], wbsCode: n.code }) })),
      ...n.children.map(c => ({ start: c.start || '', row: () => emit(c) })),
    ].sort((x, y) => x.start.localeCompare(y.start))
    for (const it of items) it.row()
  }
  for (const n of nodes) emit(n)
  return rows
}

/**
 * Reads source WBS paths like "1.2.3 Foundations": the code path, then the leaf name after the first
 * space. A code or band name that itself holds a space ("Level 1", "Site Work.A") cannot be told
 * from that form by one path alone, but it shows across the schedule: two different paths would share
 * a code and disagree on its name ("Level" named "1" and "2"). Those paths are kept whole (the text is
 * the code path, its last part the name) so distinct WBS nodes are never merged.
 */
export function sourceWbsSplitter(paths: Iterable<string | null | undefined>): (path: string) => { code: string; name: string } | null {
  const split = (p: string) => p.trim().match(/^(\S+)(?:\s+(.+))?$/)
  const namesOf = new Map<string, Set<string>>()
  for (const p of paths) {
    const m = p ? split(p) : null
    if (!m || !m[2]) continue
    let set = namesOf.get(m[1])
    if (!set) namesOf.set(m[1], (set = new Set()))
    set.add(m[2])
  }
  return path => {
    const m = split(path)
    if (!m) return null
    if (m[2] && (namesOf.get(m[1])?.size ?? 0) > 1) return { code: path.trim().replace(/\s+/g, ' '), name: '' }
    return { code: m[1], name: m[2] || '' }
  }
}

/* ─── the file's own nodes ───────────────────────────── */

export interface PlacedNode { id: string; path: string; short: string; name: string; level: number; parent: PlacedNode | null }

/**
 * The file's nodes in its own order, parents before children, each with its code path. Nodes are told apart by id: "L1" is a
 * different node under every tower. Two siblings with the same code (no P6 file has them) get a number, since P6 and MS Project
 * need every code once.
 */
export function placeNodes(nodes: readonly SourceNode[], fullCodes = false): Map<string, PlacedNode> {
  const out = new Map<string, PlacedNode>(), used = new Set<string>()
  for (const n of orderWbs([...nodes])) {
    const parent = (n.parentId && out.get(n.parentId)) || null
    const code = n.code.trim() || n.id
    const full = fullCodes || !!n.fullCode
    const own = full && parent && code.startsWith(`${parent.path}.`) && code.length > parent.path.length + 1 ? code.slice(parent.path.length + 1) : code
    const at = (x: string) => (parent && !(full && own === code) ? `${parent.path}.${x}` : x)
    let short = own
    for (let k = 2; used.has(at(short)); k++) short = `${own}-${k}`
    used.add(at(short))
    out.set(n.id, { id: n.id, path: at(short), short, name: n.name.trim() || code, level: parent ? parent.level + 1 : 1, parent })
  }
  return out
}

/** "A.L1 Level 1", as an activity's WBS is written; the code alone when the node has no name of its own. */
export const nodeLabel = (n: PlacedNode) => (n.name === n.short || n.name === n.path ? n.path : `${n.path} ${n.name}`)
/** "Tower A > Level 1 > Structure" */
export const nodeNames = (n: PlacedNode): string => (n.parent ? `${nodeNames(n.parent)} > ${n.name}` : n.name)
/** The node and everything above it, outermost first. */
export const lineage = (n: PlacedNode): PlacedNode[] => (n.parent ? [...lineage(n.parent), n] : [n])

/**
 * The level a by-WBS table starts at: 1, or deeper when everything sits under a single node (many files put the whole project
 * under one named after it, which would make a table of one row).
 */
export function leadLevel(used: Iterable<PlacedNode>): number {
  const paths = [...new Set(used)].map(lineage)
  let level = 1
  while (paths.length && paths.every(p => p.length > level && p[level - 1] === paths[0][level - 1])) level++
  return level
}

/** An uploaded activity's WBS in words for lists: "A.L1.STR Tower A > Level 1 > Structure", or the file's own text without nodes. */
export function wbsText(wbs: SourceWbs | null | undefined, sourceType?: string | null): (a: { wbs?: string | null; wbsId?: string | null }) => string {
  const placed = placeNodes(wbs?.nodes ?? [], sourceType === 'ms_xml')
  return a => {
    const n = a.wbsId ? placed.get(a.wbsId) : undefined
    return n ? (n.parent ? `${n.path} ${nodeNames(n)}` : nodeLabel(n)) : a.wbs || ''
  }
}

/** The WBS code of an uploaded activity without the project, '' when it has none. */
export function sourcePathOf(s: GeneratedSchedule): (a: PlanActivity) => string {
  if (s.sourceWbs?.nodes.length) {
    const placed = placeNodes(s.sourceWbs.nodes, s.sourceWbs.fullCodes)
    return a => (a.wbsId && placed.get(a.wbsId)?.path) || ''
  }
  const split = sourceWbsSplitter(s.activities.map(a => a.wbs))
  return a => (a.wbs ? split(a.wbs)?.code ?? '' : '')
}

/** The tree of the file's nodes in file order. As in P6, a node's own activities come before the nodes below it; those on the project itself lead. */
function buildFileWbs(s: GeneratedSchedule, root: string, order: (a: PlanActivity, b: PlanActivity) => number, t: Record<string, CpmTimes>) {
  const top: WbsNode[] = [], byId = new Map<string, WbsNode>(), loose: PlanActivity[] = []
  for (const p of placeNodes(s.sourceWbs!.nodes, s.sourceWbs!.fullCodes).values()) {
    const n: WbsNode = { code: `${root}.${p.path}`, path: p.path, short: p.short, name: p.name, level: p.level, start: null, finish: null, critical: false, children: [], activities: [] }
    byId.set(p.id, n)
    ;(p.parent ? byId.get(p.parent.id)!.children : top).push(n)
  }
  for (const a of [...s.activities].sort(order)) ((a.wbsId && byId.get(a.wbsId)?.activities) || loose).push(a)
  top.forEach(n => rollUp(n, t))
  const rows: WbsRow[] = []
  const act = (a: PlanActivity, level: number, wbsCode: string) => rows.push({ kind: 'activity', level, code: a.code, name: a.name, activity: a, times: t[a.id], wbsCode })
  const emit = (n: WbsNode): void => {
    const at = rows.length
    rows.push({ kind: 'wbs', level: n.level, code: n.code, name: n.name, node: n, wbsCode: n.code })
    for (const a of n.activities) act(a, n.level + 1, n.code)
    n.children.forEach(emit)
    if (rows.length === at + 1) rows.pop()
  }
  for (const a of loose) act(a, 1, root)
  top.forEach(emit)
  return { root, nodes: top, rows }
}

function rollUp(n: WbsNode, t: Record<string, CpmTimes>): void {
  for (const c of n.children) rollUp(c, t)
  for (const a of n.activities) {
    const tm = t[a.id]
    n.start = minD(n.start, tm?.earlyStart ?? null)
    n.finish = maxD(n.finish, tm?.earlyFinish ?? null)
    n.critical = n.critical || !!tm?.critical
  }
  for (const c of n.children) { n.start = minD(n.start, c.start); n.finish = maxD(n.finish, c.finish); n.critical = n.critical || c.critical }
}

/** WBS tree from source paths like "1.2.3 Foundations" (P6 short names joined by '.', leaf name after a space). */
function buildSourceWbs(s: GeneratedSchedule, root: string, order: (a: PlanActivity, b: PlanActivity) => number, t: Record<string, CpmTimes>) {
  const top: WbsNode[] = []
  const byKey = new Map<string, WbsNode>()
  const splitPath = sourceWbsSplitter(s.activities.map(a => a.wbs))
  const nodeFor = (path: string): WbsNode | null => {
    const sp = splitPath(path)
    if (!sp) return null
    const m = [path, sp.code, sp.name]
    const parts = sp.code.split('.').map(x => x.trim()).filter(Boolean)
    let parent: WbsNode | null = null
    let key = ''
    parts.forEach((part, i) => {
      key = key ? `${key}.${part}` : part
      let n = byKey.get(key)
      if (!n) {
        const name = i === parts.length - 1 && m[2] ? m[2] : part
        n = { code: `${root}.${key}`, path: key, short: part, name, level: i + 1, start: null, finish: null, critical: false, children: [], activities: [] }
        byKey.set(key, n)
        if (parent) parent.children.push(n)
        else top.push(n)
      } else if (i === parts.length - 1 && m[2] && n.name === part) n.name = m[2] // first met as the parent of another path
      parent = n
    })
    return parent
  }
  const loose: PlanActivity[] = []
  for (const a of [...s.activities].sort(order)) {
    const n = a.wbs ? nodeFor(a.wbs) : null
    if (n) n.activities.push(a)
    else loose.push(a)
  }
  if (loose.length) top.push({ code: `${root}.UNASSIGNED`, path: 'UNASSIGNED', short: 'UNASSIGNED', name: 'No WBS', level: 1, start: null, finish: null, critical: false, children: [], activities: loose })
  top.forEach(n => rollUp(n, t))
  return { root, nodes: top, rows: emitRows(top, t) }
}
