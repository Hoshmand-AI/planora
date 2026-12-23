#!/usr/bin/env node
// Device journeys: the same user path on iPhone, iPad and desktop profiles (screen size, pixel density, touch,
// mobile mode). Sign in, open the data-location chip, tap search (16px text, so Safari doesn't zoom), check the
// status tiles fit, open a project by tapping its name in the table, tap through all six project tabs and their views, zoom the schedule,
// and use the bottom navigation (phones) or the sidebar collapse button (tablets, desktop). Every page must fit
// the screen width. Needs a server with RUNF9_SIGNUP=open:   BASE_URL=http://localhost:3000 node scripts/e2e-devices.mjs
// SCREENSHOTS=dir saves a few screenshots per device.

import fs from 'node:fs'
import path from 'node:path'
import { chromium, devices } from 'playwright'

const BASE = process.env.BASE_URL || 'http://localhost:3000', origin = new URL(BASE).origin, out = process.env.SCREENSHOTS
if (out) fs.mkdirSync(out, { recursive: true })
const executablePath = fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined
const DEVICES = ['iPhone SE', 'iPhone 15', 'iPhone 15 Pro Max', 'iPad Mini', 'iPad Pro 11', 'iPad Pro 11 landscape', 'Desktop Chrome']
const browser = await chromium.launch(executablePath ? { executablePath } : {})
// The sample with a level of effort activity tied to the work, as most P6 files have: it is in the logic but has no row.
const LOE = 'RUNF9-LOE'
const xer = Buffer.from(fs.readFileSync(path.join(process.cwd(), 'src/lib/parsers/__fixtures__/sample.xer'), 'latin1')
  .replace('%T\tTASKPRED', ['%R', '1099', '1', '10', '100', '0', 'CP_Phys', 'TT_LOE', 'TK_NotStart', LOE, 'Project management', '', '', '400', '400', ...Array(5).fill(''), '2026-04-08 08:00', '2026-06-16 17:00', '', '', '', ''].join('\t') + '\r\n%T\tTASKPRED')
  .replace(/(%R\t1\t1002)/, '%R\t99\t1099\t1006\t1\t1\tPR_SS\t0\r\n$1'), 'latin1')
