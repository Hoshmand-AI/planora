#!/usr/bin/env node
// Help and feedback, the sample project and the first steps, end to end against a running server:
//   BASE_URL=http://localhost:3000 RUNF9_EMAIL_OUTBOX=<the server's outbox> [HELP_ADMIN_EMAIL=<one of RUNF9_PLATFORM_ADMINS>] node scripts/e2e-help.mjs
// The server must allow self sign-up (RUNF9_SIGNUP=open). SCREENSHOTS=dir saves the screens it visits.

import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const BASE = process.env.BASE_URL || 'http://localhost:3000'
const OUTBOX = process.env.RUNF9_EMAIL_OUTBOX
const ADMIN = process.env.HELP_ADMIN_EMAIL
const shots = process.env.SCREENSHOTS
const origin = new URL(BASE).origin
const password = 'correct horse battery staple'
let failed = 0
const ok = (cond, what, extra) => { console.log(`${cond ? '✓' : '✗'} ${what}`); if (!cond) { failed++; if (extra !== undefined) console.log('   ', JSON.stringify(extra).slice(0, 600)) } }

const executablePath = fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined
const browser = await chromium.launch(executablePath ? { executablePath } : {})
const person = async (email, name, company) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const call = async (method, url, data) => { const r = await page.request.fetch(BASE + url, { method, headers: { origin }, ...(data === undefined ? {} : { data }) }); return { status: r.status(), data: await r.json().catch(() => ({})) } }
  let r = await call('POST', '/api/auth', { action: 'signup', email, password, name, company })
  if (r.status === 409) r = await call('POST', '/api/auth', { action: 'signin', email, password })
  if (r.status >= 400) { console.error('✗ Could not sign in', r); process.exit(1) }
  return { page, call }
}
const snap = async (page, name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.waitForTimeout(600); await page.screenshot({ path: path.join(shots, `${name}.png`) }) } }
/** Opens the confirmation link sent to this address, when the server sends email (exports wait for it). */
const confirm = async (page, email) => {
  if (!OUTBOX) return
  for (const f of fs.readdirSync(OUTBOX).filter(f => f.endsWith('.json')).sort().reverse()) {
    const m = JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8'))
    const link = m.to === email && /https?:\/\/\S+\/api\/auth\/verify\?token=\S+/.exec(m.text)
    if (link) { await page.request.get(link[0], { maxRedirects: 0 }); return }
  }
}
const mails = since => OUTBOX && fs.existsSync(OUTBOX) ? fs.readdirSync(OUTBOX).filter(f => f.endsWith('.json') && Number(f.split('-')[0]) >= since).map(f => JSON.parse(fs.readFileSync(path.join(OUTBOX, f), 'utf8'))).filter(m => /feedback/i.test(m.subject)) : []

const stamp = Date.now()
const { page, call } = await person(`help${stamp}@example.com`, 'Hana Helper', `Help Builders ${stamp}`)
await confirm(page, `help${stamp}@example.com`)
const other = await person(`help-other${stamp}@example.com`, 'Otto Other', `Other Builders ${stamp}`)

/* ── The sample: four uploads under one project, comparable, outside firm insights, removed in one step ── */
await page.goto(`${BASE}/dashboard/plan`, { waitUntil: 'networkidle' })
await snap(page, 'new-project')
await page.getByRole('button', { name: /sample data center/ }).click()
await page.waitForURL(/\/dashboard\/project\?schedule=/, { timeout: 60_000 })
let list = (await call('GET', '/api/schedules')).data.schedules
ok(list.length === 4 && ['Baseline', 'Update 1', 'Update 2', 'Update 3'].every(v => list.some(s => s.version === v)), 'The sample is a baseline and three updates', list.map(s => s.version))
const latest = list.find(s => s.version === 'Update 3')
ok(new Set(list.map(s => s.projectKey)).size === 1, 'All four belong to one project')
await page.getByRole('region', { name: 'About this sample' }).waitFor()
await page.waitForTimeout(1500)
await snap(page, 'sample-overview')
ok(await page.getByText('Sample', { exact: true }).first().isVisible(), 'The project carries a Sample tag')
let r = await call('GET', `/api/help/steps?schedule=${latest.id}`)
ok(r.data.steps === null, 'The sample shows no first steps', r.data)
r = await call('GET', '/api/history')
ok(r.data.schedules.length === 0 && r.data.categories.length === 0, 'Firm insights leave the sample out', r.data.schedules)
await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
ok(await page.locator('tbody tr').count() === 1 && await page.locator('tbody').getByText('Sample', { exact: true }).isVisible(), 'Projects lists the sample once, tagged')
await snap(page, 'projects')

