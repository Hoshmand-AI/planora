'use client'

import { AskTextHost } from '@/components/AskText'
import { useState, useEffect, createContext, useContext, useCallback, useRef, Suspense, Fragment } from 'react'
import type { DataLocation } from '@/lib/server/data-location'
import { FileSourcePicker } from '@/components/FileSourcePicker'
import { Disclosure } from '@/components/Disclosure'
import Link from 'next/link'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import {
  LayoutGrid, Plus, BarChart3, Upload,
  LogOut, X, ChevronDown, ChevronRight, Check, Lock, UserCog, Building2, KeyRound, MailCheck, PanelLeftClose, PanelLeftOpen, Trash2,
  MessageSquare,
  FileText,
  Wrench,
  Home,
  LayoutDashboard,
  CalendarRange,
  Activity,
  FolderOpen,
  Camera,
  Layers,
  LifeBuoy,
} from 'lucide-react'
import { fmtDate } from '@/lib/format'
import { siteCaptureEnabled } from '@/lib/site/capture'
import { PROJECT_TYPES, PROJECT_TYPE_LABELS } from '@/lib/planning/types'
import { Logo } from '@/components/Logo'
import { WorkspaceSelect } from '@/components/WorkspaceSelect'
import { PROVIDER_LABEL, type ProviderName } from '@/lib/llm/gateway'
import { ImportExceptions } from '@/components/ImportExceptions'
import { MoreMenu } from '@/components/MoreMenu'
import { SampleTag } from '@/components/DataCenterSample'
import { openAfterUpload } from '@/lib/planning/upload-rules'
import { HelpPanel, NewDot, useHelp } from '@/components/HelpPanel'
import { isSampleKey } from '@/lib/planning/sample-key'
import { digitsFont } from '../fonts/digits'
import { tooLargeMessage } from '@/lib/upload-limit'
import type { ExceptionReport } from '@/lib/parsers/exceptions'

/* ─── Types ─────────────────────────────────────────── */
interface User     { id: string; email: string; name: string; plan: string; role?: string }
interface Schedule {
  id: string; name: string; version: string; activityCount: number
  uploadedAt: string; varianceDays: number | null; criticalCount: number
  percentComplete: number; sourceType: string
  projectStart: string | null; projectFinish: string | null; dataDate: string | null
  analysis?: { progressMode?: string; status?: string } | null
  inHistory?: boolean
  classification?: string | null
  uploadOrigin?: string | null
  historyOverride?: boolean
  /** Update series key (the file's project ID) */
  projectKey?: string | null; workspaceId?: string | null
}

interface AppContextType {
  user: User | null
  schedules: Schedule[]
  selectedSchedule: Schedule | null
  setSelectedSchedule: (s: Schedule | null) => void
  refreshSchedules: () => Promise<void>
  metrics: Record<string, unknown> | null
  refreshMetrics: () => Promise<void>
  /** The open project's numbers could not be loaded (metrics is null): pages say so instead of waiting forever */
  metricsError: boolean
  /** Organization the user belongs to */
  org: { id: string; name: string; dataLocation?: DataLocation } | null
  /** What the user's role allows (read, plan.write, schedule.write, plan.review, …) */
  can: (permission: string) => boolean
  /** Opens the upload dialog (empty states use it as their one action); without upload rights it opens Build */
  openUpload: () => void
}

const AppContext = createContext<AppContextType>({
  user: null, schedules: [], selectedSchedule: null, setSelectedSchedule: () => {},
  refreshSchedules: async () => {}, metrics: null, refreshMetrics: async () => {}, metricsError: false,
  org: null, can: () => false, openUpload: () => {},
})

export const useApp = () => useContext(AppContext)

/* ─── Navigation ─────────────────────────────────────── */
// Level 1 (sidebar): where you are in the firm. Level 2 (project tabs): what you are looking at in
// one project. Every project page names its project in the URL (?schedule=<id>).
const NAV = [
  { href: '/dashboard',         icon: LayoutGrid,    label: 'Projects' },
  { href: '/dashboard/plan',    icon: Plus,          label: 'New project' },
  { href: '/dashboard/programs', icon: Layers,       label: 'Master schedule' },
  { href: '/dashboard/history', icon: BarChart3,     label: 'Firm insights' },
  { href: '/dashboard/org',     icon: Building2,     label: 'Organization' },
]
/**
 * Tabs inside one project, in the order of the questions a person asks: will we finish on time, what is the plan,
 * what is wrong with it, what do the records say, what do I send. Each is named for what it shows, and says so
 * in one line. A tab with more than one view lists them; the view switch sits under the tabs.
 */
export const PROJECT_TABS: { href: string; label: string; hint: string; views?: { href: string; label: string }[] }[] = [
  { href: '/dashboard/project',   label: 'Overview',        hint: 'Will we finish on time, and what needs attention today.' },
  { href: '/dashboard/timeline',  label: 'Gantt chart',     hint: 'The plan, activity by activity.',
    views: [{ href: '/dashboard/timeline', label: 'Gantt' }, { href: '/dashboard/resources', label: 'Resources' }] },
  { href: '/dashboard/quality',   label: 'Health',          hint: 'What is wrong with the schedule, and what delayed it.',
    views: [{ href: '/dashboard/quality', label: 'Schedule quality' }, { href: '/dashboard/time-impact', label: 'Delays' }] },
  { href: '/dashboard/site',      label: 'Site',            hint: 'What was seen on site: photos and notes, by place and activity.' },
  { href: '/dashboard/documents', label: 'Project records', hint: 'Emails, minutes, daily reports and contract documents. RunF9 reads them for anything that affects the schedule.' },
  { href: '/dashboard/reports',   label: 'Reports',         hint: 'What you send to the owner.',
    views: [{ href: '/dashboard/reports', label: 'Written reports' }, { href: '/dashboard/earned-value', label: 'Earned value' }] },
]
const TAB_ICON: Record<string, typeof LayoutGrid> = {
  '/dashboard/project': LayoutDashboard, '/dashboard/timeline': CalendarRange, '/dashboard/quality': Activity,
  '/dashboard/site': Camera, '/dashboard/documents': FolderOpen, '/dashboard/reports': FileText,
}
/** One row of the sidebar: an icon and a name; the current one is tinted with a bar on its left edge. */
const sideItem = (active: boolean, open: boolean) =>
  `relative flex items-center gap-3 py-2 rounded-lg text-subhead transition-colors ${open ? 'px-3' : 'justify-center px-0'} ${active ? "bg-accent-100 text-ink font-semibold before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-full before:bg-accent-600 before:content-['']" : 'text-warm-700 font-medium hover:bg-warm-100 hover:text-ink'}`
/** The name of the page a path shows, for the top bar. */
const pageLabel = (pathname: string) => {
  for (const t of PROJECT_TABS) {
    const v = t.views?.find(x => pathname.startsWith(x.href))
    if (v) return `${t.label} · ${v.label}`
    if (pathname.startsWith(t.href)) return t.label
  }
  if (pathname.startsWith('/dashboard/ask')) return 'Ask'
  if (pathname.startsWith('/dashboard/tools')) return 'Analysis tools'
  if (pathname.startsWith('/dashboard/account')) return 'Account and security'
  if (/^\/dashboard\/plan\/[^/]+/.test(pathname)) return 'Plan'
  if (pathname.startsWith('/dashboard/plan')) return 'New project'
  if (pathname.startsWith('/dashboard/programs')) return 'Master schedule'
  if (pathname.startsWith('/dashboard/history')) return 'Firm insights'
  if (pathname.startsWith('/dashboard/org')) return 'Organization'
  if (pathname.startsWith('/dashboard/platform')) return 'Platform'
  if (pathname.startsWith('/dashboard/help')) return 'Help'
  return 'Projects'
}
const tabPaths = (t: (typeof PROJECT_TABS)[number]) => [t.href, ...(t.views ?? []).map(v => v.href)]
/** Pages that work on one project: they show the project header and tabs. Ask and the analysis tools are reached from the header. */
const SCHEDULE_PAGES = [...PROJECT_TABS.flatMap(tabPaths), '/dashboard/ask', '/dashboard/tools']
const isProjectPage = (pathname: string) => SCHEDULE_PAGES.some(p => pathname.startsWith(p))

const navActive = (pathname: string, href: string) =>
  href === '/dashboard' ? pathname === '/dashboard' || pathname.startsWith('/dashboard/portfolio') || isProjectPage(pathname) || /^\/dashboard\/plan\/./.test(pathname)
  : href === '/dashboard/plan' ? pathname === '/dashboard/plan'
  : pathname.startsWith(href)

