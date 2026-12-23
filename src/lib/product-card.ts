import { runf9Release } from '@/lib/export/provenance'
import { siteUrl } from '@/lib/site-url'

/**
 * RunF9's public product card: how the product describes itself to the outside world.
 *
 * hoshmand.ai (the studio site) reads GET /api/product about once a minute and shows exactly this:
 * the name, the logo, what RunF9 does, whether it is open, and what changed recently. The page
 * metadata in src/app/layout.tsx reads the same constants, so renaming RunF9 or rewording the
 * tagline here changes the app and the studio site together.
 *
 * Keep it public-safe: no customer names, no figures that are not on the landing page, nothing
 * from a customer's data. When a pull request ships something a customer would notice, add one
 * line to UPDATES (newest first). Format: docs/PRODUCT-CARD.md in Hoshmand-AI/hoshmand-ai.
 */

export const PRODUCT_NAME = 'RunF9'
export const PRODUCT_TAGLINE = 'Construction scheduling, explained'
export const PRODUCT_SUMMARY =
  'Build and check construction schedules with a written basis for every duration and link, the DCMA 14-Point Assessment, and native Primavera P6 and MS Project export.'

export interface ProductUpdate {
  /** YYYY-MM-DD, the day it shipped. */
  date: string
  title: string
}

/** Newest first. Shown on hoshmand.ai under "What's new"; the latest few are enough. */
export const UPDATES: ProductUpdate[] = [
  { date: '2026-12-23', title: 'P6 and MS Project schedules are calculated to the hour, on each calendar\'s real working times, with the file\'s own lag calendar, second constraints and definition of critical' },
  { date: '2026-12-23', title: 'Gantt chart: the WBS as a tree, every predecessor and successor with its lag and float, a trace of what drives any activity, look-ahead windows, and columns you choose' },
  { date: '2026-12-23', title: 'Reports, the Basis of Schedule and time impact analyses download as finished PDF and Word documents, with a monthly update package in one file' },
  { date: '2026-12-23', title: 'One named finish everywhere: pick the contract milestone and its required date once, and every page, brief and report measures against it' },
  { date: '2026-12-23', title: 'Add an update from inside a project and it joins that project; RunF9 asks when a file could belong to more than one' },
  { date: '2026-12-23', title: 'Excel, PDF, Word and PowerPoint schedules read more reliably, with a plain account of anything that could not be read' },
  { date: '2026-12-23', title: 'Float paths, a full risk curve, and a PDF Gantt chart for uploaded schedules' },
  { date: '2026-12-23', title: 'Help and feedback on every page, a guide to how RunF9 calculates, and a sample project with a baseline and three monthly updates' },
  { date: '2026-12-11', title: 'The Projects table scrolls sideways from a bar above the headings, project names stay on one line, and the letters of the RunF9 logo stand on one line' },
  { date: '2026-12-11', title: 'A calmer look: a new typeface, larger text, a soft grey page with white cards, and smoother colour changes as you move around' },
  { date: '2026-11-20', title: 'Projects in one table: move the columns where you want them, see open items per project, and tick projects to build a master schedule from them' },
  { date: '2026-11-20', title: 'A new landing page: five moving windows show a schedule being built, analyzed, compared, maintained and explained' },
  { date: '2026-11-18', title: 'Master schedule: read several projects as one program, with every date taken from each contractor\'s own schedule, plus milestone, phase and sector printouts' },
  { date: '2026-11-18', title: 'Two more check sets in the Standards view, drawn from USACE UFGS 01 32 01.00 10 and the PMI Practice Standard for Scheduling' },
  { date: '2026-11-18', title: 'A new Daily Brief: the forecast, the required date, progress and alerts at the top, then a tab for each reader' },
  { date: '2026-11-17', title: 'Keep a baseline and a comparison schedule for each project: every new update is measured against both' },
  { date: '2026-11-17', title: 'Upload a schedule kept in Word or PowerPoint, as well as P6, MS Project, Excel and PDF' },
  { date: '2026-11-17', title: 'Timelines in the three colours of Primavera P6: blue completed, green remaining, red critical' },
  { date: '2026-11-17', title: 'A room code in the photo sets the place: post a code by each door and every picture says which room it shows' },
  { date: '2026-11-17', title: 'Site map: add a drawing of each level, print a code for each room, and see every capture where it was taken' },
  { date: '2026-11-17', title: 'Site captures: take a photo on your phone, say what it shows, and it is filed with the place, the time and the activity' },
  { date: '2026-11-17', title: 'One scale of text sizes: the page title is the largest, and each level down the page is one step smaller' },
  { date: '2026-11-17', title: 'A new account opens on one screen with one button, and the Organization forms you rarely need open only when you ask for them' },
  { date: '2026-11-17', title: 'A simpler start: the interview shows one question and one button at a time, and the risk analysis opens with its dates and a chart of the likely finishes' },
  { date: '2026-11-17', title: 'Earned value, Resources and Standards open with the answer first: charts drawn at reading size, and the detail folded until you ask' },
  { date: '2026-11-17', title: 'Quieter pages: each fact is shown once, one main button per screen, and detail stays folded until you ask for it' },
  { date: '2026-11-17', title: 'Flatter pages: white panels divided by thin lines, and a lighter finish forecast on the project Overview' },
  { date: '2026-11-17', title: 'A calmer look: neutral greys, one scale of text sizes, and color only where it means something' },
  { date: '2026-11-17', title: 'Project records open side by side: the list on the left, the record you picked and its text on the right' },
  { date: '2026-11-17', title: 'A new frame: every page of a project is listed in a light sidebar, with a slim bar on top showing where you are' },
  { date: '2026-11-17', title: 'A new sign-in page, one card and button style across the app, and view switches on the tab row' },
  { date: '2026-11-16', title: 'A calmer look: larger headlines, and the app shows white cards on a quiet grey canvas' },
  { date: '2026-11-16', title: 'Health opens on the checks that need work, and adding a project record is one button' },
  { date: '2026-11-16', title: 'Five project tabs named for what they show: Overview, Gantt chart, Health, Project records, Reports; Ask and Add to project are in the header' },
  { date: '2026-11-16', title: 'Today and Overview are one page: the finish answer, what needs attention, and the detail behind it in folded cards' },
  { date: '2026-11-15', title: 'Menus and dialogs close as smoothly as they open; on a phone, swipe a dialog down to dismiss it' },
  { date: '2026-11-15', title: 'Menus open from their button and dialogs ease in; the phone header is solid when you ask for less transparency' },
  { date: '2026-11-14', title: 'Schedule: the chart takes most of the width, with dates and float one click away' },
  { date: '2026-11-14', title: 'Documents: adding a document opens in a dialog; the Schedule shows percent done per activity' },
  { date: '2026-11-14', title: 'Liquidated damages: no amount is estimated when the clause names a different milestone' },
  { date: '2026-11-14', title: 'Daily Brief names the late activity and its date on each line, instead of a count' },
  { date: '2026-11-14', title: 'On a phone, the schedule is a list with each activity’s dates and float' },
  { date: '2026-11-14', title: 'Daily Brief in five short tabs: what to act on now, then the detail behind it' },
  { date: '2026-11-14', title: 'Schedule: start, finish and float columns beside the bars, with the baseline drawn under each' },
  { date: '2026-11-14', title: 'One look for buttons, tabs and form fields across the app' },
  { date: '2026-11-14', title: 'Organization settings in five short tabs; project documents open on the library' },
  { date: '2026-11-14', title: 'Easier on phones: larger text and buttons, and a shorter project header' },
  { date: '2026-11-14', title: 'Daily Brief: what needs action comes first, with the detail one tap away' },
  { date: '2026-11-13', title: 'A new landing page with real product screens' },
  { date: '2026-11-12', title: 'Project mailbox: read one Microsoft 365 mail folder per project' },
  { date: '2026-11-11', title: 'Contract watch explains a clause right where you read it' },
  { date: '2026-11-11', title: 'MS Project updates follow each task when rows are renumbered' },
  { date: '2026-11-10', title: 'Daily Brief: the schedule, field reports, drawings and contract checked every morning' },
  { date: '2026-11-10', title: 'Project inbox: emails, transcripts and daily reports arrive on their own' },
  { date: '2026-11-10', title: 'IPMDAR Schedule Performance Dataset export' },
  { date: '2026-11-05', title: 'Edit a schedule in plain English, with preview and undo' },
  { date: '2026-11-05', title: 'Draft a time-impact fragnet from a change document, every activity cited' },
  { date: '2026-11-05', title: 'New RunF9 name and logo (formerly Planora)' },
]