/* ── Feedback: stored, emailed without a CUI project's text or name, seen only by operators ── */
const since = Date.now()
await page.goto(`${BASE}/dashboard/project?schedule=${latest.id}`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: /^Help and feedback/ }).click()
const dialog = page.getByRole('dialog', { name: 'Help and feedback' })
await dialog.waitFor()
await snap(page, 'help-dialog')
await dialog.getByText('Idea', { exact: true }).click()
await dialog.getByLabel('Your message').fill(`Show the second float path. ${stamp}`)
await dialog.getByRole('button', { name: 'Send', exact: true }).click()
await dialog.getByText(/^(Sent|Saved)/).waitFor()
await snap(page, 'help-sent')
r = await call('POST', '/api/feedback', { kind: 'rant', message: 'x' })
ok(r.status === 400, 'An unknown kind is refused')
r = await call('POST', '/api/feedback', { kind: 'idea', message: '   ' })
ok(r.status === 400, 'An empty message is refused')

const FIX = path.join(process.cwd(), 'src/lib/parsers/__fixtures__')
const upload = async () => { const x = await page.request.post(`${BASE}/api/schedules`, { headers: { origin }, multipart: { file: { name: 'sample.xer', mimeType: 'application/octet-stream', buffer: fs.readFileSync(path.join(FIX, 'sample.xer')) } } }); return (await x.json()).schedule }
const real = await upload()
r = await call('PATCH', '/api/schedules', { id: real.id, classification: 'cui' })
ok(r.status === 200, 'The real project is marked CUI', r.data)
r = await call('POST', '/api/feedback', { kind: 'problem', message: `Secret bunker text ${stamp}`, include: true, page: '/dashboard/quality?q=bunker', scheduleId: real.id })
ok(r.status === 201 && r.data.restricted && !r.data.emailed, 'Feedback on a CUI project is saved and not emailed', r.data)
r = await call('POST', '/api/feedback', { kind: 'problem', message: `Unticked bunker text ${stamp}`, include: false, page: '/dashboard/quality', scheduleId: real.id })
ok(r.data.restricted && !r.data.emailed, 'Leaving the box unticked does not get a CUI project\'s text emailed', r.data)
r = await other.call('POST', '/api/feedback', { kind: 'question', message: `Whose schedule is this? ${stamp}`, include: true, page: 'https://evil.example/dashboard', scheduleId: latest.id })
ok(r.status === 201, 'Another firm can write too')
if (OUTBOX) {
  const sent = mails(since), all = JSON.stringify(sent)
  ok(sent.some(m => m.text.includes(`second float path. ${stamp}`) && m.text.includes(latest.name)), 'Ordinary feedback is emailed with its page and schedule')
  ok(!/bunker/i.test(all) && !all.includes(real.name), 'No email carries a CUI project\'s text or name')
  // A schedule id that member cannot see reads like a deleted project: controlled, so the words stay in RunF9 too.
  const mine = sent.find(m => m.text.includes(`Whose schedule is this? ${stamp}`))
  ok(sent.find(m => m.text.includes(`second float path. ${stamp}`))?.replyTo === `help${stamp}@example.com`, 'Reply on a feedback email answers the member')
  ok(!mine && !all.includes('evil'), 'Another firm\'s schedule id names nothing and is not emailed')
}
r = await call('GET', '/api/platform/feedback')
ok(r.status === 404, 'Members cannot read the operators\' list')
r = await call('POST', '/api/account', { action: 'export_my_data' })
ok(r.data.feedback?.length === 3, 'The personal export holds the member\'s own messages', r.data.feedback ?? r.data)
r = await call('POST', '/api/org', { action: 'export_data' })
ok(r.status === 200 && r.data.feedback?.length === 3, 'The organization export holds its own feedback only', r.data.feedback ?? r.data)
const events = JSON.stringify((await call('GET', '/api/audit')).data)
ok(events.includes('feedback.sent') && !/bunker|float path/.test(events), 'The audit log records that feedback was sent, never its text')