// One account and one uploaded schedule, signed in once and reused by every device (sign-ups are rate limited per network).
const setup = await browser.newContext()
await setup.request.post(BASE + '/api/auth', { data: { action: 'signup', email: `devices${Date.now()}@example.com`, password: 'correct horse battery staple', name: 'Dana Device', company: 'Device Testing Construction Company' }, headers: { origin } })
const up = await setup.request.post(`${BASE}/api/schedules`, { headers: { origin }, multipart: { file: { name: 'sample.xer', mimeType: 'application/octet-stream', buffer: xer } } })
if (!up.ok()) { console.error(`✗ Could not sign up and upload the sample schedule (HTTP ${up.status()})`); process.exit(1) }
const storageState = await setup.storageState()
await setup.close()
let failures = 0
const fail = (d, m) => { failures++; console.log(`   ✗ ${m}`) }
for (const name of DEVICES) {
  const { defaultBrowserType, ...desc } = devices[name]
  const ctx = await browser.newContext({ ...desc, storageState })
  const page = await ctx.newPage()
  const touch = !!desc.hasTouch
  const tap = async loc => touch ? loc.tap() : loc.click()
  console.log(`\n${name}: ${desc.viewport.width}x${desc.viewport.height} @${desc.deviceScaleFactor}x, touch=${touch}`)
  const fits = async (where) => {
    const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    if (o > 0) fail(name, `${where}: page ${o}px wider than the screen`)
  }
  await page.goto(BASE + '/dashboard', { waitUntil: 'networkidle' })
  console.log(`   pointer coarse: ${await page.evaluate(() => matchMedia('(pointer: coarse)').matches)}`)
  await fits('Projects')
  // 1. Data location collapsible
  const chip = page.getByRole('button', { name: /Data storage/ })
  await tap(chip); await page.waitForTimeout(450)
  if (await chip.getAttribute('aria-expanded') !== 'true') fail(name, 'data-location chip did not open')
  else console.log('   ✓ data-location chip opens')
  await tap(chip); await page.waitForTimeout(350)
  // Search field: 16px on touch screens so Safari doesn't zoom
  const search = page.getByLabel('Search projects')
  // With only a few projects the search field is not shown; its text size is still checked, since it appears as projects are added.
  if (await search.isVisible()) await tap(search)
  const fs16 = await search.evaluate(e => parseFloat(getComputedStyle(e).fontSize))
  if (touch && fs16 < 16) fail(name, `search text ${fs16}px (Safari would zoom)`); else console.log(`   ✓ search text ${fs16}px`)
  // Status tiles all fully on screen
  const tilesOk = await page.evaluate(() => [...document.querySelectorAll('[aria-label="Filter projects by status"] button')].every(b => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= document.documentElement.clientWidth }))
  if (!tilesOk) fail(name, 'a status tile is off screen'); else console.log('   ✓ status tiles all on screen')
  if (out) await page.screenshot({ path: `${out}/${name.replace(/\W+/g, '-')}-projects.png` })
  // 2. Open the project from its row in the table (its name; the pin button beside it also carries the name)
  await tap(page.getByRole('button', { name: /^Riverside Warehouse/ }).first())
  await page.waitForURL(/dashboard\/project/); await page.waitForLoadState('networkidle')
  await fits('Overview')
  if (out) await page.screenshot({ path: `${out}/${name.replace(/\W+/g, '-')}-overview.png` })
  // Every project tab
  for (const tab of ['Gantt chart', 'Health', 'Site', 'Project records', 'Reports', 'Overview']) {
    const link = page.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: tab, exact: true })
    await link.scrollIntoViewIfNeeded(); await tap(link)
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(300)
    const current = await page.getByRole('navigation', { name: 'Project' }).locator('[aria-current="page"]').textContent()
    if (current?.trim() !== tab) fail(name, `tab ${tab} not current (${current})`)
    // A tab that crashed still has a current tab and fits the screen: it must also show its page, not the error screen.
    if (await page.getByText('Something went wrong.').isVisible().catch(() => false)) fail(name, `tab ${tab} shows the error screen`)
    await fits(tab)
    if (tab === 'Project records') {
      // Loaded directly (a bookmark, a reload), the current tab must still be scrolled into view on a narrow screen.
      await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(500)
      const nav = page.getByRole('navigation', { name: 'Project' })
      const nb = await nav.boundingBox(), cb = await nav.locator('[aria-current="page"]').boundingBox()
      if (nb && cb && (cb.x < nb.x - 1 || cb.x + cb.width > nb.x + nb.width + 1)) fail(name, `current tab is out of view after a direct load (${Math.round(cb.x)}–${Math.round(cb.x + cb.width)} outside ${Math.round(nb.x)}–${Math.round(nb.x + nb.width)})`)
      else console.log('   ✓ current tab is in view after a direct load')
    }
    if (tab === 'Gantt chart') {
      if (desc.viewport.width >= 768) {
        // The data-date line must sit under its own label: both are placed by date, in two different containers.
        const lab = await page.getByText(/^Data date \d/).first().boundingBox().catch(() => null)
        const line = await page.locator('span.absolute.inset-y-0.w-0\\.5').first().boundingBox().catch(() => null)
        if (lab && line) { if (line.x < lab.x - 2 || line.x > lab.x + lab.width + 2) fail(name, `Schedule data-date line at ${Math.round(line.x)} is not under its label (${Math.round(lab.x)}–${Math.round(lab.x + lab.width)})`); else console.log('   ✓ Schedule data-date line is under its label') }
        // Bars are background colours, which a browser leaves out of a print unless told to keep them.
        const kept = await page.evaluate(() => ['.bg-bar-critical', '.bg-bar-todo', '.bg-bar-done'].flatMap(c => [...document.querySelectorAll('main ' + c)]).every(e => getComputedStyle(e).printColorAdjust === 'exact'))
        if (!kept) fail(name, 'Schedule: the bars or their key would print blank')
        await tap(page.getByRole('button', { name: 'Zoom in' })); await page.waitForTimeout(300)
        await fits('Schedule zoomed')
        await tap(page.getByRole('button', { name: 'Zoom out' })); await page.waitForTimeout(300)
        // Opening an activity must leave the bars their width (the detail panel used to take it), and Escape must close it.
        const bars = () => page.evaluate(() => { const f = document.querySelector('[aria-label^="Activities. Arrow"]'); return Math.round(f.clientWidth - f.querySelector('.sticky .sticky').getBoundingClientRect().width) })
        const wide = await bars()
        const act = page.locator('button[data-row][aria-pressed]').first()
        await tap(act); await page.waitForTimeout(400)
        const open = await bars(), panel = page.locator('aside[aria-label^="Activity"]')
        if (!(await panel.isVisible())) fail(name, 'Schedule: the activity did not open')
        else if (open < wide || open < 400) fail(name, `Schedule: ${open}px of chart with an activity open (${wide}px before)`)
        else console.log(`   ✓ Schedule keeps ${open}px of chart with an activity open`)
        if (!(await panel.getByText('Predecessors').isVisible())) fail(name, 'Schedule: the open activity shows no predecessors')
        await fits('Schedule with an activity open')
        // Walking the logic with the keyboard: opening a neighbour replaces the pane, and the focus must arrive on its heading, not on the page.
        const next = panel.locator('section button').first()
        if (await next.count()) {
          const was = await panel.getAttribute('aria-label')
          await next.focus(); await page.keyboard.press('Enter'); await page.waitForTimeout(400)
          const at = await page.evaluate(() => { const e = document.activeElement; return { tag: e.tagName, pane: e.closest('aside')?.getAttribute('aria-label') ?? '' } })
          if (at.tag !== 'H2' || !at.pane.startsWith('Activity') || at.pane === was) fail(name, `Schedule: the focus is on ${at.tag} (${at.pane}) after opening a neighbour of ${was}`)
          else console.log('   ✓ the keyboard follows the logic from one activity to the next')
        }
        await page.keyboard.press('Escape'); await page.waitForTimeout(300)
        if (await panel.isVisible()) fail(name, 'Schedule: Escape does not close the activity')
        const focus = () => page.evaluate(() => { const e = document.activeElement; return { tag: e.tagName, row: e.getAttribute('data-row') } })
        // Closing the details of an activity the search has hidden: the keyboard goes to a row that is there, and nothing is
        // left waiting that takes it out of the search field when the row comes back.
        const find = page.getByLabel('Find an activity or WBS'), steel = page.locator('button[data-row][aria-pressed]').filter({ hasText: 'Erect Structural Steel' })
        await find.fill('steel'); await tap(steel); await page.waitForTimeout(400)
        await find.fill('footings'); await page.waitForTimeout(400)
        await tap(panel.getByRole('button', { name: 'Close activity details' })); await page.waitForTimeout(500)
        const left = await focus()
        if (!left.row) fail(name, `Schedule: the focus is on ${left.tag} after closing a hidden activity`)
        await find.fill(''); await tap(find); await page.keyboard.type('steel', { delay: 60 }); await page.waitForTimeout(500)
        if ((await focus()).tag !== 'INPUT' || await find.inputValue() !== 'steel') fail(name, `Schedule: the search lost the keyboard at "${await find.inputValue()}"`)
        else console.log('   ✓ the search keeps the keyboard when a closed activity comes back')
        // A level of effort successor has no row, but opens like any other, and closing it returns to the list.
        await tap(steel); await page.waitForTimeout(400)
        await tap(panel.getByRole('region', { name: 'Successors' }).getByRole('button', { name: new RegExp(LOE) })); await page.waitForTimeout(500)
        const shown = await panel.getAttribute('aria-label').catch(() => null)
        if (shown !== `Activity ${LOE}` || !(await panel.getByText('Level of effort, not on the chart').isVisible()) || (await focus()).tag !== 'H2' || await find.inputValue() !== 'steel') fail(name, `Schedule: the level of effort successor did not open (${shown}, search "${await find.inputValue()}")`)
        else console.log('   ✓ a level of effort activity opens from the logic')
        if (out) await page.screenshot({ path: `${out}/${name.replace(/\W+/g, '-')}-loe.png` })
        await page.keyboard.press('Escape'); await page.waitForTimeout(400)
        if (await panel.isVisible() || !(await focus()).row) fail(name, 'Schedule: closing a level of effort activity does not return to the list')
        await find.fill('')
        // A link or a reload shows what was on screen: the search stays although the open activity is outside it.
        const sid = new URL(page.url()).searchParams.get('schedule')
        await page.goto(`${BASE}/dashboard/timeline?schedule=${sid}&q=footings&a=${LOE}`, { waitUntil: 'networkidle' }); await page.waitForTimeout(400)
        const all = await page.locator('button[data-row][aria-pressed]').count()
        const other = await page.request.get(`${BASE}/api/schedules?id=${sid}`).then(r => r.json()).then(d => d.activities.find(a => /Structural Steel/.test(a.name)).activityId)
        await page.goto(`${BASE}/dashboard/timeline?schedule=${sid}&q=footings&a=${other}`, { waitUntil: 'networkidle' }); await page.waitForTimeout(500)
        if (!(await panel.isVisible()) || await find.inputValue() !== 'footings' || new URL(page.url()).searchParams.get('q') !== 'footings' || await page.locator('button[data-row][aria-pressed]').count() !== all) fail(name, `Schedule: a shared address lost its search (${page.url()})`)
        else console.log('   ✓ a shared address keeps its search with an activity outside it open')
        // A check on relationships shows both ends of each link it lists.
        const ends = await page.request.get(`${BASE}/api/schedules/${sid}/quality`).then(r => r.json()).then(d => Object.entries(d.offendingLinks).map(([n, l]) => [n, [...new Set(l.flatMap(x => [x.from, x.to]))]]).filter(([, c]) => c.length))
        for (const [n, codes] of ends) {
          await page.goto(`${BASE}/dashboard/timeline?schedule=${sid}&check=${n}&group=none`, { waitUntil: 'networkidle' }); await page.waitForTimeout(400)
          const rows = await page.locator('button[data-row][aria-pressed]').allTextContents(), lost = codes.filter(c => !rows.some(t => t.includes(c)))
          if (lost.length) fail(name, `Schedule: check ${n} shows one end of a link only (${lost.join(', ')} missing)`); else console.log(`   ✓ check ${n} shows both ends of its links`)
        }
        await page.goto(`${BASE}/dashboard/timeline?schedule=${sid}`, { waitUntil: 'networkidle' })
      } else {
        // Phones get a list in place of the chart: every activity row must show its dates in words, and no zoom control.
        const row = await page.locator('button[aria-pressed]').filter({ hasText: /\d{2}\/\d{2}\/\d{4}/ }).first().textContent().catch(() => null)
        if (!row) fail(name, 'Schedule list shows no activity dates on a phone'); else console.log('   ✓ Schedule is a list with dates on a phone')
        if (await page.getByRole('button', { name: 'Zoom in' }).isVisible().catch(() => false)) fail(name, 'zoom control shown on a phone, where there is no chart')
        // A cut float reads as another number: long values must be whole, whatever the ID and dates give up.
        const here = page.url(), sidP = new URL(here).searchParams.get('schedule'), long = u => u.pathname === '/api/schedules' && u.searchParams.has('id')
        await page.route(long, async r => {
          const res = await r.fetch({ url: r.request().url().replace('&compact=1', '') }), d = await res.json().catch(() => null)
          for (const a of d?.activities ?? []) { a.activityId = `ACT-LONG-${a.activityId}`; if (!a.actualFinish) a.totalFloat = -1049.75 }
          await r.fulfill({ response: res, json: d })
        })
        await page.goto(`${BASE}/dashboard/timeline?schedule=${sidP}&level=99`, { waitUntil: 'networkidle' }); await page.waitForTimeout(400)
        const floats = await page.evaluate(() => [...document.querySelectorAll('[data-float]')].map(e => { const b = e.getBoundingClientRect(), row = e.closest('button').getBoundingClientRect(); let cut = b.right > row.right + 0.5; for (let p = e.parentElement; p && !cut; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible' && b.right > p.getBoundingClientRect().right + 0.5) cut = true; return { text: e.textContent, cut } }))
        if (!floats.length || floats.some(f => f.cut || !/-1049\.75d$/.test(f.text))) fail(name, `Schedule: long floats are not whole (${JSON.stringify(floats)})`)
        else console.log('   ✓ long float values are whole in the list')
        await page.unroute(long); await page.goto(here, { waitUntil: 'networkidle' }); await page.waitForTimeout(400)
        // The details are a sheet over the list: the row it is about must stay in sight above it, even the last one.
        for (const which of ['first', 'last']) {
          const act = page.locator('button[data-row][aria-pressed]')[which](), sheet = page.locator('aside[aria-label^="Activity"]')
          await act.scrollIntoViewIfNeeded(); await tap(act); await page.waitForTimeout(700)
          const r = await page.locator('button[data-row][aria-pressed="true"]').boundingBox().catch(() => null), s = await sheet.boundingBox().catch(() => null)
          if (!r || !s || r.y < 40 || r.y + r.height > s.y + 1) fail(name, `Schedule: the ${which} activity opened at ${r && Math.round(r.y)} is under the bar or the sheet (from ${s && Math.round(s.y)})`)
          else console.log(`   ✓ the ${which} activity stays in sight above its details`)
          if (which === 'last') {
            await tap(sheet.getByRole('button', { name: 'Trace what drives this' })); await page.waitForTimeout(700)
            const id = await page.evaluate(() => document.activeElement?.getAttribute('data-row'))
            if (await sheet.isVisible() || !id) fail(name, 'Schedule: the details still cover the traced chain')
            else console.log('   ✓ tracing closes the details and shows the chain')
          } else { await tap(sheet.getByRole('button', { name: 'Close activity details' })); await page.waitForTimeout(300) }
        }
      }
      if (out) await page.screenshot({ path: `${out}/${name.replace(/\W+/g, '-')}-schedule.png` })
    }
  }
  // The second view of each tab that has one
  for (const [tab, view] of [['Gantt chart', 'Resources'], ['Health', 'Delays'], ['Reports', 'Earned value']]) {
    const link = page.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: tab, exact: true })
    await link.scrollIntoViewIfNeeded(); await tap(link); await page.waitForLoadState('networkidle')
    await tap(page.getByRole('navigation', { name: `${tab} views` }).getByRole('link', { name: view, exact: true }))
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(300)
    const current = await page.getByRole('navigation', { name: 'Project' }).locator('[aria-current="page"]').textContent()
    if (current?.trim() !== tab) fail(name, `view ${view} does not keep tab ${tab} current (${current})`)
    if (await page.getByText('Something went wrong.').isVisible().catch(() => false)) fail(name, `view ${view} of ${tab} shows the error screen`)
    await fits(`${tab} / ${view}`)
  }
  console.log('   ✓ the second view of Gantt chart, Health and Reports opens and keeps its tab current')
  console.log('   ✓ all 6 project tabs open by tap and fit the screen')
  // Sidebar collapse on tablets and desktops
  if (desc.viewport.width >= 768) {
    const w = () => page.evaluate(() => Math.round(document.querySelector('aside').getBoundingClientRect().width))
    const before = await w()
    const btn = page.getByRole('button', { name: /(Collapse|Expand) sidebar/ })
    await tap(btn); await page.waitForTimeout(400)
    const after = await w()
    if (before === after) fail(name, 'sidebar toggle did nothing'); else console.log(`   ✓ sidebar ${before}px → ${after}px`)
    await fits('sidebar toggled')
  } else {
    const nav = await page.getByRole('navigation', { name: 'Main (mobile)' }).isVisible()
    if (!nav) fail(name, 'bottom navigation missing'); else console.log('   ✓ bottom navigation visible')
  }
  // Uploading by keyboard: each step puts the focus on its heading, and Escape closes the window. The file reports progress
  // and has no data date, so RunF9 asks before it imports. Once is enough: it adds a project.
  if (name === 'Desktop Chrome') {
    await page.goto(BASE + '/dashboard', { waitUntil: 'networkidle' })
    if (await page.getByText(/\d+ to (act on|watch)$/).count()) fail(name, 'Projects uses the words of the Daily Brief for its own count')
    const dialog = page.getByRole('dialog', { name: /Upload a schedule|Before it is imported|Schedule imported/ })
    const at = () => page.evaluate(() => { const e = document.activeElement; return `${e.tagName} ${e.tagName === 'H2' ? e.textContent : ''}`.trim() })
    const open = async () => {
      await page.goto(BASE + '/dashboard/plan', { waitUntil: 'networkidle' })
      await page.getByRole('button', { name: 'Choose a file' }).click(); await dialog.waitFor()
      await dialog.locator('input[type=file]').setInputFiles({ name: 'Keyboard Job.csv', mimeType: 'text/csv', buffer: Buffer.from('Activity ID,Activity Name,Original Duration,Start,Finish,% Complete,Actual Start,Predecessors\nA1,Dig,10,2026-03-02,2026-03-13,50,2026-03-02,\nA2,Pour,10,2026-03-16,2026-03-27,0,,A1\n') })
      await dialog.getByRole('button', { name: 'Upload', exact: true }).focus(); await page.keyboard.press('Enter')
      await dialog.getByRole('heading', { name: 'Before it is imported' }).waitFor(); await page.waitForTimeout(300)
    }
    await open()
    if (await at() !== 'H2 Before it is imported') fail(name, `Upload: the focus is on ${await at()} when RunF9 asks a question`)
    await page.keyboard.press('Shift+Tab')
    if (!await dialog.evaluate(d => d.contains(document.activeElement))) fail(name, 'Upload: Shift+Tab from the heading leaves the window')
    await dialog.getByRole('heading', { name: 'Before it is imported' }).focus()
    await page.keyboard.press('Escape'); await page.waitForTimeout(500)
    if (await dialog.count()) fail(name, 'Upload: Escape does not close the question')
    await open()
    await dialog.getByRole('button', { name: 'Import', exact: true }).focus(); await page.keyboard.press('Enter')
    await dialog.getByRole('heading', { name: 'Schedule imported' }).waitFor(); await page.waitForTimeout(500)
    if (await at() !== 'H2 Schedule imported') fail(name, `Upload: the focus is on ${await at()} after the import`)
    if (out) await page.screenshot({ path: `${out}/Desktop-Chrome-imported.png` })
    await page.keyboard.press('Escape'); await page.waitForTimeout(500)
    if (await dialog.count()) fail(name, 'Upload: Escape does not close the result'); else console.log('   ✓ the upload window keeps the keyboard at every step')
  }
  await ctx.close()
}
// Actions on a desktop that once did nothing, landed in the wrong place or answered with a raw error page.
{
  console.log('\nActions (desktop)')
  const D = 'Actions', { defaultBrowserType, ...desc } = devices['Desktop Chrome']
  const ctx = await browser.newContext({ ...desc, storageState }), page = await ctx.newPage()
  // An iPad on Safari 16 has no URLSearchParams.size: the address must be cleaned there too.
  await ctx.addInitScript(() => { delete URLSearchParams.prototype.size })
  const check = (ok, m, why = '') => (ok ? console.log(`   ✓ ${m}`) : fail(D, `${m}${why ? ` (${why})` : ''}`))
  const shown = loc => loc.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
  const at = () => { const u = new URL(page.url()); return u.pathname + u.search }
  const refuse = (status, error) => r => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error }) })
  const sid = (await (await page.request.get(`${BASE}/api/schedules`)).json()).schedules[0].id, records = `/dashboard/documents?schedule=${sid}`
  const add = page.locator('#upload-documents')

  // The mailbox sign-in ends here, with its outcome in the address.
  await page.goto(`${BASE}/dashboard/documents?mailbox=connected&folder=RunF9&schedule=${sid}`, { waitUntil: 'networkidle' })
  check(await shown(page.getByText('RunF9 is reading the folder “RunF9”')) && at() === records, 'a mailbox sign-in says it worked and keeps the project in the address', at())
  await page.goto(`${BASE}/dashboard/documents?mailbox_error=The+folder+was+not+found.&schedule=${sid}`, { waitUntil: 'networkidle' })
  check(await shown(page.getByText('The folder was not found.')) && at() === records, 'a failed mailbox sign-in says why', at())

  // Adding a record from the header: on the page itself, and from another page (once: a reload does not open it again).
  const addRecord = async () => { await page.getByRole('button', { name: 'Add to project' }).click(); await page.getByText('Project record (email, minutes, contract)').click() }
  await addRecord()
  check(await shown(add) && at() === records, '"Add to project > Project record" opens the dialog on the page itself', at())
  // Escape answers the question on top, not the dialog under it.
  await add.getByRole('tab', { name: 'Connect an inbox' }).click(); await add.getByRole('button', { name: 'Create the project inbox' }).click()
  const question = page.locator('dialog[open]')
  await question.waitFor(); await page.keyboard.press('Escape'); await page.waitForTimeout(300)
  check(await question.count() === 0 && await add.isVisible(), 'Escape closes the question and leaves the dialog under it open')
  await page.keyboard.press('Escape'); await page.waitForTimeout(300)
  check(await add.count() === 0, 'a second Escape closes the dialog')
  await page.goto(`${BASE}/dashboard/project?schedule=${sid}`, { waitUntil: 'networkidle' })
  await addRecord()
  check(await shown(add) && at() === records, '"Project record" from another page opens the dialog and leaves no trace in the address', at())

  // A plan: its frozen header stays under the app's bar, and an export that is refused says so in the menu.
  const plan = (await (await page.request.post(`${BASE}/api/plans`, { data: { sample: true }, headers: { origin } })).json()).plan
  await page.goto(`${BASE}/dashboard/plan/${plan.id}`, { waitUntil: 'networkidle' })
  await page.mouse.wheel(0, 600); await page.waitForTimeout(500)
  const top = await page.evaluate(() => {
    const crumb = document.querySelector('nav[aria-label="Breadcrumb"]'), b = [...crumb.querySelectorAll('a')].at(-1).getBoundingClientRect()
    return { scrolled: window.scrollY, seen: crumb.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) }
  })
  check(top.scrolled > 100 && top.seen, 'the breadcrumb of a plan can be seen and pressed while the plan is scrolled', JSON.stringify(top))
  await page.route('**/api/plans/*/export*', refuse(402, 'PDF export is not included.'))
  const planAt = at()
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await page.getByText('PDF schedule report').click()
  check(await shown(page.getByRole('alert').filter({ hasText: 'PDF export is not included.' })) && at() === planAt, 'a refused plan export says why and keeps the page', at())
  await page.unroute('**/api/plans/*/export*')
  const saved = page.waitForEvent('download', { timeout: 20000 }).then(d => d.suggestedFilename(), () => '')
  await page.getByText('CSV activity table').click()
  const file = await saved
  check(/\.csv$/.test(file) && await page.getByText('CSV activity table').waitFor({ state: 'hidden', timeout: 5000 }).then(() => true, () => false), 'a plan export saves the file and closes the menu', file)

  // The Standards view shows the framework that is chosen, whatever order the answers arrive in.
  await page.route('**/standards?frameworks=GAO*', async r => { await new Promise(done => setTimeout(done, 1500)); await r.continue().catch(() => {}) })
  await page.goto(`${BASE}/dashboard/quality?schedule=${sid}&tab=standards`, { waitUntil: 'networkidle' })
  const picker = page.getByLabel('Framework', { exact: true }), late = page.waitForResponse(/frameworks=GAO/), dcma = page.waitForResponse(/frameworks=DCMA/)
  await picker.selectOption('GAO_SCHEDULE_GUIDE'); await picker.selectOption('DCMA_14')
  await dcma; await late; await page.waitForTimeout(500)
  const results = await page.locator('#quality-panel-standards h2').allTextContents()
  check(results.some(t => /DCMA/.test(t)) && !results.some(t => /GAO/.test(t)), 'a slow answer for one framework is not shown under another', results.join(' | '))
  await page.unroute('**/standards?frameworks=GAO*')

  // Choosing a resource in the week view asks the server nothing new, and the AI status is asked once for all pages.
  const asked = []
  page.on('request', r => { const u = new URL(r.url()); if (/\/resources$|\/api\/(system|programs)$/.test(u.pathname)) asked.push(u.pathname) })
  const costs = await page.request.post(`${BASE}/api/schedules`, { headers: { origin }, multipart: { file: { name: 'evm-costs.xer', mimeType: 'application/octet-stream', buffer: fs.readFileSync(path.join(process.cwd(), 'src/lib/parsers/__fixtures__/evm-costs.xer')) } } })
  const cid = (await costs.json()).schedule?.id ?? (await (await page.request.get(`${BASE}/api/schedules`)).json()).schedules.find(s => s.id !== sid).id
  await page.goto(`${BASE}/dashboard/resources?schedule=${cid}`, { waitUntil: 'networkidle' })
  const before = asked.filter(p => p.endsWith('/resources')).length
  await page.getByRole('button', { name: /^Show the\s*Histogram/ }).first().click(); await page.waitForTimeout(800)
  check(before > 0 && asked.filter(p => p.endsWith('/resources')).length === before, 'choosing a resource does not repeat the analysis', `${before} then ${asked.filter(p => p.endsWith('/resources')).length}`)
  asked.length = 0
  await page.goto(`${BASE}/dashboard/project?schedule=${cid}`, { waitUntil: 'networkidle' })
  for (const [tab, view] of [['Reports'], ['Health', 'Delays']]) {
    await page.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: tab, exact: true }).click(); await page.waitForLoadState('networkidle')
    if (view) await page.getByRole('navigation', { name: `${tab} views` }).getByRole('link', { name: view, exact: true }).click()
    await page.waitForLoadState('networkidle')
  }
  await page.locator('aside').getByRole('link', { name: 'Ask', exact: true }).click(); await page.waitForURL(/dashboard\/ask/); await page.waitForLoadState('networkidle')
  const system = asked.filter(p => p === '/api/system').length
  check(system === 1, 'the AI status is read once for all pages', `${system} requests`)

  // Two-step verification set up a moment ago: what waited for it arrives without a reload.
  let required = true
  await page.route('**/api/auth', async r => { const res = await r.fetch(), d = await res.json(); await r.fulfill({ response: res, json: { ...d, security: { ...d.security, mfaSetupRequired: required } } }) })
  asked.length = 0
  await page.goto(`${BASE}/dashboard/account`, { waitUntil: 'networkidle' })
  const early = asked.length
  required = false
  await page.getByRole('navigation', { name: 'Main', exact: true }).getByRole('link', { name: 'Projects', exact: true }).click()
  await page.waitForURL(/\/dashboard$/); await page.waitForTimeout(1500)
  check(early === 0 && asked.includes('/api/system') && asked.includes('/api/programs'), 'limits, AI status and the master schedule arrive once two-step verification is set up', `${early} before, ${asked.join(' ')}`)
  await page.unroute('**/api/auth')

  // The organization export gives its button back and says what went wrong.
  await page.goto(`${BASE}/dashboard/org?tab=plan`, { waitUntil: 'networkidle' })
  const exporting = page.getByRole('button', { name: 'Export organization data' }), post = answer => r => (r.request().method() === 'POST' ? answer(r) : r.continue())
  await page.route('**/api/org', post(r => r.abort())); await exporting.click()
  check(await shown(page.getByText('Network error. Check your connection')) && await exporting.isEnabled(), 'an export cut off by the network can be tried again')
  await page.unroute('**/api/org'); await page.route('**/api/org', post(refuse(403, 'Confirm your email address first.'))); await exporting.click()
  check(await shown(page.getByText('Confirm your email address first.')) && await exporting.isEnabled(), 'a refused export gives the reason')
  await ctx.close()
}
await browser.close()
console.log(failures ? `\n${failures} problem(s)` : '\nAll device journeys passed')
process.exit(failures ? 1 : 0)