export const HIGHLIGHTS = [
  'Press F9 and get a finish date you can defend: every duration and link has a written basis',
  'DCMA 14-Point Assessment on any Primavera P6 or MS Project schedule, in seconds',
  'Native P6 and MS Project export, so the schedule goes back into the tools your team uses',
  'A Daily Brief each morning that checks field reports, drawings and the contract against the schedule',
  'Edit a schedule in plain English, with a preview and undo',
  'Reports drafted from the schedule\'s calculated figures, for you to review before sending',
]

/** First line of a commit message, skipping GitHub's "Merge pull request #n from ..." line. */
export function releaseNote(message: string | undefined): string | undefined {
  if (!message) return undefined
  const lines = message.split('\n').map(l => l.trim()).filter(Boolean)
  const line = /^Merge (pull request|branch)\b/.test(lines[0] ?? '') ? lines[1] : lines[0]
  return line ? line.slice(0, 160) : undefined
}

/** Inlined at build time by next.config.js (env.RUNF9_BUILT_AT). */
const BUILT_AT = process.env.RUNF9_BUILT_AT

export function productCard(env: Record<string, string | undefined> = process.env) {
  return {
    schema: 'hoshmand.product/1',
    id: 'runf9',
    name: PRODUCT_NAME,
    formerNames: ['Planora'],
    tagline: PRODUCT_TAGLINE,
    summary: PRODUCT_SUMMARY,
    // Where people open RunF9. Moves with APP_URL, so a new domain reaches hoshmand.ai too.
    url: siteUrl(env),
    status: 'beta',
    access: 'invite-only',
    accessNote: 'Private beta · by invitation',
    // Paths on this origin; the reader resolves them against the card's own address.
    logo: { mark: '/brand/runf9-mark.svg', wordmarkLight: '/brand/runf9-logo-light.svg', wordmarkDark: '/brand/runf9-logo-dark.svg' },
    highlights: HIGHLIGHTS,
    updates: UPDATES.slice(0, 8),
    release: {
      id: runf9Release(env),
      note: releaseNote(env.VERCEL_GIT_COMMIT_MESSAGE),
      builtAt: env.RUNF9_BUILT_AT || BUILT_AT || undefined,
    },
  }
}