/* ── The marking follows the person: the guide after a CUI project, a CUI plan, a master schedule with a CUI project ── */
const ask = async (what, text, note) => {
  await dialog.waitFor()
  await dialog.getByText(note).waitFor({ timeout: 10_000 }).catch(() => {})
  const said = await dialog.innerText()
  ok(note.test(said) && !/Emailed to/.test(said), `${what}: the dialog says it is controlled and promises no email`, said)
  await dialog.getByLabel('Your message').fill(`${text} ${stamp}`)
  await dialog.getByRole('button', { name: 'Send', exact: true }).click()
  await dialog.getByText(/^(Sent|Saved)/).waitFor()
  ok(/not emailed/.test(await dialog.innerText()), `${what}: saved, not emailed`)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await dialog.waitFor({ state: 'hidden' })
}
await page.goto(`${BASE}/dashboard/project?schedule=${real.id}`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: /^Help and feedback/ }).click()
await dialog.getByText('This project is marked CUI.').waitFor()
await dialog.getByRole('link', { name: 'How RunF9 calculates' }).click()
await page.getByRole('button', { name: 'Ask us a question' }).click()
await ask('The guide after a CUI project', 'CUIGUIDE float on pier 7', /The project you last opened is marked CUI/)
await page.reload({ waitUntil: 'networkidle' })
await page.getByRole('button', { name: 'Ask us a question' }).click()
await ask('The guide, reloaded', 'CUIGUIDE again', /The project you last opened is marked CUI/)
r = await call('POST', '/api/programs', { name: `Works ${stamp}`, scheduleIds: [latest.id, real.id] })
const program = r.data.program?.id ?? r.data.id
ok(!!program, 'A master schedule holds the CUI project', r.data)
// An ordinary project is opened last, so only the master schedule carries the marking.
await page.goto(`${BASE}/dashboard/project?schedule=${latest.id}`, { waitUntil: 'networkidle' })
await page.goto(`${BASE}/dashboard/programs?program=${program}`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: /^Help and feedback/ }).click()
await ask('A master schedule with a CUI project', 'CUIPROGRAM milestone', /This master schedule holds a project marked CUI/)
r = await call('POST', '/api/plans', { name: `Plan ${stamp}` })
const plan = r.data.plan?.id ?? r.data.id
await call('PATCH', `/api/plans/${plan}`, { answers: { 'project.type': { status: 'known', value: 'federal_defense' } } }) // asks for the marking
r = await call('PATCH', `/api/plans/${plan}`, { answers: { 'security.classification': { status: 'known', value: 'cui' } } })
ok(r.status === 200, 'A plan is marked CUI', r.data)
await page.goto(`${BASE}/dashboard/project?schedule=${latest.id}`, { waitUntil: 'networkidle' })
await page.goto(`${BASE}/dashboard/plan/${plan}`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: /^Help and feedback/ }).click()
await snap(page, 'help-cui-plan')
await ask('A CUI plan', 'CUIPLAN question', /This plan is marked CUI/)
if (OUTBOX) ok(!/CUIGUIDE|CUIPROGRAM|CUIPLAN/.test(JSON.stringify(mails(since))), 'None of it was emailed')
r = await call('POST', '/api/feedback', { kind: 'idea', message: `a\u0000b ${stamp}` })
ok(r.status === 201, 'A message with a NUL character is accepted', r)

