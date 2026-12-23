# Capacity envelope

Measured 10/04/2026 on a CI-class Linux container (Node.js 22). Budgets are enforced by `src/lib/planning/perf.test.ts` on every change.

| Workload | Measured | Budget (fails CI if exceeded) |
|---|---|---|
| CPM, 10,000 activities / 11,920 relationships | 0.10 s | 2 s |
| CPM, 50,000 activities / 59,600 relationships | 0.37 s | 8 s |
| CPM, 100,000 activities / 119,200 relationships | 0.88 s | 15 s |
| Monte Carlo risk analysis, ~100-activity plan, 1,000 iterations | 0.7 s | 20 s (unit test) |

## Whole requests

Measured 12/23/2026 over HTTP against a production build with PostgreSQL on the same machine: 4 cores shared with other work (load average about 10), so treat these as the slow end. Generated P6 files; "messy" has the successors of 30% of the activities removed. "Before" is the same test before the changes of 12/2026, where it was measured.

| Request | 1,000 activities | 5,000 | 5,000 messy | 15,000 | 15,000 messy | Before |
|---|---|---|---|---|---|---|
| File size, and what the browser sends | 0.3 MB, 0.03 MB | 3.4 MB, 0.28 MB | 3.3 MB, 0.27 MB | 10.3 MB, 0.82 MB | 10.1 MB, 0.77 MB | sent whole |
| Upload: read, calculate and save | 0.4 s | 1.4 s | 1.0 s | 2.8 s | 2.4 s | |
| Project header (`view=summary`) | 0.2 s, 15 KB | 0.4 s, 15 KB | 0.2 s, 16 KB | 0.6 s, 15 KB | 0.5 s, 16 KB | 8.2 MB at 5,000; 24.7 MB at 15,000 |
| Attention count (`brief?view=alerts`) | 0.2 s | 0.5 s | 0.4 s | 1.1 s | 0.9 s | the full brief |
| Daily brief | 0.5 s | 2.0 s | 2.3 s | 5.0 s | 4.3 s | 2.0 s, 10.6 s messy, 8.7 s at 15,000 |
| Logic suggestions | 0.2 s | 0.8 s | 1.0 s | 1.6 s | 2.2 s | 10.9 s at 5,000 messy |
| Everything the Overview asks for, at once | 0.8 s | 2.8 s | 2.3 s | 6.9 s | 5.3 s | about 20 s at 15,000 |
| Whole schedule (Gantt chart) | 0.1 s, 1.1 MB | 0.8 s, 5.4 MB | 0.3 s, 4.8 MB | 1.2 s, 16 MB | 0.8 s, 14 MB | 8.2 MB; 24.7 MB |

- The logic helper alone (`suggestLogic`), on the 5,000-activity messy file: 8.3 s before, 0.6 s now, with the same proposals (`src/lib/logic-assist/suggest.equality.test.ts`).
- Risk analysis of 5,000 activities takes about 10 s. It runs in slices of 50 ms, so an unrelated request sent meanwhile was answered in 0.3 s (6.2 s before). It is not faster, and two people asking for the same run share it.
- Reports and exports of 5,000 and 15,000 activities, same machine: PDF Gantt 3 s and 6 to 10 s; variance report 4 s and 13 to 22 s, its PDF 2 s and 5 s; Excel for import 5 s at 15,000 (39 s before); monthly package 14 s (before the change) and 33 s (51 s before). All are within the 300 s a function may run on the hosted site.
- Large answers (whole schedule, exports, comparison, edits, package) are sent as a stream (`src/lib/server/stream-response.ts`), because Vercel limits a response to 4.5 MB unless it is streamed. The Gantt chart asks for the packed form (`&compact=1`): 2.3 MB instead of 7.5 MB at 5,000 activities, 7 MB instead of 22.6 MB at 15,000. Not yet confirmed on a deployment: open a 15,000-activity file on a preview before advertising that size.
- The variance and QA/QC reports list at most 10,000 activities and say so.

**Supported limits:**
- Uploaded schedules: 25 MB everywhere (project documents: 15 MB self-hosted). On Vercel every request body is capped at 4.5 MB by the platform. The browser compresses text schedules (XER, P6 XML, MS Project XML, CSV) before sending them, about 12 times smaller, and the server unpacks at most 25 MB, so those reach the full limit. PDF, Excel, Word and PowerPoint files are already packed: on Vercel they stay limited to about 4.4 MB when uploaded from a computer. A file imported from connected cloud storage never passes through the request, so it gets the full limit there too (`src/lib/upload-limit.ts`, `src/lib/storage/upload-source.ts`).
- An upload is saved in one transaction: other readers see all of it or none. Uploads of one project are saved one after the other (a transaction-scoped advisory lock, so it works through a connection pooler). Uploads of one project that arrive together wait for each other, up to two minutes; past that the answer is 409 `series_busy` and nothing is stored.
- Schedules: up to 100,000 activities per schedule.
- Monte Carlo iterations: reduced automatically for large networks, with a minimum of 200.

The web tier is stateless: sessions, rate limits and locks live in PostgreSQL, so Vercel functions scale horizontally. Database connections: up to `PG_POOL_MAX` (default 10) per instance; use Neon's pooled connection string in production.
