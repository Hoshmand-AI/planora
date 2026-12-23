# Handoff: where the work stands (12/23/2026)

Read this first, then `CLAUDE.md` (the shipping rules) and `README.md` (conventions).

## What this release is

"Improve RunF9 as far as it can go", ahead of a private beta with professional P6 schedulers: an eight-angle audit (75 confirmed findings), the fixes, the strongest missing features, and several rounds of independent review of the combined build. Schema 35.

- **Calculation** (`src/lib/planning/cpm.ts`, `minute-calendar.ts`, `cpm-input.ts`): P6 and MS Project files are calculated to the minute on each calendar's own shifts, with the file's lag calendar, second constraints, suspend / resume, external dates and critical definition. Every recalculation builds its input in `cpm-input.ts`; a test fails when a caller does not. Plans built in RunF9 and spreadsheets stay in whole days.
- **Existing uploads** (`src/lib/server/reread.ts`): an upload read by an older version is read again in place from its kept original the first time it is used. **Raise `ANALYSIS_ENGINE` in `schedule-analysis.ts` whenever a parser or calculation change should correct stored uploads.**
- **Finish** (`src/lib/analysis/finish-position.ts`): the one source of the forecast, the required date and the days late on every screen, email and report. A file's Must Finish By is held against the last activity; a date typed in RunF9, or the milestone's own constraint, against the contract milestone.
- **Baseline** (`src/lib/analysis/baseline.ts`, `seriesBaselineFrom`): one rule for the Overview, reports and the master schedule.
- **Uploads** (`src/lib/server/upload-series.ts`, `schedule-import.ts`): one transaction, compressed sending, questions only when needed, updates join the project they are added to.
- **Markings** (`src/lib/server/classification.ts`): a CUI or classified marking covers the whole project; use `projectClassification`.
- **Reports** (`src/lib/export/doc/`): PDF and Word from one block model; monthly update package; PDF Gantt for uploads. Text from files goes through `mdText()`, figures through `src/lib/figures.ts`, downloads through `attachment()`, large answers through `streamedJson()`.
- **Screens:** Gantt chart in `src/components/gantt/`, Help and feedback in `HelpPanel.tsx`, the guide in `src/app/dashboard/help/page.tsx` (keep it true when behaviour changes).

## Not done, worth doing next

- Parsing runs on the request thread. A worker with a time and memory limit would contain any slow file.
- Nothing has been compared with a real P6 or MS Project installation, only with independent calculations. Beta testers' files are the first real check.
- Not modelled, and said so at import: As Late As Possible, expected finish, the Actual Dates option, holidays inherited from a base calendar.
- The landing pictures and `/sample-report` still show the older sample data center.
- After an Instant Rollback, projects read again by this release can show mixed variances until the release returns; nothing is lost.

## Points the owner should decide

1. **Plans vs. "everything included":** the public page says pricing is per organization. Should new organizations get everything (set `RUNF9_DEFAULT_PLAN=enterprise` and move existing organizations up with `scripts/set-plan.mjs`), or keep the limits and just call them a license (the current state)?
2. **Brief email to clients:** the client version shows the "Alerts to act on today" count, but not the alerts themselves. Remove the count for clients? (`briefEmailHtml` / `briefEmailText` in `src/lib/server/brief-digest.ts`.)
3. **Project manager email content:** it now also carries "Email and meetings" (up to 5 quoted signals) and "What-ifs" (up to 5), so it matches the tabs. Keep it?
4. **Rules still not built:**
   - USACE paragraphs not built: 3.3.10 calendars, 3.3.7 activity codes and SDEF export, 3.3.5 mandatory activities, 3.2.1 cost loading, and 3.3.17 / 3.3.12 retained logic and how actuals were entered. The uploaded data does not carry what these rules need.
   - Other methods not built: NDIA PASEG, NAVFAC UFGS 01 32 17.00 20, NASA and DOE guides. Their sources were not verified, because the research hosts were blocked.
5. **Earlier open items:**
   - The aerial picture source for the site map (USGS vs Esri). A 30-day sub-processor notice is needed for USGS; `RUNF9_SITE_IMAGERY=off` holds it.
   - Drawings as PDF.
   - The numbers typeface (ask the owner first).