/* ── First steps on the first real project ── */
r = await call('GET', `/api/help/steps?schedule=${real.id}`)
ok(r.data.steps?.length === 5 && r.data.steps.find(s => s.id === 'feedback').done && !r.data.steps.find(s => s.id === 'export').done && !r.data.steps.find(s => s.id === 'compare').done, 'The first real project shows five steps, ticked from what is there', r.data)
await page.goto(`${BASE}/dashboard/project?schedule=${real.id}`, { waitUntil: 'networkidle' })
await page.getByRole('heading', { name: 'First steps' }).waitFor()
await page.getByRole('heading', { name: 'First steps' }).scrollIntoViewIfNeeded()
await snap(page, 'first-steps')
await page.goto(`${BASE}/dashboard/quality?schedule=${real.id}`, { waitUntil: 'networkidle' })
await page.waitForTimeout(800)
await page.request.get(`${BASE}/api/schedules/${real.id}/export?format=xer`)
r = await call('GET', `/api/help/steps?schedule=${real.id}`)
ok(r.data.steps?.find(s => s.id === 'checks').done && r.data.steps.find(s => s.id === 'export').done, 'Opening Health and exporting to P6 tick their steps', r.data)
r = await other.call('GET', `/api/help/steps?schedule=${real.id}`)
ok(r.data.steps === null, 'Another firm gets nothing for that id')
await page.goto(`${BASE}/dashboard/project?schedule=${real.id}`, { waitUntil: 'networkidle' })
// Last month's file, through the card: labelled as older, the current update stays open, and only opening the comparison ticks the step.
const dd = real.dataDate.slice(0, 10), month = new Date(Date.parse(dd) - 28 * 86_400_000).toISOString().slice(0, 10)
const olderFile = fs.readFileSync(path.join(FIX, 'sample.xer'), 'latin1').replaceAll(`${dd} 00:00`, `${month} 00:00`).replaceAll(`${dd} 08:00`, `${month} 08:00`)
await page.getByRole('button', { name: 'Add last month’s update and compare' }).click()
await page.locator('input[type=file][name=file]').setInputFiles({ name: 'last-month.xer', mimeType: 'application/octet-stream', buffer: Buffer.from(olderFile, 'latin1') })
await page.getByRole('dialog').locator('button[type=submit]').click()
await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click({ timeout: 30_000 })
list = (await call('GET', '/api/schedules')).data.schedules
const older = list.find(s => s.projectKey === real.projectKey && s.id !== real.id)
ok(older?.version === 'Earlier update' && page.url().includes(real.id), 'Last month\'s file is an earlier update, and the current one stays open', { version: older?.version, dataDate: older?.dataDate, url: page.url() })
r = await call('GET', `/api/help/steps?schedule=${real.id}`)
ok(r.data.steps?.find(s => s.id === 'compare').done === false, 'Two uploads alone do not tick the comparison', r.data)
await page.getByRole('link', { name: 'Compare your updates' }).click()
await page.locator('#compare [data-open=true]').first().waitFor()
await page.waitForTimeout(1200)
await snap(page, 'compare')
r = await call('GET', `/api/help/steps?schedule=${real.id}`)
ok(!r.data.steps || r.data.steps.find(s => s.id === 'compare').done, 'Opening the comparison ticks it', r.data)
if (r.data.steps) {
  await page.goto(`${BASE}/dashboard/project?schedule=${real.id}`, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: 'Put the first steps away' }).click()
}
await page.waitForTimeout(400); await page.reload({ waitUntil: 'networkidle' })
ok(await page.getByRole('heading', { name: 'First steps' }).count() === 0, 'Put away, the card stays away')

/* ── Phone and the guide ── */
await page.setViewportSize({ width: 390, height: 844 })
await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: /^Account menu for/ }).click()
await page.getByRole('dialog', { name: 'Account' }).getByRole('button', { name: /^Help and feedback/ }).click()
await dialog.waitFor()
await snap(page, 'help-dialog-phone')
ok(await dialog.getByRole('button', { name: 'Send', exact: true }).isVisible(), 'The phone settings open Help and feedback')
await dialog.getByRole('link', { name: 'How RunF9 calculates' }).click()
await page.getByRole('heading', { level: 1, name: 'How RunF9 calculates' }).waitFor()
await snap(page, 'guide-phone')
await page.setViewportSize({ width: 1440, height: 900 }); await snap(page, 'guide')

/* ── Removing the sample ── */
await page.goto(`${BASE}/dashboard/project?schedule=${latest.id}`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: 'Remove the sample' }).click()
await page.waitForURL(u => u.pathname === '/dashboard')
list = (await call('GET', '/api/schedules')).data.schedules
ok(list.length === 2 && list.every(s => s.projectKey === real.projectKey), 'One click removes the sample and nothing else', list.map(s => s.name))

/* ── The operators' list ── */
if (ADMIN) {
  const ops = await person(ADMIN, 'Olga Operator', 'RunF9 Operations')
  await confirm(ops.page, ADMIN)
  r = await ops.call('GET', '/api/platform/feedback')
  const cui = r.data.feedback?.find(f => f.message === `Secret bunker text ${stamp}`)
  ok(r.status === 200 && cui?.restricted && cui.scheduleName === null && cui.page === '/dashboard/quality', 'Operators see the CUI message without its project name or the address\'s query', r.data)
  await ops.page.goto(`${BASE}/dashboard/platform`, { waitUntil: 'networkidle' })
  await snap(ops.page, 'platform')
  r = await ops.call('POST', '/api/platform/feedback', { id: cui.id, status: 'closed' })
  ok(r.status === 200 && (await ops.call('GET', '/api/platform/feedback')).data.feedback.find(f => f.id === cui.id).status === 'closed', 'Operators close a message')
}

await browser.close()
if (failed) { console.error(`\n${failed} failure(s).`); process.exit(1) }
console.log('\nHelp, feedback, the sample and the first steps work end to end.')