const STATUS_PILL: Record<string, { label: string; cls: string; dot: string }> = {
  at_risk: { label: 'At risk', cls: 'text-status-at-risk bg-status-at-risk-bg', dot: 'bg-status-at-risk' },
  attention: { label: 'Watch', cls: 'text-status-attention bg-status-attention-bg', dot: 'bg-status-attention' },
  on_track: { label: 'On track', cls: 'text-status-on-track bg-status-on-track-bg', dot: 'bg-status-on-track' },
  complete: { label: 'Complete', cls: 'text-status-on-track bg-status-on-track-bg', dot: 'bg-status-on-track' },
  no_baseline: { label: 'No baseline yet', cls: 'text-warm-700 bg-warm-100', dot: 'bg-warm-400' },
}

interface LlmStatus { mode: 'cloud' | 'local' | 'offline'; airgapped: boolean; provider?: ProviderName | null; model: string | null; certified?: boolean; host: string | null; error?: string }
/** "claude-opus-5-5 (Anthropic (Claude))", plus a note when the model is an approved alternate rather than certified. */
const modelLine = (l: LlmStatus) => `${l.model}${l.provider ? ` · ${PROVIDER_LABEL[l.provider]}` : ''}${l.certified === false ? ' · approved alternate (not certified; quality may differ)' : ''}`
const aiLabel = (l: LlmStatus | null) => !l ? '' : l.mode === 'cloud' ? 'Cloud AI' : l.mode === 'local' ? 'On-prem AI' : 'AI off · rules only'

/** Schedule id a deep link asks for: /dashboard/project?schedule=<id> (Home links) or ?id=<id>; old /dashboard?schedule= links too. */
function deepLinkedScheduleId(pathname: string, params: { get(name: string): string | null }): string | null {
  if (pathname !== '/dashboard' && !isProjectPage(pathname)) return null
  return params.get('schedule') || params.get('id') || null
}

/** Opens the schedule a deep link names once the list is loaded (and again whenever the link changes). */
function ScheduleDeepLink({ schedules, loaded, select, onMissing }: { schedules: Schedule[]; loaded: boolean; select: (s: Schedule) => void; onMissing: (missing: boolean) => void }) {
  const pathname = usePathname()
  const params = useSearchParams()
  const wanted = deepLinkedScheduleId(pathname, params)
  const applied = useRef<string | null>(null)
  useEffect(() => {
    if (!wanted || applied.current === wanted) return
    const s = schedules.find(x => x.id === wanted)
    if (!s) return
    applied.current = wanted
    select(s)
  }, [wanted, schedules, select])
  // The link names a project that is not in this user's list (deleted, or another organization's).
  useEffect(() => { onMissing(!!wanted && loaded && !schedules.some(x => x.id === wanted)) }, [wanted, loaded, schedules, onMissing])
  return null
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Keeps something on screen for a moment after it closes, so it can leave the way it came. */
function usePresence(open: boolean, ms = 200) {
  const [mounted, setMounted] = useState(open)
  useEffect(() => {
    if (open) { setMounted(true); return }
    const t = setTimeout(() => setMounted(false), ms)
    return () => clearTimeout(t)
  }, [open, ms])
  return { mounted: open || mounted, closing: !open && mounted }
}

/** Where a flick would come to rest: the same decay a scroll view uses. */
const projectFlick = (velocity: number, rate = 0.998) => (velocity / 1000) * rate / (1 - rate)

/**
 * A modal dialog: named by its heading, takes focus when it opens, keeps Tab inside, closes on Escape and gives focus back.
 * It leaves the way it arrived. On a phone it is a sheet: drag the bar at its top down and it follows the finger,
 * then closes or springs back depending on where the flick was heading.
 */
function Dialog({ labelledBy, onClose, className, closing = false, children }: { labelledBy: string; onClose: () => void; className: string; closing?: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; startY: number; samples: { y: number; t: number }[] } | null>(null)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    ref.current?.focus()
    return () => { if (before && document.contains(before)) before.focus() }
  }, [])
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); return }
    if (e.key !== 'Tab' || !ref.current) return
    const items = Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => el.offsetParent !== null)
    if (!items.length) { e.preventDefault(); return }
    const first = items[0], last = items[items.length - 1], at = document.activeElement
    if (e.shiftKey && (at === first || at === ref.current)) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus() }
  }
  const onHandleDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (closing || !ref.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, startY: e.clientY, samples: [{ y: e.clientY, t: e.timeStamp }] }
    ref.current.style.transition = 'none'
  }
  const onHandleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current, el = ref.current
    if (!d || !el || e.pointerId !== d.id) return
    d.samples.push({ y: e.clientY, t: e.timeStamp })
    if (d.samples.length > 5) d.samples.shift()
    const dy = e.clientY - d.startY
    // Down follows the finger; up resists more the further it is pulled, since there is nothing above.
    const y = dy >= 0 ? dy : -(Math.abs(dy) * 0.55 * 80) / (80 + 0.55 * Math.abs(dy))
    el.style.transform = `translateY(${y}px)`
  }
  const onHandleUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current, el = ref.current
    if (!d || !el || e.pointerId !== d.id) return
    drag.current = null
    const a = d.samples[0], b = d.samples[d.samples.length - 1]
    const velocity = b.t > a.t ? ((b.y - a.y) / (b.t - a.t)) * 1000 : 0
    const dy = e.clientY - d.startY
    if (e.type === 'pointerup' && dy + projectFlick(velocity) > el.offsetHeight * 0.45) { onClose(); return }
    el.style.transition = 'transform 320ms var(--ease-out)'
    el.style.transform = ''
  }
  return (
    <div className={`${closing ? 'scrim-out pointer-events-none' : 'scrim-in'} fixed inset-0 bg-black/55 z-50 flex items-end md:items-center justify-center p-0 md:p-4`}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={labelledBy} tabIndex={-1} onKeyDown={onKeyDown} className={`${className} ${closing ? 'dialog-out' : 'dialog-in'} relative focus:outline-none`}>
        <div aria-hidden="true" onPointerDown={onHandleDown} onPointerMove={onHandleMove} onPointerUp={onHandleUp} onPointerCancel={onHandleUp}
          className="md:hidden absolute inset-x-0 top-0 h-11 touch-none cursor-grab" />
        {children}
      </div>
    </div>
  )
}

