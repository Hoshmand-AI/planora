# RunF9 API and webhooks

For integrating RunF9 with BI dashboards, data warehouses and your own tools. Available on the Pro and Enterprise plans. Admins manage keys and webhooks under **Organization → Integrations: API and webhooks**.

## API keys

- Create a key with a name (what will use it), an access level and an expiry:
  - **Read-only** (viewer role)
  - **Scheduler** (can also answer interview questions and generate schedules)
- Keys never have admin rights.
- The key is shown **once**. RunF9 stores only its SHA-256 hash, so a lost key can't be recovered: revoke it and create another.
- Send the key as a bearer token:

```bash
curl -H "Authorization: Bearer pk_live_…" https://runf9.ai/api/portfolio
```

- Each key is limited to 600 requests per minute.
- Writes made with a key appear in the audit log as `api-key:<name>`.
- Revoking a key takes effect on the next request.

### Endpoints that accept API keys

| Method | Path | Access | Returns |
|---|---|---|---|
| GET | `/api/portfolio` | read-only | Every plan and uploaded schedule with status, forecast vs required dates and alerts. `finish` is the date held against `required`: the contract milestone's, or the last activity's when the required date is the file's Must Finish By (the project's date in P6); `finishOf` names its activity and `otherFinish` / `otherOf` give the other date when the two finish on different days. `gapDays` is against the baseline for an upload and against `required` for a plan. Also `projectId` (the ID in the contractor's file, else one RunF9 assigns), `addedBy`, `addedAt` and `scheduleId` |
| GET | `/api/plans` | read-only | Plans with readiness, finish and activity count |
| GET | `/api/plans/{id}` | read-only | Full plan: answers, generated schedule (activities, logic, CPM dates and float), evaluation, recovery options |
| GET | `/api/plans/{id}/risk` | read-only | Monte Carlo schedule risk analysis (P50/P80, criticality, sensitivity) |
| GET | `/api/plans/{id}/export?format=xer\|xml\|xlsx-import\|xlsx-p6\|pdf\|csv\|md` | read-only | Export file (formats your plan includes). XER, XML, CSV and XLSX carry an export exception report in the `X-RunF9-Export-Exceptions` header (also sent as `X-Planora-Export-Exceptions`) (XLSX also in the Provenance sheet); `&exceptions=json` returns it as JSON |
| GET | `/api/schedules` | read-only | Uploaded schedules; `?id=` for one schedule with activities, logic and metrics. `wbsNodes` is the file's WBS in its own order (`{id, parentId, code, name, seq}`, parents before children; activities name theirs in `wbsId`; empty for files without one). `schedule.options` says how the schedule is calculated: `timeUnit` `minute` for P6 and MS Project files (each calendar's own working periods; null = whole days), `lagCalendar` (`predecessor`, `successor`, `project` or `24h`; absent = predecessor), `criticalRule` (`{kind: "float", maxHours}` or `{kind: "longest_path"}`; absent = total float of 0 or less; `isCritical` and `criticalCount` follow it) and the data date, project start and required finish with their times (`dataDateAt`, `projectStartAt`, `mustFinishByAt`). Uploads made before these were read have `options: null` and are read again from the kept original the first time they are used; where that is not possible they stay `null` and are calculated in whole days. Durations, lags and float are in days of the calendar's hours per day, to two decimals. Activities then also carry `durationMinutes`, `remainingMinutes`, the times of their actual and constraint dates (`actualStartAt`, `constraintAt`, ...), a second constraint (`constraint2Type`, `constraint2Date`), `suspendDate` / `resumeDate` and dates given by other projects (`externalEarlyStart`, from the file or worked out from the other project; `externalLateFinish`, only from the file: a relationship to another project is not followed, so without one float can be larger than in P6, and the upload's `warnings` say so); relationships carry `lagMinutes`, and `lagCalendar` where the link has its own. Each relationship says whether it drives (`driving`) and its free float (`freeFloat`). Not modeled, and reported at import: As Late As Possible, expected finish, the P6 option Actual Dates, and holidays inherited from a base calendar. `view=summary` leaves out the activities and relationships. `schedule.importExceptions` is the import exception report: every table, field or element the file carried that RunF9 did not map, and every value it converted or defaulted (`{direction, format, records: [{severity, entity, field, count, examples, disposition, message}]}`); the list carries `importExceptionSummary` counts. Uploads accept P6 XER, P6 XML (PMXML), MS Project XML, XLSX/CSV, PDF, Word (.docx) and PowerPoint (.pptx). For a P6 file with several projects the upload's `projectId` field picks one (its id or short name), and the answer's `summary.projectsInFile` lists them (`{id, code, name, activityCount, dataDate, baseline, imported}`). An XER without its end marker is a 400 `xer_cut_off`; `allowIncomplete=true` imports it all the same (`summary.incomplete`, audited). `metrics.finish` is where the schedule stands: `lead` (the date held against `required`, with its `activity`, `finished` and `last`), `beside` (the other date when the contract milestone and the last activity finish on different days, else null), `required`, `daysLate` (calendar days `lead` is after it), `projectMissed` (null, or the file's Must Finish By when the project misses it while `required` is the milestone's own date: `date`, `source`, `days` late and whose `finish`) and `baseline` (always the contract milestone's). In the list, `updating: true` marks an upload stored by an earlier version of RunF9 that is being read again: its dates, variance and status are empty until then (opening it, or `/api/portfolio` rows with the same `updating` flag, follow the same rule) |
| GET | `/api/schedules/{id}/quality` | read-only | DCMA 14-point assessment (your organization's thresholds) and data questions, plus the reviewer dispositions (`review`) |
| GET | `/api/schedules/{id}/standards` | read-only | Standards rules engine (`?frameworks=` one or more of `RUNF9_COMPOSITE` (GAO and DCMA side by side), `GAO_SCHEDULE_GUIDE`, `DCMA_14`, `USACE_UFGS` (checks drawn from UFGS 01 32 01.00 10, Project Schedule), `PMI_SCHEDULING` (checks drawn from section 3.4 of the PMI Practice Standard for Scheduling); default: the organization's; an unknown id is a 400 `invalid_framework`): results by framework → characteristic/category → rule, each with ruleId, source citation, threshold and its source, evidence and recommendation; threshold conflicts between frameworks (composite); stored runs (`runs`) and one stored run (`?run=`). Recording a run (`POST { frameworks }`, signed-in scheduler) stores the results with the rules version hash and is audited (`standards.run`). The same endpoints exist for plans at `/api/plans/{id}/standards`. Each framework result carries its own `disclaimer`. The USACE and PMI packs run on their own and are not part of the composite. An automated scan is not a GAO compliance determination, and not a determination of compliance with a contract specification or a practice standard |
| GET | `/api/schedules/{id}/review` | read-only | Reviewer dispositions of an uploaded submission: per DCMA finding / data question and overall |
| GET | `/api/schedules/{id}/export?format=xer\|xml\|csv\|xlsx-p6\|xlsx-import\|lookahead-xlsx\|pdf\|recalc-xlsx\|original` | read-only | Export an uploaded schedule. `format=xer` of an uploaded XER is its original file with RunF9's recalculated dates and float (codes, UDFs, resources kept); add `&rebuild=1` for a fresh XER. Other sources get an XER built from what RunF9 read. `original` is the uploaded file, unchanged. `lookahead-xlsx` is the 3-week look-ahead (work in progress or starting within 21 days of the data date). XLSX files carry a Provenance sheet (source file, SHA-256, basis, release, progress mode, settings, data date). Exports are the schedule as submitted; `&basis=scenario` (or `&scenario=1`) exports the what-if scenario with the RunF9 edits, whose provenance reads "derived from <sha> with N edits". Every download carries an export exception report (what the format could not write or had to convert) in the `X-RunF9-Export-Exceptions` header (also sent as `X-Planora-Export-Exceptions`) (compact JSON) and, for XLSX, in the Provenance sheet; `&exceptions=json` returns the full report as JSON instead of the file |
| GET | `/api/schedules/{id}/export?format=ipmdar` | read-only | IPMDAR Schedule Performance Dataset v1.0: a ZIP with `FileType.txt` and one JSON file per table (tasks, schedule data, relationships, constraints, calendars, outline, resources). Marked UNCLASSIFIED; refused (`409 ipmdar_marking`) for a schedule marked CUI or classified. `&report=1` returns the file list and plain-language warnings on what could not be filled. Not run through the government validator by RunF9 |
| GET | `/api/schedules/{id}/export?format=pdf` | read-only | PDF Gantt of an uploaded schedule (11×17): data date line, work done and remaining, baseline bars, WBS bands. `&filter=critical` or `&filter=lookahead` draws part of it. `format=recalc-xlsx` lists every activity whose dates or float in the file differ from RunF9's calculation, largest difference first |
| GET | `/api/schedules/{id}/float-paths` | read-only | Float paths 1 to 5 into the contract milestone, or into `?to=<activity id>`: `paths` with `relativeFloat` (work days the path can slip before it moves the end activity), the activity it `joins` and its `activities` in order. `basis=scenario` uses the RunF9 edits. `409 no_logic` for a schedule without logic |
| GET | `/api/schedules/{id}/package` | read-only | Monthly update package as one ZIP: cover page with the source SHA-256 and data date, update narrative (PDF and Word), PDF Gantt, comparison with the previous update, 3-week look-ahead and the schedule file |
| GET | `/api/schedules/{id}/edits` | read-only | Edits made in RunF9 to an uploaded schedule (duration, relationship, constraint), each with before/after, reason, author and date. Adding (`POST`, reason required) and reverting (`DELETE ?editId=&reason=`) need a signed-in owner, admin or scheduler. `forecastFinish` and `submittedForecastFinish` are the finish with and without the edits, both of one activity (`forecastFinishOf` names it when the milestone and the last activity finish on different days). Edits form the "With RunF9 edits" scenario: every other view, analysis and export is as submitted unless it is asked for `basis=scenario` (`GET /api/schedules?id=`, `/quality`, `/recovery`, `/risk`, `/export`, `/api/schedules/compare`, `/api/schedules/windows`, and `{ basis: 'scenario' }` in `POST /api/reports`); status, variance and the portfolio are always as submitted |
| GET | `/api/schedules/{id}/recovery` | read-only | What-if / recovery options modeled on the schedule's own network (crash, overlap FS→SS+lag, expedite), targeting the contract milestone and its date (one typed in RunF9, else its FNLT / FO / MFO date). When the date is the file's Must Finish By and work follows the milestone, `milestone` is null and the last activity is measured. `meetsDate` is true only when no work is left with negative float (a date typed in RunF9 is judged on the milestone alone). Each with the milestone's new date, whether it meets the date, the float effect and the edits that apply it. Work by others, fixed-duration work (cure, seeding / acclimation, agency review, inspection, lab turnaround) and work after the milestone are never crashed or overlapped. A schedule that cannot have options (no logic, a network that could not be recalculated, no open work) returns 200 with `available: false` and a `reason` |
| GET | `/api/schedules/{id}/risk` | read-only | Monte Carlo risk analysis of an uploaded schedule, using the scheduler's three-point ranges, risk events (on a task or a milestone) and committed delivery dates (`PUT`, signed-in scheduler) over the rule-based ranges; `contract` and `milestones` give P50 / P80 and the probability of meeting the date for the contract milestone and every milestone with a finish constraint; a Must Finish By that other work must meet after the milestone is in `required` (the project finish), not in `contract` |
| GET | `/api/schedules/compare?id=…&base=…[&format=csv\|xlsx]` | read-only | Update-to-update comparison; without `base`, the project's stored comparison schedule, else the latest upload with an earlier data date; `base=baseline` compares with the stored baseline. The response's `kept` names both. `comparison.before.finishes` / `after.finishes` give each update's finish dates with their activities: the contract milestone's, then the last activity's when it differs. `format=csv` downloads the activity-level differences, `format=xlsx` a workbook with a sheet per change category. Comparing a schedule with itself (same id or identical file) is `400` (`same_schedule`) |
| GET | `/api/schedules/{id}/roles` | read | The uploads the project keeps to compare against: `baseline`, `comparison`, and the `series` to choose from |
| PUT | `/api/schedules/{id}/roles` | schedule.write | `{ baselineScheduleId?, comparisonScheduleId? }` (an upload of this project, or null to clear). The baseline is applied to every upload dated on or after it and to each new upload. Audited as `schedule.project_baseline` and `schedule.project_comparison` |
| POST | `/api/schedules/refresh` | read (session only) | `{ skip?: [ids] }`. Reads uploads stored by an earlier version of RunF9 again from their original files, in place, a project at a time: `{ refreshed, failed, remaining }`. Ask again while `remaining` is above 0. Audited as `schedule.reread` |
| POST | `/api/schedules/{id}/reread` | schedule.write (session only) | Reads the kept original file of one upload again, in place: `{ from: "file" \| "stored", note }`. `{ accept: true }` uses the new reading although it has fewer activities than are stored |
| GET | `/api/programs` | read | Programs (master schedules): `id`, `name`, number of `projects` |
| GET | `/api/programs/{id}` | read | One program's master schedule. `master.rows` has one row per project with a cell per standard milestone: the contractor's `date` (read from the project's newest upload by activity ID, never stored), `actual`, `baseline`, `previous`, `varianceDays`, `movedDays` and the separate `ownerForecast`. Each row carries its source upload and a data `status` (`current`, `provisional`, `stale`, `expired`, `none`). Also `master.sectors`, `master.parties` (what other parties owe) and `lookAhead` (next 90 days). `?asOf=YYYY-MM-DD` sets the day data age is counted to |
| GET | `/api/programs/{id}/export` | read | A printout as CSV: `?report=milestones` (default), `phases`, `sectors`, `lookahead`, `parties` or `updates`. Audited as `program.exported` |
| GET | `/api/schedules/windows?id=…[&format=csv\|xlsx]` | read-only | Windows analysis of the update series `id` belongs to: per consecutive pair, data dates, finish-milestone movement, driving-path start/end and the movement split into progress, added/deleted activities and revisions (logic, durations, constraints, calendars) by half-step recalculation; plus the finish-float / BEI trend |
| GET | `/api/schedules/{id}/evm[?format=xlsx]` | read-only | Earned value (BAC, PV, EV, AC, SV, CV, SPI, CPI, EAC by the CPI and CPI×SPI methods, ETC, VAC, TCPI, earned schedule SPI(t)/SV(t)) per update and WBS node, against the upload's resolved baseline, with the costs read from the stored original file (P6 resource assignments and expenses, MS Project cost fields, cost columns) and integrity checks oriented to ANSI/EIA-748 principles. Only real cost data is used: `status` is `not_available` with the missing inputs listed, or `partial` (no actual costs: PV/EV/SPI only, CPI never computed) |
| GET | `/api/schedules/evm?id=…` | read-only | Earned value trend of the update series `id` belongs to, one point per data date (a same-date reissue supersedes the earlier upload) |
| GET | `/api/schedules/{id}/brief` | read-only | The Daily Brief of the project, calculated without AI on the upload with the edits made in RunF9: what finished and started since the last working day, what starts and finishes today, what is overdue, what drives the finish, open risks, issues and change items, logic findings, and a version each for the project manager, the field and the client. `?asOf=YYYY-MM-DD` (default today), `&tz=` minutes behind UTC, `&whatIfActivity=<activity ID>&whatIfDays=<work days>`; `&view=alerts` returns only `{ alerts }` |
| GET | `/api/schedules/{id}/changes` | read-only | What was edited in RunF9 in the last 7 days and which activities moved because of it: `changed`, `moved` (the 200 largest moves), `movedCount`, `finishMovedDays` |
| GET | `/api/schedules/{id}/register` | read-only | The project register: risks, issues, potential change orders, change requests, change orders and contract amendments (`items`, `kinds`). It belongs to the project, so it carries across updates |
| GET | `/api/schedules/{id}/resources` | read-only | Resource loading, peak against available, histograms and over-allocated periods with the activities behind them. `?bucket=day\|week\|month` (default week), `&resource=<id>`, `&availability={"<resourceId>": unitsPerDay}`, `&basis=scenario`. A file without resources returns `state: "no_resource_data"` |
| GET | `/api/schedules/{id}/logic-suggestions` | read-only | Loose ends, work tied only to the finish, links against the usual trade order and links implied by others, with a proposed link for each loose end. Calculated without AI, on the schedule with the RunF9 edits |
| GET | `/api/schedules/{id}/time-impact` | read-only | Delay events of an update with their number of runs, the activities and calendars a fragnet can use, and the previous update |
| GET | `/api/schedules/{id}/time-impact/{eventId}` | read-only | One delay event with its fragnet, evidence and time impact analysis runs (newest first) |
| GET | `/api/schedules/{id}/time-impact/{eventId}/runs` | read-only | The runs of a delay event, newest first |
| GET | `/api/schedules/{id}/time-impact/{eventId}/runs/{runId}` | read-only | One run and its event; `?format=pdf\|docx\|xlsx\|md` downloads the time impact analysis report. Report downloads count against the hourly export limit and are audited as `tia.report` |
| GET | `/api/plans/{id}/resources` | read-only | The same resource analysis for a generated plan (`bucket`, `resource`, `availability`). `400` before the plan has a schedule; `state: "no_resource_data"` for a plan without resources |
| PATCH | `/api/plans/{id}` | scheduler | Record interview answers: `{ "answers": { "<questionId>": { "status": "known", "value": … } } }`. An invalid value (e.g. an option that is not listed) returns `400` with code `invalid_answer` and `errors` per question naming the valid options; nothing is saved. Yes/no questions accept `true`/`false` (or `"yes"`/`"no"`). |
| POST | `/api/plans/{id}/generate` | scheduler | Generate or regenerate the schedule |

Changes to the register, delay events and time impact runs, and leveling resources, need a signed-in member: on
those paths a key can only read.

### Errors

- A key used on any other endpoint gets `403` with code `api_key_not_allowed`.
- An unknown, expired or revoked key gets `401` with code `invalid_api_key`.
- Every response carries its request id in the `x-request-id` header; many error bodies also include it as `requestId`. Quote it when you contact support.

### Workspaces (ethical walls)

Schedules and plans can belong to a workspace (a client matter or engagement). Every endpoint above
returns only what the caller may see: a schedule or plan in a walled workspace the caller is not a
member of is `404`, exactly like another organization's. **API keys are not workspace members, so
they never see walled workspaces.** List responses include `workspaceId` (null = organization-wide).

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/api/workspaces` | any member (session only) | Workspaces the caller can see. Owners and admins also get members, limited members and every schedule and plan with its workspace |
| POST | `/api/workspaces` | owner / admin | `{ "action": "create", "name", "walled" }`, `update` (`workspaceId`, `name`, `walled`), `delete` (empty workspaces only), `add_member` / `remove_member` (`workspaceId`, `userId`), `set_restricted` (`userId`, `restricted`), `assign` (`itemType`: `schedule` or `plan`, `itemId`, `workspaceId` or null). Moving a schedule moves its whole update series; moving a plan moves the schedules published from it. All audited as `workspace.*` |

`POST /api/plans` and `POST /api/schedules` (upload) accept an optional `workspaceId`. With `seriesOf`, an update is stored
with its project: a different `workspaceId` is refused (409 `workspace_mismatch`), never ignored. A member
limited to their workspaces must give one when they belong to more than one (`400`
`workspace_required`); an upload to an existing update series goes into that series' workspace by
default.

### Project documents (session only)

API keys can't use these endpoints. All are scoped to the caller's organization, the project and
the caller's workspaces; another firm's schedule or document is `404`.

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/api/schedules/{id}/documents` | read | Documents of the project (shared across its update series) and organization standards |
| POST | `/api/schedules/{id}/documents` | scheduler | Multipart upload: `file` (PDF with text, .docx, .txt, .md; 15 MB), `docType` (`contract`, `scheduling_spec`, `owner_requirement`, `specification`, `other`), optional `title`, `scope=org` (owner / admin). Only extracted text is stored. Audited as `document.uploaded` |
| GET / POST / DELETE | `/api/schedules/{id}/inbox` | scheduler | The project's inboxes. `POST { "name" }` creates one and returns its `token` once (only a SHA-256 is stored) and the `address` to post to; `DELETE ?inboxId=` turns one off. Up to 5 per project; none for CUI or classified projects. Audited as `inbox.created` / `inbox.revoked` |
| POST | `/api/inbound` | inbox token (`Authorization: Bearer inbox_…`) | Adds one email, transcript or daily report to the inbox's project, as the member who created the inbox. Body: `message/rfc822` (raw email), `text/vtt`, `application/x-subrip`, `text/plain`, or JSON `{ "type": "email" \| "meeting" \| "daily_report", "title", "text", "from", "to", "date", "subject" }`; optional `X-RunF9-Type`, `X-RunF9-Title`. 2 MB; 120 per inbox and 600 per organization an hour. A repeat of the same message answers `{ "received": true, "duplicate": true }`. The token can add documents only. Audited as `document.received` |
| PATCH | `/api/schedules/{id}/documents/{docId}` | owner / admin / reviewer | `{ "trust": "approved" \| "unreviewed" }` |
| DELETE | `/api/schedules/{id}/documents/{docId}` | scheduler | Deletes the passages immediately; audited as `document.deleted` |
| POST | `/api/schedules/{id}/documents/search` | read | `{ "query", "includeUnreviewed" }` → ranked passages with citations and flags |
| GET / POST | `/api/schedules/{id}/documents/requirements` | read / scheduler | Candidate scheduling requirements with citations; POST `{ documentId, key, status: confirmed \| dismissed }` |

### Site captures (session only)

A photo, a voice note and a few words taken on site, filed under the project (they carry across its updates).

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/api/schedules/{id}/captures` | read | Captures, newest first (`before`, `limit`); `activities=1` adds the activity pick list |
| POST | `/api/schedules/{id}/captures` | site.capture (every role but viewer) | Multipart: `status` (`progress`, `complete`, `not_started`, `issue`), `note`, `activityCodes` (JSON list), `level`, `room`, `lat`, `lng`, `accuracyM`, `takenAt`, up to 4 `photo` files (JPEG, PNG, WebP) and one `audio` file. Files are typed from their bytes; anything else is refused. Audited as `site.capture_created` (sizes and place, never the note). `authorId` (optional): the member who took it; 403 `capture_author` if that is not the signed-in member. Send `clientId` (8 to 64 letters, digits or hyphens, made on the device) to make a retry safe: the same `clientId` again returns the stored capture with `alreadySent: true`, or 410 if it was deleted since. 409 `classified_on_commercial_cloud` on a project marked classified |
| GET | `/api/schedules/{id}/captures/{captureId}/media/{mediaId}` | read | The photo or voice note (byte ranges supported; `ETag`, and the browser must ask before reusing its copy) |
| DELETE | `/api/schedules/{id}/captures/{captureId}` | site.capture; your own capture, or any with scheduler rights | Erases the files and the words; audited as `site.capture_deleted` |

### Program master schedule: changes (session only)

Reading a program accepts an API key (see the table above). Changing one needs a signed-in member with `schedule.write`; every change is audited (`program.*`).

| Method | Path | Body |
|---|---|---|
| POST | `/api/programs` | `{ name, scheduleIds? }`. With `scheduleIds` (any upload of each project) the master schedule is built from those schedules: its standard milestones are the ones the schedules share, each project is added, and every milestone that matches an activity by name is pointed at it. Without them it starts empty with a standard list |
| PATCH | `/api/programs/{id}` | `{ name?, milestones?: [{ key?, name, phase }] }`. Keys are kept when sent and made for new milestones |
| DELETE | `/api/programs/{id}` | The projects' schedules are untouched |
| POST | `/api/programs/{id}/projects` | `{ scheduleId, sector?, location?, contractor? }`. Any upload of the project; the program follows the project, so later uploads are read without anyone adding them. Milestones whose names match an activity of the newest upload are pointed at it (`mapped` in the answer says how many) |
| GET | `/api/programs/{id}/projects/{projectId}` | `{ suggestions }`: for unmapped milestones, the milestone activity of the newest upload with the closest name. Nothing is mapped until accepted |
| PATCH | `/api/programs/{id}/projects/{projectId}` | `{ sector?, location?, contractor?, mapping?: { [milestoneKey]: { code, use: 'start' \| 'finish' } \| null }, ownerForecasts?: { [milestoneKey]: { date, note? } \| null } }`. A mapping names the contractor activity a milestone reads; a date sent with it is ignored |
| DELETE | `/api/programs/{id}/projects/{projectId}` | Takes the project out of the program, with the items filed under it |
| GET | `/api/programs/{id}/projects/{projectId}/activities?q=` | Activities of the newest upload to choose from, milestones first |
| POST | `/api/programs/{id}/items` | `{ party, title, projectId?, milestoneKey?, needDate?, forecastDate?, actualDate?, note? }`: what a party other than the contractor owes |
| PATCH, DELETE | `/api/programs/{id}/items?itemId=` | Change or delete one item |

### Site plans (session only)

A drawing of each level, the rooms marked on it, and the points that place it on the ground.

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/api/schedules/{id}/site-plans` | read | The drawings (never their bytes), `canEdit`, and `imagery` (null when the aerial picture is off or the project is marked CUI or classified) |
| POST | `/api/schedules/{id}/site-plans` | schedule.write | Multipart: `level`, `image` (one JPEG, PNG or WebP, typed from its bytes). Audited as `site.plan_added` |
| PATCH | `/api/schedules/{id}/site-plans/{planId}` | schedule.write | `level`, `rooms` (`[{ name, x, y }]`, x and y as fractions of the sheet), `controls` (none, or two or three `{ x, y, lat, lng }`), `sort`. Points that cannot place a drawing are refused. Audited as `site.plan_updated` |
| DELETE | `/api/schedules/{id}/site-plans/{planId}` | schedule.write | Captures pinned on it keep their level and room. Audited as `site.plan_deleted` |
| GET | `/api/schedules/{id}/site-plans/{planId}/image` | read | The drawing |
| GET | `/api/schedules/{id}/site-plans/{planId}/codes` | read | A PDF of room codes to print: each opens a new capture with the level and room filled in. Audited as `site.room_codes_printed` |
| GET | `/api/site/tiles/{z}/{x}/{y}` | read | One square of the aerial picture, fetched by RunF9's server from the configured source and passed on only if it is a picture |

A capture takes `planId`, `planX`, `planY` (a pin on a drawing of the same project; dropped otherwise).

`POST /api/reports` returns the report as Markdown in `content` with a `seal`. Send both back, unchanged, to
`POST /api/schedules/{id}/report` with `format` `pdf`, `docx` or `md` (signed-in session) to get the file.
The Basis of Schedule of a plan is `GET /api/plans/{id}/export?format=bos-pdf`, `docx` or `md`.

`POST /api/ask` and `POST /api/reports` accept `useDocuments: true` (and `includeUnreviewed`) and
return a `documents` object: `mode` (`model`, `passages_only`, `withheld_restricted`, `no_match`),
`sources`, `cited`, `removedCitations` and `flagged`. Details: [privacy/PROJECT-DOCUMENTS.md](privacy/PROJECT-DOCUMENTS.md).

## Webhooks

- Add an HTTPS endpoint and pick the events you want (`GET /api/org/integrations` lists them).
- Endpoints that resolve to private or internal network addresses are refused.
- RunF9 `POST`s JSON within seconds of the event and does not follow redirects.
- After 20 consecutive failed deliveries the endpoint is disabled; re-enable it from the same screen.
- "Send test" sends a `webhook.test` event.
- For a project or plan marked CUI or classified, the event carries only the id: `detail` is `{ "withheld": "…" }`, without names or file names.

| Event | When |
|---|---|
| `plan.created` | A plan was created |
| `plan.generate` | A schedule was generated or regenerated |
| `plan.publish` | A plan was published as a baseline schedule |
| `plan.review` | An expert review was recorded |
| `plan.recovery` | A recovery option was applied |
| `plan.deleted` | A plan was deleted |
| `schedule.upload` | A schedule file was uploaded |
| `schedule.delete` | An uploaded schedule was deleted |
| `member.joined` | A member joined the organization |
| `member.removed` | A member was removed |

Payload:

```json
{ "id": "…", "event": "plan.publish", "occurredAt": "2026-10-04T08:00:00.000Z", "organizationId": "org_…",
  "data": { "targetType": "plan", "targetId": "…", "detail": { "plan": "Riverside MOB", "version": 7 }, "actor": "ana@firm.com" } }
```

Headers:
- `X-RunF9-Event`: the event name.
- `X-RunF9-Delivery`: a unique id; use it to ignore duplicates.
- `X-RunF9-Signature: t=<unix seconds>,v1=<hex>`.
- The same three values are also sent as `X-Planora-Event`, `X-Planora-Delivery` and `X-Planora-Signature` for receivers built before the rename.

### Verifying the signature

Recompute `HMAC-SHA256(secret, "<t>.<raw body>")` and compare it in constant time. Reject requests whose `t` is more than 5 minutes old.

```js
import crypto from 'node:crypto'
function verify(secret, rawBody, header) {
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) || []
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1))
}
```

The signing secret (`whsec_…`) is shown once when you add the endpoint.

## Operator settings (environment variables)

| Variable | Purpose |
|---|---|
| `RESEND_API_KEY` or `POSTMARK_TOKEN`, plus `EMAIL_FROM` | Turns on email: confirmation links for self sign-up and emailed invitations. Without them nothing is sent and email confirmation is not enforced |
| `APP_URL` | Public URL used in emailed links (defaults to the request's origin) |
| `RUNF9_ALERT_WEBHOOK_URL` | Slack/Teams incoming webhook for platform security alerts (lockouts, MFA disabled, ownership/SSO/role changes, organization exports, new API keys, failed audit verification) |
| `RUNF9_ALLOW_INSECURE_WEBHOOKS=1` | **Tests only.** Allows `http://` and local webhook targets |
| `RUNF9_EMAIL_OUTBOX=<dir>` | **Tests only.** Writes emails to a folder instead of sending them |
| `RUNF9_SIGNUP` | **Private beta: invite-only by default.** Sign-up needs an organization invitation or a beta invitation (SSO/SCIM into an organization still provisions members; the first account on an empty instance bootstraps), and signing in needs beta access. `RUNF9_SIGNUP=open` re-opens self sign-up and turns the sign-in gate off |
| `RUNF9_PLATFORM_ADMINS` | Comma-separated emails (case-insensitive) of platform operators: they always pass the beta gate and get **Beta access** (`/dashboard/platform`, `/api/platform/beta`) to invite new firms and revoke or restore a person's beta access. Everyone else gets 404 there |
| `RUNF9_SUPPORT_EMAIL` | Where Help and feedback messages are emailed (default: `EMAIL_REPLY_TO`, else support@hoshmand.ai). A self-hosted install emails feedback only when this is set; an air-gapped one never does. Messages are always listed under **Beta access** for platform operators |
| `RUNF9_ACCESS_REQUEST_EMAIL` | Where "Request access" links on the landing and sign-in pages send email. Without it the sign-in page hides the link and the landing page's "Request access" opens the sign-in page |

The other settings, including on-premises and air-gapped ones, are described in [operations/ON-PREM-INSTALL.md](operations/ON-PREM-INSTALL.md).