## Known limits in what shipped

- **USACE-01 (20-work-day durations):** it recognises procurement activities by their name or WBS, because uploads carry no activity codes. The finding says so.
- **USACE-04 (prohibited constraints):** it cannot see zero-float constraints in uploaded files, because the importer drops constraint types outside the eight known ones.
- **PMI numeric limits:** they reuse the organization's GAO screening settings (`openEndsMaxPct`, `lagsMaxPct`, `highFloatDays`); PMI publishes no thresholds.
- **Threshold conflicts:** they are listed only inside the Composite run.
- **Word tables:** nested tables, merged cells, semicolons in cells and very large decks are handled, with tests in `office-parser.test.ts`.

## Rules that must hold (from CLAUDE.md and the owner)

- **Branch:** work on `claude/eloquent-tesla-6gzy4k` only, then PR to `main`. Never merge a red PR, and never skip or disable a test to get green. Never push an empty commit or close and reopen a PR to kick CI.
- **Migrations:** additive, numbered migrations only, in `src/lib/migrations.ts`. 35 (`typed_labels_from_audit_log`) is the latest; the next is 36. Never edit a shipped one.
- **API and audit:** every API handler uses `api({ permission })`, `publicApi()` or `scimApi()`; `audit()` records material actions; never log secrets or prompt content.
- **Data:** all firm data is scoped by `org_id`; raw SQL via `pg`.
- **Styling:**
  - Tailwind v3; colours only from `tailwind.config.js` (a palette test enforces it); WCAG AA contrast with the `warm-*` tokens.
  - Type scale tokens only: `text-heading/subhead/body/caption` in the app, `h1/h2/h3/lead/copy/small/fine` on public pages.
  - Buttons, inputs and chips are `rounded-lg`.
  - Dates MM/DD/YYYY through `src/lib/format.ts`.
- **Public claims:**
  - Every public claim goes in `docs/marketing/CLAIMS-REGISTER.md`.
  - Customer-visible changes get a line in `UPDATES` in `src/lib/product-card.ts`.
  - Use "drawn from" wording for DCMA, GAO, USACE, PMI, AACE and EIA-748, with a no-affiliation note.
- **Secrets and personal data:** never decrypt Vercel env values unless explicitly asked; secrets go into Vercel, never into chat. Never send the owner's email address to an outside service.
- **Owner preferences:** keep compliance notices visible, and ask before changing the numbers typeface.

## Running it locally

```bash
service postgresql start
# a database per run, owned by role runf9 (password runf9)
su postgres -c "psql -qc 'CREATE DATABASE runf9dev OWNER runf9'"
npm run build
DATABASE_URL=postgres://runf9:runf9@localhost:5432/runf9dev JWT_SECRET=local-only RUNF9_AI_MODE=offline \
RUNF9_DEFAULT_PLAN=pro RUNF9_SIGNUP=open RUNF9_ALLOW_INSECURE_WEBHOOKS=1 RUNF9_ALLOW_INSECURE_OIDC=1 \
RUNF9_EMAIL_OUTBOX=/tmp/outbox CRON_SECRET=ci-only-cron-secret RUNF9_BRIEF_HOUR_UTC=0 PORT=3000 npm start &
# the e2e scripts need DATABASE_URL, RUNF9_EMAIL_OUTBOX, CRON_SECRET, RUNF9_BRIEF_HOUR_UTC=0 and BASE_URL=http://localhost:3000
node scripts/e2e-smoke.mjs
```

- **Rate limits:** repeated runs hit the sign-up limit. Clear it with `su postgres -c "psql -qd runf9dev -c 'DELETE FROM rate_limits'"`.
- **Playwright:** scripts need `executablePath: '/opt/pw-browsers/chromium'` in cloud containers.
- **Full CI setup:** see `.github/workflows/ci.yml` for the environment of every e2e step, including the S3/Azure emulators and the second invite-only server for `e2e-beta.mjs`.
- **Production:** Vercel project `prj_3TR4nyUHGRhHViBPhSEaOPIqIGDS`, team `team_f6LD6MB7CjVms0dNIr8Er0SD`. To roll back: Vercel → Deployments → Instant Rollback.
