# CUI and classified project data

_Last updated 10/06/2026._

RunF9's commercial cloud service (Vercel + Neon, optional cloud AI via Anthropic or OpenAI) is **not** authorized for Controlled Unclassified Information (CUI) or classified information. CUI belongs in an on-premises or air-gapped RunF9 deployment inside the customer's assessed boundary (see the NIST SP 800-171 section of [CONTROL-MATRIX.md](CONTROL-MATRIX.md), the requirement-by-requirement [NIST-800-171-MAPPING.md](NIST-800-171-MAPPING.md), and the install guide [../operations/ON-PREM-INSTALL.md](../operations/ON-PREM-INSTALL.md)).

## How a deployment is identified

| Setting | Deployment | CUI warning shown |
|---|---|---|
| `RUNF9_AIRGAPPED=true` | Air-gapped | No |
| `RUNF9_DEPLOYMENT=onprem` (also `on-prem`, `on-premises`, `self-hosted`) | On-premises | No |
| Neither (default, including the hosted service) | Commercial cloud | Yes |

Detection lives in `deploymentKind()` in `src/lib/llm/provider.ts`. The default is "commercial cloud", so an instance that is not configured explicitly warns rather than stays silent.

## What the commercial cloud does

1. **Warning.** Sign-up (`/auth`), Organization → Policies, `GET /api/auth` (`service.cuiWarning`), `GET /api/system` and every plan view (`llm.cuiWarning`) carry this notice: CUI must not be stored in the commercial cloud. Use an on-premises or air-gapped deployment for CUI and classified projects.
2. **Server-side AI guard.** The interview records `security.classification` as `unclassified`, `cui` or `classified`. A withheld answer is treated as `classified`. Before any model call, `chat()` in `src/lib/llm/provider.ts` (the single path for every model call) checks the classification of the project the request touches. If it is `cui` or `classified` and the model is outside the customer's network, the call is refused with `RestrictedDataError` before anything is sent. "Outside the network" means cloud mode (any provider: Anthropic or OpenAI), or an OpenAI-compatible `LLM_BASE_URL` on a host that isn't private or listed in `RUNF9_ALLOWED_HOSTS`. The refusal is recorded in the audit log as `ai.blocked_restricted_data`, with the purpose, classification, provider and model host but no content.
   - The project is resolved per request in `src/lib/server/classification.ts`. Routes under `/api/plans/{id}/…` resolve it from the plan. Routes under `/api/schedules/{id}/…` and `POST /api/ask` / `POST /api/reports` (which take `scheduleId`) resolve it from the whole project: the most restrictive marking of any upload of the project in the same workspace (set on upload or with `PATCH /api/schedules { classification }`, audited as `schedule.classification`) and of the plan a schedule was published from. A plan also takes the marking of a schedule published from it.
   - If the lookup itself fails, the project is treated as classified (fail closed).
   - Results: AI follow-up questions return an error that explains the refusal. Ask AI and reports fall back to the deterministic readout. Schedule generation, CPM, quality checks, risk analysis and exports never use a model and keep working.
3. **A marking follows the project.** An update uploaded without a marking takes its project's: the upload result says so, and the audit record carries `classificationFrom: project`. Only an organization admin can choose a lower marking, on upload or later, and the project stays controlled while any of its uploads is. Reports, comparisons, the windows analysis, earned value, time impact and the emailed brief go by the project's marking; an export that holds one upload's own data goes by that upload's. Webhook events about a marked project carry its id and no names. A master schedule with a marked project is not offered as CSV.
4. **Export markings.** Every export of a CUI or classified plan or upload carries the banner (`CUI` / `CLASSIFIED`) and the designation indicator (controlled by, category, dissemination, POC) where a reader sees it (`src/lib/export/markings.ts`): PDF and report text at the top and bottom with the designation on the first page; Excel in the first rows of every sheet and the print header/footer; MS Project XML in the Title, Subject and project summary task notes; P6 XER as a project notebook topic (the P6 project name is not prefixed). CSV cannot carry markings, so CSV exports of CUI data are refused (`409 cui_csv_excluded`). The export audit record names the marking and the file's SHA-256.
5. **Classified data is refused on the commercial cloud.** On the commercial cloud deployment (`deploymentKind()` = `commercial_cloud`), an upload marked `classified`, `PATCH /api/schedules { classification: 'classified' }` and a plan answer `security.classification = classified` are refused with `409 classified_on_commercial_cloud` before anything is stored, and the refusal is audited (`schedule.upload_refused`, `schedule.classification_refused`, `plan.classification_refused`). A schedule or plan already marked classified is not processed (every view, analysis and export returns the same 409; it can still be deleted, and a schedule marked by mistake can be re-marked). The message points to the on-premises / air-gapped package ([../operations/ON-PREM-INSTALL.md](../operations/ON-PREM-INSTALL.md)). On-prem and air-gapped deployments accept classified data (`src/lib/server/classification.ts`).
6. **Project documents.** Contracts and specifications attached to a project inherit its classification at upload. With "Use project documents", if the project or any retrieved document is CUI or classified and the model is outside the customer's network, no passage is sent: the user gets the matching passages with citations and no generated text, recorded in `retrieval_log` as `withheld_restricted`. Classified documents are refused on the commercial cloud. See [../privacy/PROJECT-DOCUMENTS.md](../privacy/PROJECT-DOCUMENTS.md).
7. **Organizations can switch AI off entirely.** New organizations start with AI off (see [SUBPROCESSORS.md](../privacy/SUBPROCESSORS.md)).

## Limits

- The guard covers model calls. It does not stop a user from **typing** CUI into the commercial cloud: the interview stores the answers they enter. The warning and the contract terms are the control for storage. Use an on-prem deployment for CUI.
- Uploaded schedules (XER/XML/Excel) are covered by the AI guard only when they are marked CUI or classified (on upload or afterwards). An organization that handles CUI must still not upload such schedules to the cloud service, and should keep AI off.
- On an on-premises deployment that is not air-gapped, the guard still blocks the cloud model and public endpoints for CUI and classified projects. Only a private, on-prem model can receive them.