/* ─── Layout ─────────────────────────────────────────── */
export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const router   = useRouter()
  const pathname = usePathname()
  // The Master schedule entry appears once there is one: it is built from the Projects list, not from the menu.
  const [hasPrograms, setHasPrograms] = useState(false)
  useEffect(() => {
    const check = () => fetch('/api/programs').then(r => (r.ok ? r.json() : null)).then(d => { if (d) setHasPrograms((d.programs ?? []).length > 0) }).catch(() => {})
    check()
    window.addEventListener('runf9:programs-changed', check)
    return () => window.removeEventListener('runf9:programs-changed', check)
  }, [])
  const nav = NAV.filter(n => n.href !== '/dashboard/programs' || hasPrograms || pathname.startsWith('/dashboard/programs'))

  const [user,             setUser]             = useState<User | null>(null)
  const [schedules,        setSchedules]        = useState<Schedule[]>([])
  const [selectedSchedule, setSelectedSchedule] = useState<Schedule | null>(null)
  const [metrics,          setMetrics]          = useState<Record<string, unknown> | null>(null)
  const [authError,        setAuthError]        = useState(false)
  const [metricsError,     setMetricsError]     = useState(false)
  const [schedulesLoaded,  setSchedulesLoaded]  = useState(false)
  const [schedulesError,   setSchedulesError]   = useState(false)
  const [linkMissing,      setLinkMissing]      = useState(false)

  const [showUpload,       setShowUpload]       = useState(false)
  const [showScheduleList, setShowScheduleList] = useState(false)
  const [projectFilter,    setProjectFilter]    = useState('')
  const [showSettings,     setShowSettings]     = useState(false)
  const [showHelp,         setShowHelp]         = useState(false)
  const helpDialog = usePresence(showHelp)
  const uploadDialog = usePresence(showUpload), listDialog = usePresence(showScheduleList), settingsDialog = usePresence(showSettings)
  const [uploading,        setUploading]        = useState(false)
  const [uploadError,      setUploadError]      = useState('')
  const [uploadSummary,    setUploadSummary]    = useState<{ scheduleId: string; activitiesImported: number; relationshipsImported: number; calendarsImported: number; classifiedPct: number; dataQuestions: number; warnings: string[]; importExceptions?: ExceptionReport | null } | null>(null)
  const [llm,              setLlm]              = useState<LlmStatus | null>(null)
  const [org,              setOrg]              = useState<{ id: string; name: string; dataLocation?: DataLocation } | null>(null)
  const [permissions,      setPermissions]      = useState<string[]>([])
  const [mfaSetupRequired, setMfaSetupRequired] = useState(false)
  const [emailUnconfirmed, setEmailUnconfirmed] = useState(false)
  const [platformAdmin,    setPlatformAdmin]    = useState(false)
  const [emailWhy,         setEmailWhy]         = useState(false)
  const [resend,           setResend]           = useState<{ busy: boolean; note: string; ok: boolean }>({ busy: false, note: '', ok: false })
  const can = useCallback((p: string) => permissions.includes(p), [permissions])
  const inProject = isProjectPage(pathname)
  const openHelpDialog = useCallback(() => { setShowSettings(false); setShowHelp(true) }, [])
  const help = useHelp(!!user && !mfaSetupRequired, pathname, inProject ? selectedSchedule : null, openHelpDialog)
  // Ask AI is a chat: on screens tall enough, the page is exactly one screen high and only the conversation scrolls.
  const fillScreen = pathname.startsWith('/dashboard/ask')
  // Sidebar: a full 240px panel on desktops, a 72px icon rail on tablets (iPad portrait), and the user's
  // own choice once they press the collapse/expand button (remembered in this browser).
  const [railPref, setRailPref] = useState<'open' | 'closed' | null>(null)
  const [wide, setWide] = useState(true)
  useEffect(() => {
    try { const v = localStorage.getItem('runf9.sidebar'); if (v === 'open' || v === 'closed') setRailPref(v) } catch { /* storage blocked */ }
    const mq = window.matchMedia('(min-width: 1024px)')
    const on = () => setWide(mq.matches)
    on(); mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  const sidebarOpen = railPref ? railPref === 'open' : wide
  const tabsRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const nav = tabsRef.current, here = nav?.querySelector<HTMLElement>('[aria-current="page"]')
    if (nav && here && (here.offsetLeft + here.offsetWidth > nav.scrollLeft + nav.clientWidth - 56 || here.offsetLeft < nav.scrollLeft)) {
      nav.scrollTo({ left: Math.max(0, here.offsetLeft - 24) })
    }
    // Also when the project arrives: on a first load the strip is not rendered yet when the path is first seen,
    // so the current tab (Documents, Reports) stayed out of view on a phone.
  }, [pathname, selectedSchedule?.id])
  const toggleSidebar = () => {
    const next = sidebarOpen ? 'closed' : 'open'
    setRailPref(next)
    try { localStorage.setItem('runf9.sidebar', next) } catch { /* storage blocked */ }
  }

  /* ── Auth ── */
  useEffect(() => {
    fetch('/api/auth').then(r => r.json()).then(data => {
      if (!data.user) { router.push('/auth'); return }
      setUser(data.user)
      setOrg(data.org ?? null)
      setPermissions(data.permissions ?? [])
      setMfaSetupRequired(!!data.security?.mfaSetupRequired)
      setEmailUnconfirmed(!!data.security?.emailDelivery && !data.security?.emailVerified)
      setPlatformAdmin(data.platformAdmin === true)
    }).catch(() => setAuthError(true))
  }, [router])

  // The organization requires two-step verification: everything else waits until it's set up.
  // Two-step verification may have just been turned on (Account page), so ask again before sending anyone back there.
  useEffect(() => {
    if (!mfaSetupRequired || pathname === '/dashboard/account') return
    let live = true
    fetch('/api/auth').then(r => (r.ok ? r.json() : null)).catch(() => null).then(data => {
      if (!live) return
      if (data?.user && data.security && !data.security.mfaSetupRequired) setMfaSetupRequired(false)
      else router.push('/dashboard/account?setup=mfa')
    })
    return () => { live = false }
  }, [mfaSetupRequired, pathname, router])

  /* ── Data ── */
  const loadSchedules = useCallback(async (honorLink: boolean) => {
    // A failed load is not "no projects": keep what is on screen and say the list could not be loaded.
    const res  = await fetch('/api/schedules').catch(() => null)
    const data = res?.ok ? await res.json().catch(() => null) : null
    if (!data || !Array.isArray(data.schedules)) { setSchedulesError(true); return }
    const list: Schedule[] = data.schedules
    setSchedulesError(false)
    setSchedulesLoaded(true)
    setSchedules(list)
    setSelectedSchedule(cur => {
      if (cur) {
        // Keep the open project, with what was just saved on it (classification, progress mode, label…).
        // The same object is kept when nothing changed, so effects keyed on it do not run again.
        const fresh = list.find(s => s.id === cur.id)
        return fresh && JSON.stringify(fresh) !== JSON.stringify(cur) ? fresh : cur
      }
      if (!list.length) return cur
      // Honor a deep link on first load instead of flashing the newest schedule.
      const wanted = !honorLink || typeof window === 'undefined' ? null : deepLinkedScheduleId(window.location.pathname, new URLSearchParams(window.location.search))
      // A link to a project that is not in the list opens nothing (the header says so), never a different project.
      if (wanted) return list.find(s => s.id === wanted) ?? null
      return list[0]
    })
  }, [])
  const refreshSchedules = useCallback(() => loadSchedules(true), [loadSchedules])

  // Only the latest selection's metrics may land (a slower earlier request must not overwrite them).
  const metricsFor = useRef<string | null>(null)
  const refreshMetrics = useCallback(async () => {
    metricsFor.current = selectedSchedule?.id ?? null
    setMetricsError(false)
    if (!selectedSchedule) { setMetrics(null); return }
    const id = selectedSchedule.id
    // Never show one project's numbers under another project's name while the new ones load.
    setMetrics(m => (m && m.scheduleId === id ? m : null))
    try {
      const res  = await fetch(`/api/schedules?id=${id}`)
      const data = await res.json()
      if (metricsFor.current !== id) return
      setMetrics(data.metrics ? { ...data.metrics, scheduleId: id, brief: data.brief ?? null, warnings: data.schedule?.warnings ?? [] } : null)
      if (!data.metrics) setMetricsError(true)
    } catch {
      if (metricsFor.current === id) { setMetrics(null); setMetricsError(true) }
    }
  }, [selectedSchedule])

  // How many things on the open project need action today (the Overview tab carries the count).
  const [todayCount, setTodayCount] = useState(0)
  const onToday = pathname.startsWith('/dashboard/project')
  useEffect(() => {
    setTodayCount(0)
    if (!selectedSchedule || !user || mfaSetupRequired) return
    let live = true
    // The viewer's own date (the server's clock is UTC), and only refetched on a project switch or when the Overview tab is entered or left.
    const d = new Date(), asOf = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    fetch(`/api/schedules/${encodeURIComponent(selectedSchedule.id)}/brief?asOf=${asOf}&tz=${d.getTimezoneOffset()}`).then(r => (r.ok ? r.json() : null))
      .then(d => { if (live && d) setTodayCount((d.alerts as { level: string }[]).filter(a => a.level === 'act').length) }).catch(() => {})
    return () => { live = false }
  }, [selectedSchedule, user, mfaSetupRequired, onToday])

  // Removes the open upload (wrong file, or one that must not be here). The server audits it.
  const deleteUpload = async () => {
    const s = selectedSchedule
    if (!s || !confirm(`Delete "${s.name} (${s.version})"?\n\nThis removes the upload, its activities, the edits made in RunF9 and its analysis for everyone in your organization. It cannot be undone.`)) return
    const res = await fetch(`/api/schedules?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' }).catch(() => null)
    if (!res?.ok) { const d = res ? await res.json().catch(() => ({})) : {}; alert(d.error || 'The upload was not deleted. Try again.'); return }
    setSelectedSchedule(null); setMetrics(null)
    await loadSchedules(false) // the address still names the upload that was just deleted
    router.push('/dashboard')
  }

  useEffect(() => { if (user && !mfaSetupRequired) refreshSchedules() }, [user, mfaSetupRequired, refreshSchedules])
  useEffect(() => { if (user && !mfaSetupRequired) fetch('/api/system').then(r => r.json()).then(d => setLlm(d.llm || null)).catch(() => {}) }, [user])
  useEffect(() => { if (selectedSchedule) refreshMetrics() }, [selectedSchedule, refreshMetrics])

  /* ── Upload ── */
  const handleUpload = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setUploading(true)
    setUploadError('')
    const form = new FormData(e.currentTarget)
    try {
      const res  = await fetch('/api/schedules', { method: 'POST', body: form })
      // The hosting platform refuses an oversized body with its own non-JSON 413 page.
      if (res.status === 413 && !res.headers.get('content-type')?.includes('application/json')) { setUploadError(tooLargeMessage('schedule')); return }
      const data = await res.json()
      if (!res.ok) { setUploadError(data.error); return }
      await refreshSchedules()
      // An older update of the open project is added behind it: the newest one stays open.
      const opened = openAfterUpload(inProject ? selectedSchedule : null, data.schedule as Schedule)
      setSelectedSchedule(opened)
      setUploadSummary({ ...data.summary, scheduleId: data.schedule.id })
      // Open the new upload: on its project page, or on the same tab of the project when it is an update.
      router.push(`${inProject ? pathname : '/dashboard/project'}?schedule=${opened.id}`)
    } catch {
      setUploadError('Upload failed. Please try again.')
    } finally {
      setUploading(false)
    }
  }

  const resendConfirmation = async () => {
    setResend({ busy: true, note: '', ok: false })
    try {
      const res = await fetch('/api/account', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'resend_verification' }) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setResend({ busy: false, note: data.error || 'We could not send the email right now. Try again shortly.', ok: false }); return }
      if (data.alreadyVerified) { setResend({ busy: false, note: '', ok: true }); setEmailUnconfirmed(false); return }
      setResend({ busy: false, note: 'Sent — check your inbox (and spam).', ok: true })
    } catch {
      setResend({ busy: false, note: 'Network error. Please try again.', ok: false })
    }
  }

  const handleSignOut = async () => {
    await fetch('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'signout' }) })
    router.push('/')
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-warm-50 flex items-center justify-center px-6">
        {authError ? (
          <div role="alert" className="max-w-sm text-center">
            <p className="text-heading text-ink font-semibold">RunF9 could not load.</p>
            <p className="text-body text-warm-600 mt-1">Check your connection and try again.</p>
            <button type="button" onClick={() => window.location.reload()} className="mt-4 bg-accent-600 text-white px-5 py-2 rounded-lg text-body font-semibold hover:bg-accent-700">Try again</button>
          </div>
        ) : (
          <div className="text-warm-600 text-body">Loading…</div>
        )}
      </div>
    )
  }

  const openUpload = () => { setUploadSummary(null); setUploadError(''); setShowUpload(true) }
  const openProjectList = () => { setProjectFilter(''); setShowScheduleList(true) }
  // Sidebar: the five most recent projects (one entry per project name, its latest upload)
  const recent = schedules.filter(s => s.sourceType !== 'generated')
    .filter((s, i, all) => all.findIndex(x => x.name === s.name) === i).slice(0, 5)
  const sourceLabel = (t: string) => ({ p6_xer: 'P6', p6_xml: 'P6 XML', ms_xml: 'MS Project', pdf: 'PDF', excel: 'Excel', csv: 'CSV', word: 'Word', powerpoint: 'PowerPoint', generated: 'Built in RunF9' } as Record<string, string>)[t] || t

  return (
    <AppContext.Provider value={{ user, schedules, selectedSchedule, setSelectedSchedule, refreshSchedules, metrics, refreshMetrics, metricsError, org, can, openUpload: can('schedule.write') ? openUpload : () => router.push('/dashboard/plan') }}>
      <Suspense fallback={null}><ScheduleDeepLink schedules={schedules} loaded={schedulesLoaded} select={setSelectedSchedule} onMissing={setLinkMissing} /></Suspense>
      {/*
       * LAYOUT STRATEGY
       * ─────────────────────────────────────────────────────────
       * Mobile  (< md): sticky top header + bottom tab bar
       *   - Top bar: logo + schedule pill + upload button
       *   - Bottom bar: 4 tabs with icons + labels
       *   - Content fills viewport between the two bars
       *
       * Desktop (≥ md): sticky top header with tabs inline
       *   - Single header: logo | schedule pill | upload | avatar
       *   - Tab row beneath (horizontal, text+icon)
       *   - Content area is full-width scrollable
       * ─────────────────────────────────────────────────────────
       */}
      <div className={`${digitsFont.variable} font-sans min-h-screen bg-warm-50 md:flex ${fillScreen ? '[@media(min-height:640px)]:min-h-0' : ''}`}>
        <a href="#main" className="skip-link">Skip to content</a>

        {/* ── Sidebar (desktop) ─────────────────────────────── */}
        <aside className={`hidden md:flex md:flex-col print:!hidden flex-shrink-0 bg-white text-ink border-r border-warm-200 sticky top-0 h-screen py-4 z-30 transition-[width] duration-300 ${sidebarOpen ? 'w-[240px] px-3' : 'w-[72px] px-2.5'}`}>
          <div className={`flex items-center pb-6 flex-shrink-0 ${sidebarOpen ? 'justify-between pl-2.5' : 'flex-col gap-3'}`}>
            <Link href="/dashboard" aria-label="RunF9 projects">
              <Logo variant="dark" size="h-[30px]" mark={!sidebarOpen} />
            </Link>
            <button type="button" onClick={toggleSidebar} aria-expanded={sidebarOpen} title={sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
              className="grid place-items-center w-9 h-9 rounded-lg text-warm-600 hover:bg-warm-100 hover:text-ink transition-colors">
              {sidebarOpen ? <PanelLeftClose size={18} aria-hidden="true" /> : <PanelLeftOpen size={18} aria-hidden="true" />}
              <span className="sr-only">{sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}</span>
            </button>
          </div>
          <nav aria-label="Main" className="flex flex-col gap-1 min-h-0">
            {nav.map(n => {
              const active = navActive(pathname, n.href)
              return (
                <div key={n.href}>
                  <Link href={n.href} aria-current={active ? 'page' : undefined} title={sidebarOpen ? undefined : n.label}
                    className={sideItem(active && !(inProject && n.href === '/dashboard'), sidebarOpen)}>
                    <n.icon size={sidebarOpen ? 17 : 19} aria-hidden="true" className="flex-shrink-0" /><span className={sidebarOpen ? undefined : 'sr-only'}>{n.label}</span>
                  </Link>
                  {sidebarOpen && n.href === '/dashboard' && recent.length > 0 && !(inProject && selectedSchedule) && (
                    <ul aria-label="Recent projects" className="mt-1 mb-2 ml-[38px] flex flex-col">
                      {recent.map(s => {
                        const here = inProject && selectedSchedule?.id === s.id
                        return (
                          <li key={s.id}>
                            <Link href={`/dashboard/project?schedule=${s.id}`} onClick={() => setSelectedSchedule(s)} aria-current={here ? 'page' : undefined}
                              className={`block truncate py-1.5 text-body transition-colors ${here ? 'text-ink font-semibold' : 'text-warm-600 hover:text-ink'}`}>{s.name}</Link>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              )
            })}
          </nav>
          {/* The open project's pages are a list in the sidebar, like the rest of the app's destinations (they were tabs across the top). */}
          {inProject && selectedSchedule && (
            <div className="mt-3 pt-3 border-t border-warm-200 min-h-0 overflow-y-auto">
              {sidebarOpen && <p className="px-3 pb-1.5 text-caption font-semibold text-warm-600 truncate" title={selectedSchedule.name}>{selectedSchedule.name}</p>}
              <nav aria-label="Project" className="flex flex-col gap-0.5">
                {PROJECT_TABS.map(t => {
                  const here = tabPaths(t).some(h => pathname.startsWith(h))
                  const Icon = TAB_ICON[t.href] ?? FileText
                  return (
                    <Fragment key={t.href}>
                      <div className="relative">
                        <Link href={`${t.href}?schedule=${selectedSchedule.id}`} aria-current={here ? 'page' : undefined} title={sidebarOpen ? undefined : t.label} className={sideItem(here, sidebarOpen)}>
                          <Icon size={sidebarOpen ? 17 : 19} aria-hidden="true" className="flex-shrink-0" /><span className={sidebarOpen ? undefined : 'sr-only'}>{t.label}</span>
                        </Link>
                        {/* How many things need action today: beside the link, not inside it, so it is still named "Overview". */}
                        {t.href === '/dashboard/project' && todayCount > 0 && <span aria-hidden="true" className={`pointer-events-none absolute min-w-[18px] rounded-full bg-status-at-risk px-1 text-center text-caption font-semibold leading-[18px] text-white ${sidebarOpen ? 'right-2.5 top-1/2 -translate-y-1/2' : 'right-1 top-0.5'}`}>{todayCount}</span>}
                      </div>
                      {here && t.views && sidebarOpen && (
                        <nav aria-label={`${t.label} views`} className="ml-[38px] mb-1 flex flex-col border-l border-warm-200">
                          {t.views.map(v => {
                            const on = pathname.startsWith(v.href)
                            return <Link key={v.href} href={`${v.href}?schedule=${selectedSchedule.id}`} aria-current={on ? 'true' : undefined}
                              className={`-ml-px border-l-2 pl-3 py-1.5 text-body transition-colors ${on ? 'border-accent-600 text-ink font-semibold' : 'border-transparent text-warm-600 hover:text-ink'}`}>{v.label}</Link>
                          })}
                        </nav>
                      )}
                    </Fragment>
                  )
                })}
              </nav>
              <div className="mt-0.5 flex flex-col gap-0.5">
                <Link href={`/dashboard/ask?schedule=${selectedSchedule.id}`} aria-current={pathname.startsWith('/dashboard/ask') ? 'page' : undefined} title={sidebarOpen ? undefined : 'Ask'} className={sideItem(pathname.startsWith('/dashboard/ask'), sidebarOpen)}>
                  <MessageSquare size={sidebarOpen ? 17 : 19} aria-hidden="true" className="flex-shrink-0" /><span className={sidebarOpen ? undefined : 'sr-only'}>Ask</span>
                </Link>
                {selectedSchedule.sourceType !== 'generated' && (
                  <Link href={`/dashboard/tools?schedule=${selectedSchedule.id}`} aria-current={pathname.startsWith('/dashboard/tools') ? 'page' : undefined} title={sidebarOpen ? undefined : 'Analysis tools'} className={sideItem(pathname.startsWith('/dashboard/tools'), sidebarOpen)}>
                    <Wrench size={sidebarOpen ? 17 : 19} aria-hidden="true" className="flex-shrink-0" /><span className={sidebarOpen ? undefined : 'sr-only'}>Analysis tools</span>
                  </Link>
                )}
              </div>
            </div>
          )}
          <div className="mt-auto pt-4 border-t border-warm-200 flex flex-col gap-2">
            {llm && (
              <span title={llm.error || (llm.model ? `${modelLine(llm)} @ ${llm.host}` : 'Deterministic analysis only: scheduling, CPM, quality checks and reports still work')}
                className={`flex items-center gap-2 text-caption font-medium text-warm-600 ${sidebarOpen ? 'px-3' : 'justify-center [&>span:last-child]:sr-only'}`}>
                {llm.airgapped ? <Lock size={11} aria-hidden="true" /> : <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${llm.mode === 'offline' ? 'bg-warm-300' : 'bg-accent-400'}`} />}
                <span>{aiLabel(llm)}{llm.airgapped ? ' · air-gapped' : ''}</span>
              </span>
            )}
            <button type="button" onClick={openHelpDialog} title={sidebarOpen ? undefined : 'Help and feedback'} className={sideItem(false, sidebarOpen)}>
              <LifeBuoy size={sidebarOpen ? 17 : 19} aria-hidden="true" className="flex-shrink-0" />
              <span className={sidebarOpen ? 'flex flex-1 items-center justify-between gap-2' : 'absolute right-2 top-1 [&>span:first-child]:sr-only'}><span>Help and feedback</span>{help.data?.unread && <NewDot />}</span>
            </button>
            {/* The accessible name includes the visible name and firm (WCAG 2.5.3 label in name). */}
            <button type="button" onClick={() => setShowSettings(true)}
              className={`flex items-center gap-3 py-2 rounded-lg text-left hover:bg-warm-100 transition-colors ${sidebarOpen ? 'px-2.5' : 'justify-center px-0'}`}>
              <span className="sr-only">Account menu: </span>
              <span aria-hidden="true" className="w-8 h-8 rounded-full bg-navy-950 text-white flex items-center justify-center text-body font-semibold flex-shrink-0">{user.name?.[0]?.toUpperCase() || 'U'}</span>
              <span className={sidebarOpen ? 'min-w-0' : 'sr-only'}>
                <span className="block text-body font-semibold truncate">{user.name}</span>
                {org && <span className="block text-caption text-warm-600 truncate">{org.name}</span>}
              </span>
            </button>
          </div>
        </aside>

        <div className={`flex-1 min-w-0 flex flex-col min-h-screen ${fillScreen ? '[@media(min-height:640px)]:min-h-0 [@media(min-height:640px)]:h-[100dvh]' : ''}`}>
          {/* ── Top bar (phones) ─────────────────────────────── */}
          {/* Inside a project the project's own header is the app bar, so the page starts one bar higher: the name is the headline and the account is in its menu. */}
          <header className={`md:hidden print:!hidden glass-bar sticky top-0 z-40 h-14 items-center justify-between px-4 border-b border-white/5 ${inProject && selectedSchedule ? 'hidden' : 'flex'}`}>
            <Link href="/dashboard" aria-label="RunF9 projects"><Logo variant="light" size="h-[30px]" /></Link>
            <button type="button" onClick={() => setShowSettings(true)} aria-label={`Account menu for ${user.name}`}
              className="w-8 h-8 rounded-full bg-navy-800 border border-white/15 flex items-center justify-center text-caption font-semibold text-white">{user.name?.[0]?.toUpperCase() || 'U'}</button>
          </header>

          {/* ── Top bar (desktop): a thin navy bar that says where you are ── */}
          <div className="hidden md:flex print:!hidden sticky top-0 z-30 h-12 flex-shrink-0 items-center gap-4 bg-navy-950 px-5 lg:px-8 text-body text-navy-200">
            <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2">
              <Link href="/dashboard" aria-label="All projects" className="flex-shrink-0 rounded p-1 hover:text-white"><Home size={15} aria-hidden="true" /></Link>
              <span aria-hidden="true">/</span>
              {inProject && selectedSchedule ? (
                <>
                  <Link href="/dashboard" className="flex-shrink-0 hover:text-white">Projects</Link>
                  <span aria-hidden="true">/</span>
                  <button type="button" data-compact onClick={openProjectList} aria-label={`${selectedSchedule.name}: switch project`} className="inline-flex min-w-0 items-center gap-1 font-semibold text-white hover:underline">
                    <span className="truncate">{selectedSchedule.name}</span><ChevronDown size={13} aria-hidden="true" className="flex-shrink-0" />
                  </button>
                  <span aria-hidden="true">/</span>
                  <span className="flex-shrink-0 text-white">{pageLabel(pathname)}</span>
                </>
              ) : /^\/dashboard\/plan\/[^/]+/.test(pathname) ? (
                <>
                  <Link href="/dashboard" className="flex-shrink-0 hover:text-white">Projects</Link>
                  <span aria-hidden="true">/</span>
                  <span className="font-semibold text-white">{pageLabel(pathname)}</span>
                </>
              ) : <span className="font-semibold text-white">{pageLabel(pathname)}</span>}
            </nav>
          </div>

          {/* ── Project header: one project's name and status (its pages are in the sidebar; on a phone they are tabs here) ── */}
          {inProject && (
            <div className="bg-white border-b border-warm-200 z-20">
              <div className="relative max-w-6xl mx-auto px-5 md:px-8 pt-2 md:pt-5">
                {selectedSchedule ? (
                  <div className="flex items-center md:items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      {/* The name is the page's title: the first and largest text. What the upload is sits under it, as a note. */}
                      <div className="flex items-center gap-x-3 gap-y-1.5 md:flex-wrap">
                        <Link href="/dashboard" aria-label="All projects" className="md:hidden flex-shrink-0 -ml-2 inline-flex items-center justify-center w-9 h-11 text-ink"><ChevronDown size={20} className="rotate-90" aria-hidden="true" /></Link>
                        <h1 className="page-title min-w-0 max-w-full truncate" title={selectedSchedule.name}>{selectedSchedule.name}</h1>
                        {isSampleKey(selectedSchedule.projectKey) && <span className="max-md:hidden"><SampleTag /></span>}
                        {(() => {
                          const st = STATUS_PILL[selectedSchedule.analysis?.status ?? '']
                          return st ? <span className={`flex-shrink-0 inline-flex items-center gap-1.5 text-caption font-semibold px-2.5 py-1 rounded-full ${st.cls}`}><span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} aria-hidden="true" />{st.label}</span> : null
                        })()}
                      </div>
                      <p className="mt-1 text-body text-warm-600 max-md:hidden">{selectedSchedule.version} · {sourceLabel(selectedSchedule.sourceType)} · {selectedSchedule.activityCount.toLocaleString()} activities{selectedSchedule.dataDate ? <> · data date <span className="tabular-nums">{fmtDate(selectedSchedule.dataDate)}</span></> : null}</p>
                    </div>
                    {/* On a phone the breadcrumb is dropped to save height: switching project, uploading and deleting are in this menu. */}
                    {(() => {
                      const owns = can('schedule.write') && selectedSchedule.sourceType !== 'generated'
                      const addRecord = () => router.push(`/dashboard/documents?schedule=${selectedSchedule.id}&add=1`)
                      // Already on the Site page, the address would not change: ask the page itself to open a capture.
                      const addCapture = () => (pathname === '/dashboard/site' ? window.dispatchEvent(new Event('runf9:new-capture')) : router.push(`/dashboard/site?schedule=${selectedSchedule.id}&new=1`))
                      const captureOn = siteCaptureEnabled() && can('site.capture')
                      return (
                        <div className="flex items-center gap-2 flex-shrink-0">
                          {/* One place to bring anything into the project: no tab asks for an upload on its own. */}
                          {owns && (
                            <div className="hidden md:block">
                              <MoreMenu label="Add to project" trigger={<><Plus size={14} aria-hidden="true" /> Add to project</>} items={[
                                { label: 'Schedule update (P6 or Microsoft Project file)', onSelect: openUpload, icon: <Upload size={15} aria-hidden="true" /> },
                                { label: 'Project record (email, minutes, daily report, contract)', onSelect: addRecord, icon: <FileText size={15} aria-hidden="true" /> },
                                ...(captureOn ? [{ label: 'Site capture (photo and note)', onSelect: addCapture, icon: <Camera size={15} aria-hidden="true" /> }] : []),
                              ]} />
                            </div>
                          )}
                          {/* On a phone, one tap from any page of the project starts a capture. */}
                          {captureOn && <button type="button" onClick={addCapture} aria-label="New site capture" className="md:hidden inline-flex items-center justify-center w-9 h-9 rounded-lg border border-warm-300 bg-white text-ink"><Camera size={16} aria-hidden="true" /></button>}
                          <MoreMenu label="More actions for this project" items={[
                            { label: 'Switch project', onSelect: openProjectList, icon: <ChevronDown size={15} aria-hidden="true" />, className: 'md:hidden' },
                            { label: 'Ask about this project', onSelect: () => router.push(`/dashboard/ask?schedule=${selectedSchedule.id}`), icon: <MessageSquare size={15} aria-hidden="true" />, className: 'md:hidden' },
                            ...(owns ? [
                              { label: 'Add a schedule update', onSelect: openUpload, icon: <Upload size={15} aria-hidden="true" />, className: 'md:hidden' },
                              { label: 'Add a project record', onSelect: addRecord, icon: <FileText size={15} aria-hidden="true" />, className: 'md:hidden' },
                            ] : []),
                            ...(captureOn ? [{ label: 'New site capture', onSelect: addCapture, icon: <Camera size={15} aria-hidden="true" />, className: owns ? 'md:hidden' : '' }] : []),
                            ...(selectedSchedule.sourceType !== 'generated' ? [{ label: 'Analysis tools', onSelect: () => router.push(`/dashboard/tools?schedule=${selectedSchedule.id}`), icon: <Wrench size={15} aria-hidden="true" /> }] : []),
                            { label: 'Account and settings', onSelect: () => setShowSettings(true), className: 'md:hidden' },
                            ...(owns ? [{ label: 'Delete this upload', onSelect: deleteUpload, icon: <Trash2 size={15} aria-hidden="true" />, danger: true }] : []),
                          ]} />
                        </div>
                      )
                    })()}
                  </div>
                ) : (
                  <p role={linkMissing ? 'alert' : undefined} className="text-body text-warm-600 pb-2">{linkMissing && <span className="text-ink font-medium">This project was not found. It may have been deleted, or you may not have access to it. </span>}<Link href="/dashboard" className="text-accent-600 font-medium hover:underline">Choose a project</Link> to see this page.</p>
                )}
                {/* Tabs scroll sideways on narrow screens: the right edge fades to show there are more, and the current tab is scrolled into view */}
                {/* A chevron at the right edge on narrow screens says the strip scrolls; a fade alone was too faint to read as "more". */}
                <div className="relative md:hidden">
                <span aria-hidden="true" className="lg:hidden pointer-events-none absolute -right-2 bottom-px top-3 z-10 flex items-center pl-8 pr-2 bg-[linear-gradient(to_left,#fff_55%,transparent)] text-warm-600"><ChevronDown size={16} className="-rotate-90" /></span>
                <nav ref={tabsRef} aria-label="Project" className="relative flex gap-1 overflow-x-auto -mx-1 mt-3 pr-8 lg:pr-0">
                  {PROJECT_TABS.map(t => {
                    const here = tabPaths(t).some(h => pathname.startsWith(h))
                    return (
                      <Fragment key={t.href}>
                      <Link href={selectedSchedule ? `${t.href}?schedule=${selectedSchedule.id}` : t.href} aria-current={here ? 'page' : undefined}
                        className={`relative whitespace-nowrap px-3 py-3 text-subhead transition-colors ${here ? 'text-ink font-semibold' : 'text-warm-600 font-medium hover:text-ink'}`}>
                        {t.label}
                        <span aria-hidden="true" className={`absolute left-3 right-3 -bottom-px h-[2px] rounded-full bg-accent-600 origin-left transition-transform duration-300 ${here ? 'scale-x-100' : 'scale-x-0'}`} />
                      </Link>
                      {/* How many things need action today: beside the tab, not inside it, so the tab is still named "Overview". */}
                      {t.href === '/dashboard/project' && todayCount > 0 && <span aria-hidden="true" className="self-center -ml-2 mr-1 inline-block min-w-[18px] rounded-full bg-status-at-risk px-1 text-center text-caption font-semibold leading-[18px] text-white">{todayCount}</span>}
                      </Fragment>
                    )
                  })}
                </nav>
                </div>
                {/* A tab's views: on the tab row's right on a wide screen, a row of their own where the tabs need the width. A page without views has nothing here: what it holds is said once, on the page. */}
                {(() => {
                  const t = PROJECT_TABS.find(x => tabPaths(x).some(h => pathname.startsWith(h)))
                  if (!t || !selectedSchedule) return null
                  if (!t.views) return null
                  return (
                    <div className={`py-2 border-t border-warm-200 ${sidebarOpen ? 'md:hidden' : ''}`}>
                      <nav aria-label={`${t.label} views`} className="inline-flex gap-1 rounded-lg bg-warm-100 p-0.5">
                        {t.views.map(v => {
                          const on = pathname.startsWith(v.href)
                          return <Link key={v.href} href={`${v.href}?schedule=${selectedSchedule.id}`} aria-current={on ? 'page' : undefined}
                            className={`pressable rounded-lg px-3 min-h-[32px] inline-flex items-center text-body font-semibold ${on ? 'bg-white text-ink shadow-[0_1px_2px_rgb(29_33_37/0.12)]' : 'text-warm-700 hover:text-ink'}`}>{v.label}</Link>
                        })}
                      </nav>
                    </div>
                  )
                })()}
              </div>
            </div>
          )}

          {/* ── Main content ────────────────────────────────── */}
          {/* pb-20 on phones = space for the bottom bar */}
          <main id="main" tabIndex={-1} className={`app-canvas flex-1 min-w-0 overflow-x-clip pb-20 md:pb-0 focus:outline-none ${fillScreen ? 'flex flex-col [@media(min-height:640px)]:min-h-0' : ''}`}>
            {emailUnconfirmed && pathname !== '/dashboard/account' && (
              <div role="region" aria-label="Email confirmation" className="print:hidden bg-warm-100 border-b border-warm-200 px-4 md:px-8 py-2 text-body text-warm-700">
                <div className="max-w-6xl mx-auto flex flex-wrap items-center gap-x-3 gap-y-1">
                  <MailCheck size={14} aria-hidden="true" className="text-accent-600 flex-shrink-0" />
                  <span>Please confirm your email. We sent you a link.</span>
                  <button type="button" disabled={resend.busy} onClick={resendConfirmation} className="font-medium text-accent-600 hover:underline disabled:opacity-60 disabled:cursor-wait">
                    {resend.busy ? 'Sending…' : 'Resend the link'}
                  </button>
                  <button type="button" aria-expanded={emailWhy} aria-controls="email-why" onClick={() => setEmailWhy(w => !w)} className="text-warm-600 underline decoration-warm-300 underline-offset-2 hover:text-ink">Why?</button>
                  <span role="status" aria-live="polite" className={resend.ok ? 'text-warm-700' : 'text-status-at-risk'}>{resend.note}</span>
                  <span id="email-why" hidden={!emailWhy} className="basis-full text-caption text-warm-600">Until then, inviting people, API keys and data export are paused.</span>
                </div>
              </div>
            )}
            {schedulesError && (
              <p role="alert" className="bg-status-at-risk-bg border-b border-status-at-risk px-4 md:px-8 py-2 text-body text-status-at-risk">
                Your projects could not be loaded. <button type="button" onClick={() => { refreshSchedules() }} className="underline font-medium">Try again</button>
              </p>
            )}
            <div key={pathname} className={`max-w-6xl mx-auto page-enter ${fillScreen ? 'w-full flex-1 flex flex-col [@media(min-height:640px)]:min-h-0' : ''}`}>
              {children}
              <AskTextHost />
            </div>
          </main>
        </div>

        {/* ── Bottom bar (phones) ──────────────────────────────── */}
        <nav aria-label="Main (mobile)" className="md:hidden print:hidden fixed bottom-0 left-0 right-0 z-40 bg-navy-950 border-t border-navy-800 safe-area-bottom">
          <div className="flex">
            {nav.map(n => {
              const active = navActive(pathname, n.href)
              return (
                <Link key={n.href} href={n.href} aria-current={active ? 'page' : undefined}
                  className={`flex-1 min-w-0 flex flex-col items-center gap-1 py-2.5 transition-colors ${active ? 'text-white' : 'text-warm-200'}`}>
                  <n.icon size={19} strokeWidth={active ? 2.2 : 1.7} aria-hidden="true" />
                  <span className={`text-caption ${active ? 'font-semibold' : 'font-medium'}`}>{n.label === 'New project' ? 'New' : n.label === 'Master schedule' ? 'Master' : n.label === 'Firm insights' ? 'Insights' : n.label === 'Organization' ? 'Org' : n.label}</span>
                </Link>
              )
            })}
          </div>
        </nav>

        {/* ── Upload Modal ──────────────────────────────────────── */}
        {uploadDialog.mounted && (
          <Dialog closing={uploadDialog.closing} labelledBy="upload-dialog-h" onClose={() => setShowUpload(false)} className="bg-white border border-warm-200 rounded-t-xl md:rounded-[14px] w-full md:max-w-md p-6 shadow-xl">
              <div className="flex items-center justify-between mb-5">
                <h2 id="upload-dialog-h" className="text-heading font-semibold text-ink">Upload a schedule</h2>
                <button onClick={() => setShowUpload(false)} aria-label="Close" className="text-warm-600 hover:text-ink"><X size={18} /></button>
              </div>

              {/* Mobile drag handle */}
              <div className="md:hidden w-10 h-1 bg-warm-300 rounded-full mx-auto mb-5 -mt-1" />

              {uploadError && (
                <div className="bg-status-at-risk-bg border-l-2 border-status-at-risk text-status-at-risk text-body px-3 py-2 rounded-md mb-4">
                  {uploadError}
                </div>
              )}
              {uploadSummary ? (
                <div className="space-y-3">
                  <div className="bg-warm-100 border border-warm-200 rounded-lg p-4 text-body text-warm-600 space-y-1">
                    <div><span className="font-semibold text-ink">{uploadSummary.activitiesImported.toLocaleString()}</span> activities, <span className="font-semibold text-ink">{uploadSummary.relationshipsImported.toLocaleString()}</span> relationships, {uploadSummary.calendarsImported} calendars imported.</div>
                    <div>{uploadSummary.classifiedPct}% of activities mapped to standard work categories.</div>
                    {uploadSummary.warnings.slice(0, 4).map((w, i) => <div key={i} className="text-warm-500">· {w}</div>)}
                  </div>
                  {uploadSummary.importExceptions && (
                    <div className="bg-warm-100 border border-warm-200 rounded-lg p-4 max-h-[40vh] overflow-y-auto">
                      <ImportExceptions report={uploadSummary.importExceptions} />
                    </div>
                  )}
                  {uploadSummary.dataQuestions > 0 && (
                    <div className="border-l-2 border-status-attention bg-status-attention-bg text-body text-warm-700 px-3 py-2 rounded-md">
                      RunF9 has {uploadSummary.dataQuestions} question{uploadSummary.dataQuestions > 1 ? 's' : ''} about this file&apos;s data (calendars, dates, progress).
                    </div>
                  )}
                  <div className="flex gap-2">
                    {uploadSummary.dataQuestions > 0 && (
                      <Link href={`/dashboard/quality?schedule=${uploadSummary.scheduleId}`} onClick={() => setShowUpload(false)} className="flex-1 text-center bg-accent-600 text-white py-2.5 rounded-lg text-body font-semibold hover:bg-accent-700 transition-colors pressable shadow-sm">Review data questions</Link>
                    )}
                    <button onClick={() => setShowUpload(false)} className={`flex-1 py-2.5 rounded-lg text-body transition-colors ${uploadSummary.dataQuestions > 0 ? 'border border-warm-300 text-ink font-semibold hover:bg-warm-100' : 'bg-accent-600 text-white font-semibold hover:bg-accent-700 pressable shadow-sm'}`}>Done</button>
                  </div>
                </div>
              ) : (
              <form onSubmit={handleUpload}>
                <div className="mb-4">
                  <FileSourcePicker accept=".xer,.xml,.pmxml,.pdf,.xlsx,.xlsm,.csv,.docx,.pptx" canManage={can('org.manage')}
                    hint="Primavera P6 (.xer or P6 XML), MS Project (.xml), Excel, CSV, PDF, Word (.docx) or PowerPoint (.pptx)" />
                </div>
                <div className="mb-4 empty:hidden"><WorkspaceSelect /></div>
                <div className="mb-4">
                  <label className="block text-caption font-semibold text-warm-600">Classification
                    <select name="classification" defaultValue="unclassified" className="mt-1.5 w-full bg-white border border-warm-300 rounded-lg px-2 py-2 text-body text-warm-700 font-normal">
                      <option value="unclassified">Unclassified</option>
                      <option value="cui">CUI</option>
                      <option value="classified">Classified</option>
                    </select>
                  </label>
                  <p className="text-caption text-warm-600 mt-1.5">CUI schedules are never sent to a cloud AI model and their exports carry CUI markings.</p>
                </div>
                {/* What few uploads need is folded: the tags for firm history, whose schedule it is, and a version label. */}
                <div className="mb-5">
                  <Disclosure title="More options" meta="firm history, version label">
                    <div className="space-y-4">
                      <div>
                        <div id="upload-tag-h" className="block text-caption font-semibold text-warm-600 mb-1.5">Tag for firm history</div>
                        <div role="group" aria-labelledby="upload-tag-h" className="grid grid-cols-3 gap-2">
                          <select name="projectType" aria-label="Facility type" defaultValue="" className="col-span-3 bg-white border border-warm-300 rounded-lg px-2 py-2 text-body text-warm-700">
                            <option value="">Facility type…</option>
                            {PROJECT_TYPES.map(t => <option key={t} value={t}>{PROJECT_TYPE_LABELS[t]}</option>)}
                          </select>
                          <input name="region" aria-label="State" placeholder="State (e.g. CA)" maxLength={2} className="bg-white border border-warm-300 rounded-lg px-2 py-2 text-body text-warm-700 uppercase placeholder:normal-case" />
                          <input name="grossSqft" type="number" min={0} aria-label="Gross square feet" placeholder="Gross sf" className="col-span-2 bg-white border border-warm-300 rounded-lg px-2 py-2 text-body text-warm-700" />
                        </div>
                        <p className="text-caption text-warm-600 mt-1.5">Tagged schedules with actual dates teach RunF9 how your projects really perform. Used only for your firm.</p>
                      </div>
                      <div>
                        <label className="block text-caption font-semibold text-warm-600">Whose schedule
                          <select name="origin" defaultValue="" className="mt-1.5 w-full bg-white border border-warm-300 rounded-lg px-2 py-2 text-body text-warm-700 font-normal">
                            <option value="">Not stated</option>
                            <option value="own">Our own project</option>
                            <option value="third_party">Third-party (we review it)</option>
                          </select>
                        </label>
                        <p className="text-caption text-warm-600 mt-1.5">Third-party schedules and RunF9 re-imports never calibrate firm history.</p>
                      </div>
                      <div>
                        <label htmlFor="upload-version" className="block text-caption font-semibold text-warm-600 mb-1.5">Version label</label>
                        <input id="upload-version" type="text" name="version" defaultValue="" maxLength={40} placeholder="Automatic: Baseline, then Update 1, 2…"
                          className="w-full bg-white border border-warm-300 rounded-lg px-3 py-2 text-body text-warm-700" />
                      </div>
                    </div>
                  </Disclosure>
                </div>
                <button type="submit" disabled={uploading}
                  className="pressable w-full bg-accent-600 text-white h-10 rounded-lg text-body font-semibold hover:bg-accent-700 transition-colors disabled:opacity-60">
                  {uploading ? 'Reading the schedule…' : 'Upload'}
                </button>
              </form>
              )}
          </Dialog>
        )}

        {/* ── Schedule List Modal ───────────────────────────────── */}
        {/* A plain list: the project you are in carries a tick, and a long list can be narrowed by name. */}
        {listDialog.mounted && (
          <Dialog closing={listDialog.closing} labelledBy="switch-dialog-h" onClose={() => setShowScheduleList(false)} className="bg-white border border-warm-200 rounded-t-xl md:rounded-[14px] w-full md:max-w-md p-6 shadow-xl max-h-[80vh] overflow-auto">
              <div className="md:hidden w-10 h-1 bg-warm-300 rounded-full mx-auto mb-5" />
              <div className="flex items-center justify-between mb-4">
                <h2 id="switch-dialog-h" className="text-heading font-semibold text-ink">Switch project</h2>
                <button onClick={() => setShowScheduleList(false)} aria-label="Close" className="text-warm-600 hover:text-ink"><X size={18} /></button>
              </div>
              {schedules.length === 0 ? (
                <p className="py-4 text-body text-warm-600">No schedules yet. Upload one to get started.</p>
              ) : (() => {
                const q = projectFilter.trim().toLowerCase()
                const shown = q ? schedules.filter(s => s.name.toLowerCase().includes(q)) : schedules
                return (
                  <>
                    {schedules.length > 8 && (
                      <input type="search" value={projectFilter} onChange={e => setProjectFilter(e.target.value)} aria-label="Find a project by name" placeholder="Find a project"
                        className="mb-3 w-full bg-white border border-warm-300 rounded-lg px-3 h-10 text-body text-ink placeholder:text-warm-600" />
                    )}
                    {shown.length === 0 ? <p className="py-4 text-body text-warm-600">No project matches that name.</p> : (
                      <ul className="divide-y divide-warm-200 border-y border-warm-200">
                        {shown.map(s => {
                          const current = selectedSchedule?.id === s.id
                          return (
                            <li key={s.id}>
                              <button type="button" aria-current={current ? 'true' : undefined}
                                onClick={() => { setSelectedSchedule(s); setShowScheduleList(false); router.push(`${inProject ? pathname : '/dashboard/project'}?schedule=${s.id}`) }}
                                className="group w-full flex items-center gap-3 py-3 text-left">
                                <span className="min-w-0 flex-1">
                                  <span className={`block truncate text-subhead text-ink group-hover:underline ${current ? 'font-semibold' : 'font-medium'}`}>{s.name}</span>
                                  <span className="block text-caption text-warm-600 mt-0.5">{s.version} · {s.activityCount.toLocaleString()} activities · {sourceLabel(s.sourceType)}</span>
                                </span>
                                {current && <Check size={16} aria-hidden="true" className="flex-shrink-0 text-accent-600" />}
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </>
                )
              })()}
              {can('schedule.write') && (
              <button
                onClick={() => { setShowScheduleList(false); setShowUpload(true) }}
                className="pressable w-full mt-4 border border-warm-300 bg-white text-ink h-10 rounded-lg text-body font-medium hover:bg-warm-100 transition-colors"
              >
                Upload a new project
              </button>
              )}
          </Dialog>
        )}

        {/* ── Help and feedback ── */}
        {helpDialog.mounted && (
          <Dialog closing={helpDialog.closing} labelledBy="help-dialog-h" onClose={() => setShowHelp(false)} className="bg-white border border-warm-200 rounded-t-xl md:rounded-[14px] w-full md:max-w-md p-6 shadow-xl max-h-[90vh] overflow-auto">
              <div className="md:hidden w-10 h-1 bg-warm-300 rounded-full mx-auto mb-5" />
              <div className="flex items-center justify-between mb-4">
                <h2 id="help-dialog-h" className="text-heading font-semibold text-ink">Help and feedback</h2>
                <button onClick={() => setShowHelp(false)} aria-label="Close" className="text-warm-600 hover:text-ink"><X size={18} /></button>
              </div>
              <HelpPanel data={help.data} page={pathname} pageName={pageLabel(pathname)} onReadUpdates={help.readUpdates} onClose={() => setShowHelp(false)} />
          </Dialog>
        )}

        {/* ── Settings Modal ────────────────────────────────────── */}
        {/* Who is signed in, where to go, and how AI is handled: plain lines, not boxes inside a box. */}
        {settingsDialog.mounted && (
          <Dialog closing={settingsDialog.closing} labelledBy="account-dialog-h" onClose={() => setShowSettings(false)} className="bg-white border border-warm-200 rounded-t-xl md:rounded-[14px] w-full md:max-w-md p-6 shadow-xl">
              <div className="md:hidden w-10 h-1 bg-warm-300 rounded-full mx-auto mb-5" />
              <div className="flex items-center justify-between mb-4">
                <h2 id="account-dialog-h" className="text-heading font-semibold text-ink">Account</h2>
                <button onClick={() => setShowSettings(false)} aria-label="Close" className="text-warm-600 hover:text-ink"><X size={18} /></button>
              </div>
              <div className="space-y-4">
                <div>
                  <div className="text-subhead font-semibold text-ink">{user.name}</div>
                  <div className="text-body text-warm-600 break-all">{user.email}</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {user.role && <span className="inline-block text-caption font-semibold capitalize text-accent-700 bg-accent-100 px-2 py-0.5 rounded-md">{user.role}</span>}
                    {org && <span className="inline-block text-caption font-medium text-warm-700 bg-warm-100 px-2 py-0.5 rounded-md">{org.name}</span>}
                  </div>
                </div>
                <ul className="divide-y divide-warm-200 border-y border-warm-200">
                  {([
                    { href: '/dashboard/account', label: 'Account & security', icon: <UserCog size={16} aria-hidden="true" /> },
                    { href: '/dashboard/org', label: 'Organization', icon: <Building2 size={16} aria-hidden="true" /> },
                    ...(platformAdmin ? [{ href: '/dashboard/platform', label: 'Beta access (platform)', icon: <KeyRound size={16} aria-hidden="true" /> }] : []),
                  ]).map(l => (
                    <li key={l.href}>
                      <Link href={l.href} onClick={() => setShowSettings(false)} className="group flex items-center gap-3 py-3 text-subhead font-medium text-ink">
                        <span className="flex-shrink-0 text-warm-600">{l.icon}</span>
                        <span className="flex-1 group-hover:underline">{l.label}</span>
                        <ChevronRight size={16} aria-hidden="true" className="flex-shrink-0 text-warm-600" />
                      </Link>
                    </li>
                  ))}
                  <li>
                    <button type="button" onClick={openHelpDialog} className="group flex w-full items-center gap-3 py-3 text-left text-subhead font-medium text-ink">
                      <LifeBuoy size={16} aria-hidden="true" className="flex-shrink-0 text-warm-600" />
                      <span className="flex flex-1 items-center gap-2"><span className="group-hover:underline">Help and feedback</span>{help.data?.unread && <NewDot />}</span>
                      <ChevronRight size={16} aria-hidden="true" className="flex-shrink-0 text-warm-600" />
                    </button>
                  </li>
                </ul>
                {llm && (
                  <div>
                    <div className="text-caption font-semibold text-warm-600">AI processing</div>
                    <div className="mt-0.5 text-body text-ink font-medium flex items-center gap-1.5">{llm.airgapped && <Lock size={12} aria-hidden="true" />}{aiLabel(llm)}{llm.airgapped ? ' — air-gapped deployment' : ''}</div>
                    <div className="text-caption text-warm-600 mt-1">
                      {llm.mode === 'cloud' && `Model ${modelLine(llm)} via ${llm.host}. Request content for AI features is sent to ${llm.provider ? PROVIDER_LABEL[llm.provider] : 'the cloud AI provider'}; withheld answers and CUI / classified projects are never sent.`}
                      {llm.mode === 'local' && `Model ${modelLine(llm)} on ${llm.host}. Nothing leaves your network.`}
                      {llm.mode === 'offline' && (llm.error || 'No model configured. Scheduling, CPM, quality checks and reports run fully offline.')}
                    </div>
                  </div>
                )}
                <button
                  onClick={handleSignOut}
                  className="pressable w-full flex items-center justify-center gap-2 border border-warm-300 bg-white text-ink h-10 rounded-lg text-body font-medium hover:bg-warm-100 transition-colors"
                >
                  <LogOut size={14} aria-hidden="true" /> Sign out
                </button>
                <p className="text-caption text-warm-600">RunF9 · Version 1.0 · Built by Hoshmand AI · <Link href="/privacy" className="text-accent-700 underline underline-offset-2">Privacy</Link> · <Link href="/terms" className="text-accent-700 underline underline-offset-2">Terms</Link></p>
              </div>
          </Dialog>
        )}

      </div>
    </AppContext.Provider>
  )
}
