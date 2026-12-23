# Where your data goes

One page per question a security reviewer asks: what leaves RunF9, to whom, and how to make sure
nothing leaves at all. It covers the three ways to run RunF9. Details: [DATA-MAP.md](DATA-MAP.md),
[SUBPROCESSORS.md](SUBPROCESSORS.md), [PROJECT-DOCUMENTS.md](PROJECT-DOCUMENTS.md),
[ON-PREM-INSTALL.md](../operations/ON-PREM-INSTALL.md).

## The three ways to run RunF9

| | **RunF9 cloud** (runf9.ai) | **Your cloud** (your AWS / Azure / Google account) | **Air-gapped** (your servers, no internet) |
|---|---|---|---|
| Where the database lives | Neon (managed Postgres, US) | Your managed Postgres, in your account | Your Postgres, on your network |
| Who runs the servers | Hoshmand AI (Vercel) | You (or Hoshmand AI under your account's access rules) | You |
| AI model | Anthropic Claude (or OpenAI) through RunF9's account, **only if your admin turns AI on** | Your model: Azure OpenAI, AWS Bedrock or Google Vertex in your account, or a self-hosted model | A model on your own hardware (Ollama, vLLM, llama.cpp, TGI), or none |
| Data that leaves your control | Everything you store is held by RunF9's providers ([SUBPROCESSORS.md](SUBPROCESSORS.md)) | None outside your cloud account | **None** (proved by the egress check below) |
| CUI / classified projects | Not allowed | Allowed if your account is authorized for it (e.g. GovCloud, Azure Government) | Allowed |

"Your cloud" is the container image and Compose/Postgres setup from [ON-PREM-INSTALL.md](../operations/ON-PREM-INSTALL.md)
run in your own account. See [DEPLOYMENT-OPTIONS.md](../strategy/DEPLOYMENT-OPTIONS.md) for the plan.

## Every path data can take out of RunF9

RunF9 opens a connection on its own in only these places. In an air-gapped install
(`RUNF9_AIRGAPPED=true`) each one is limited to hosts inside your network by one rule
(`src/lib/server/egress.ts`): loopback, private addresses, `*.internal` / `*.local` / `*.lan` names,
or hosts you list in `RUNF9_ALLOWED_HOSTS`. Anything else is refused **before** connecting.

| Path | What would be sent | RunF9 cloud | Air-gapped |
|---|---|---|---|
| AI answers, reports, interview suggestions | Relevant schedule content and, with "Use project documents", approved passages. Never CUI/classified projects, never flagged passages, never answers marked "Can't share" | To the cloud AI provider, only after your admin turns AI on | Only to your in-network model; a public model address is refused |
| AI page reading (scanned PDFs, drawing sheets) and AI drafts (TIA fragnet from a change document, interview answers from a document) | The pages of that one file (as page images inside a PDF) or its text, sent by the user who uploads it. Never CUI/classified projects with a cloud model, never documents with instruction-like text (for drafts), never without the uploader's AI permission | To the cloud AI provider (Anthropic or OpenAI only; other providers can't read pages, so scans are refused), only after your admin turns AI on | Only to your in-network model, if it reads files; otherwise scans are refused with the reason and drawings are read from their own text |
| Document search (keyword + construction vocabulary) | Nothing: runs inside Postgres | Inside the database | Inside the database |
| Document search (meaning-based) | Passages and the question, turned into vectors | **Not used** (no cloud embedding service is supported) | Only by an embedding model inside your network (`RUNF9_EMBEDDINGS_MODEL`); a public address is refused in every deployment |
| Cloud storage you connect (Organization > Cloud storage) | Original schedule and document files you choose to keep there; RunF9 lists and reads files you pick to import | Your own S3 bucket, Azure Blob container or Cloud Storage bucket, with the key or SAS token you gave, or after you sign in: Microsoft (login.microsoftonline.com) or Google (oauth2.googleapis.com) issue RunF9 a token for that storage only; for AWS, RunF9 asks AWS STS for one-hour credentials for the role you created (encrypted; disconnect wipes it) | Only storage inside your network (an S3-compatible store such as MinIO, or a host in `RUNF9_ALLOWED_HOSTS`); a public cloud address is refused |
| Project mailbox (Microsoft 365) | Nothing of yours: after an admin signs in, RunF9 asks Microsoft for the new messages of the one mail folder they named and copies them into the project. It never reads another folder and never sends, changes or deletes mail. CUI and classified projects have no mailbox | Microsoft (login.microsoftonline.com for the sign-in, graph.microsoft.com for the folder), only once an admin connects a mailbox | Refused, unless you list both hosts in `RUNF9_ALLOWED_HOSTS` |
| Email (confirmations, invitations, password reset) | Recipient address and the message | Resend (or Postmark) | Hosted email providers are refused even if a key is set. Nothing is emailed: invitation links are shown to the admin to pass on (no SMTP relay option yet) |
| Help and feedback | The member's message, name, email and organization, and the page and schedule name if they left the box ticked. For a project marked CUI or classified on any of its uploads, one that can no longer be checked, a page about many projects when one is marked, or a message that carries a marking: only a notice that there is something to read, with none of it | Resend (or Postmark), to the RunF9 support address | Nothing is emailed; the message stays in the database. A self-hosted install emails it only when its operator sets `RUNF9_SUPPORT_EMAIL` |
| Webhooks and security alerts (`RUNF9_ALERT_WEBHOOK_URL`) | Event name, ids and the plan/schedule fields of the event; ids only for a project or plan marked CUI or classified | Public HTTPS receivers you add (internal addresses are refused) | Only HTTPS receivers inside your network that you listed in `RUNF9_ALLOWED_HOSTS` |
| Single sign-on (OIDC) | Sign-in exchange with your identity provider | Your identity provider | Only an identity provider inside your network (e.g. AD FS, Keycloak) or listed in `RUNF9_ALLOWED_HOSTS` |
| Aerial picture under a site plan | The numbers of the map squares, which show roughly where a site is (see **Site plans** below). Never for a CUI or classified project | The U.S. Geological Survey's National Map, or the tile service the deployment names, when a member opens the picture | Always off |
| Backups | Encrypted database dump | Neon point-in-time recovery; optional encrypted copy in GitHub | Your backup target (`scripts/backup.mjs`) |

Not in the list because RunF9 never does them: analytics or tracking scripts, error reporting to a
third party, telemetry, font or script CDNs (fonts are bundled), or calling home for licensing. In
the browser, the Content-Security-Policy on every page (`next.config.js`) lets the page load scripts,
styles and fonts only from RunF9 itself and connect only back to RunF9 (`connect-src 'self'`).

**Site captures** (photos, voice notes and the phone's position) go from the member's phone to RunF9 and nowhere else. They are not sent to an AI model, a map service or a speech service: a voice note is stored as audio, and words are typed or dictated with the phone's own keyboard. The camera, microphone and location are used only when a member starts a capture, and a deployment can keep them blocked entirely (`RUNF9_SITE_CAPTURE=off`).

**Site plans** (a drawing of each level, its rooms, the points that place it on the ground) stay in RunF9. The **aerial picture** under a plan is the one thing on the Site map that comes from outside: RunF9's own server fetches each map square and passes it on, so the member's browser talks only to RunF9. The source (by default the U.S. Geological Survey's National Map) is sent the square's numbers and nothing else: no cookie, no address of the member, no project or organization name. Those numbers do show roughly where a site is, so the aerial picture is never offered on a project marked CUI or classified, is always off on an air-gapped deployment, and can be turned off everywhere with `RUNF9_SITE_IMAGERY=off`. `RUNF9_SITE_IMAGERY=https://…/{z}/{x}/{y}…` names another tile service (with `RUNF9_SITE_IMAGERY_ATTRIBUTION` for its credit line and `RUNF9_SITE_IMAGERY_MAX_ZOOM`). When a room code is in the frame of a site photo, the capture screen reads it from the photo on the phone itself and fills in the level and room; nothing is sent anywhere to do it. A room code printed from RunF9 holds a link to this RunF9 with the project, level and room name; opening it needs a sign-in.

## Proof: the no-egress check

`scripts/e2e-no-egress.mjs` runs on every change in CI. It:

1. starts a stand-in for your own model server on `127.0.0.1` (chat and embeddings);
2. starts RunF9 air-gapped with **a network guard preloaded into the server process**
   (`scripts/egress-guard.cjs`): every outbound TCP connection to a non-private address is refused and
   recorded. The guard has its own allow-list and does not trust RunF9's settings;
3. proves the guard works, both in a separate process and **inside the RunF9 server** (a deliberate
   connection to an allow-listed public host must be caught, and nothing else);
4. uses the product the way a customer would: sign-up and email confirmation, P6 upload and
   analysis, the interview, AI suggestions, CPM generation, XER/XML/PDF exports, document upload,
   approval, vocabulary and meaning-based search, Ask AI with and without documents, a QA/QC report,
   and an admin trying to add a public webhook and an internet identity provider;
5. fails unless **zero** outbound connections were attempted, and unless the AI features really
   reached the in-network model (so the run exercised them). With AI off (the default for a new
   organization) it also checks that nothing reaches even the in-network model.

What the guard does not cover, so the check does not claim it: DNS lookups (they go to your
resolver), and a forward proxy (an air-gapped network has none; the check removes proxy settings and
your network should block them). The guard trusts host names that look internal
(`*.internal`); your DNS must resolve them inside your network.

## The honest limits

- **RunF9 cloud cannot promise "nothing leaves"**: your data is stored by RunF9's providers. That
  promise needs "your cloud" or "air-gapped".
- **Models on your own hardware are weaker** than the largest cloud models and need a GPU server for
  good speed. Every scheduling feature works without any model.
- **Meaning-based search quality depends on your embedding model.** Keyword search with the
  construction vocabulary always runs, so search never depends on it.
