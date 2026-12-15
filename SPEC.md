# Job Automation Agent: Full Build Spec (v3.1 — Production Hardened)

Free-of-cost, semi-automatic job agent. It finds jobs, scores them, tailors your resume per job, drafts the email, alerts you on Telegram, reacts **instantly** to your button taps, and tracks everything in Notion.

**What changed from v2**

- **Night quiet hours (21:00–06:00 IST):** Scheduled runs happen 5 times/day during daytime IST (`06:00, 10:00, 14:00, 18:00, 21:00 IST`), saving ~38% of GitHub Actions minutes.
- **Atomic webhook locks:** Optional Upstash Redis (free tier) `SET NX EX` per-`update_id` and per-`send` locks prevent race conditions on simultaneous Telegram requests.
- **Email send reconciliation:** `Send Uncertain` status + `X-Job-Agent-Id` header + Gmail `in:sent` check prevents duplicate emails after network/Vercel timeouts.
- **Cross-source deduplication:** 2-step lookup matching canonical URLs and normalized `company + title` within a rolling 90-day window.
- **Tectonic caching & tailor cap:** Both workflows cache Tectonic's binary and TeX package cache (`~/.cache/Tectonic`), and `MAX_TAILOR_PER_RUN` prevents Gemini rate-limit spikes.
- **Webhook & LaTeX resilience:** `Cancel` button + length/command guard on `waiting_jd`, 0-job Gmail parser alerts, and Unicode-to-ASCII sanitization before LaTeX escaping.

---

## 0. How to use this in Antigravity

1. Create an empty folder `job-agent`, open it in Antigravity, save this file as `SPEC.md`.
2. Work **one phase at a time**. Prompt: *"Read SPEC.md. Implement Phase N only. Follow its Done-when checks. Do not touch other phases."*
3. After each phase, run the Done-when checks yourself before moving on.
4. Never paste real keys into chat. Keys live in `.env` locally, in GitHub Secrets for Actions, and in Vercel Environment Variables for the webhook.

---

## 1. Goal and rules

**What it does**

- Finds jobs from Gmail alert emails (Naukri, LinkedIn), Adzuna and Jooble.
- Scores each job 0-100 against your profile using Gemini.
- Builds a tailored one-page resume PDF per good job.
- Drafts a cover email.
- Sends a Telegram card with buttons; taps are handled instantly.
- Sends the email on your tap, tracks replies, and logs everything in Notion.

**Hard rules**

- No bots that log in to or scrape LinkedIn or Naukri. Portal applications are done by you, using the ready PDF.
- No WhatsApp. Telegram only.
- You approve every send. Nothing is mailed without your tap.
- Resume tailoring may only use: your **Core** skills, your **Learning** skills (shown honestly, section 7), and your real bullets. It never adds projects, experience, numbers, companies, dates or education.
- Everything stays on free tiers.

---

## 2. Architecture

```text
GitHub Actions (scheduled.yml)
  ├─ Read Gmail job alerts, query Adzuna and Jooble
  ├─ Normalize and deduplicate jobs
  ├─ Filter and score with Gemini
  ├─ Build a tailored PDF when a JD is available (Tectonic)
  ├─ Save jobs and state in Notion
  ├─ Send Telegram approval cards
  └─ Reconcile email sends, track replies and send summaries

Telegram bot
  └─ Button taps / pasted job descriptions
       └─ Vercel /api/telegram webhook
            ├─ Verify Telegram secret and allowed chat
            ├─ Acquire Upstash atomic locks
            ├─ Update Notion / send approved Gmail messages
            └─ Dispatch tailor.yml on GitHub Actions when PDF work is needed

GitHub Actions (tailor.yml)
  └─ Build PDF, send it to Telegram, save Telegram file_id in Notion
```

**Why this split**

- The webhook handles lightweight actions quickly; it must not compile LaTeX.
- GitHub Actions performs scheduled work and PDF compilation.
- Telegram stores the generated PDF. Its `file_id` is saved in Notion and later used as the Gmail attachment source.
- Upstash Redis provides atomic locks for duplicate Telegram updates and concurrent Send taps. Notion remains the durable application state store.

---

## 3. Tech stack

| Part | Choice |
|---|---|
| Language | Node.js 20 + TypeScript |
| Scheduler and PDF builds | GitHub Actions (private repository) |
| Instant button handling | Vercel serverless function (Hobby tier) |
| Atomic webhook locks | Upstash Redis REST API |
| Job sources | Gmail alerts, Adzuna API, Jooble API |
| AI | Gemini API (model configured through `GEMINI_MODEL`) |
| Resume | LaTeX template compiled with Tectonic in Actions |
| Alerts and approvals | Telegram Bot API webhook |
| Tracker | Notion API |
| Email | Gmail API (`gmail.readonly`, `gmail.send`) |

Libraries: `@notionhq/client`, `googleapis`, `@google/generative-ai`, `zod`, `cheerio`, `dotenv`, `vitest`, and `@vercel/node`. Upstash can be called through its REST API with `fetch`; no SDK is required.

---

## 4. Folder structure

```text
job-agent/
├── SPEC.md
├── README.md
├── .env.example
├── .gitignore
├── package.json
├── package-lock.json
├── tsconfig.json
├── vercel.json
├── api/
│   └── telegram.ts
├── data/
│   ├── master_profile.json
│   ├── resume_template.tex
│   └── search_config.json
├── src/
│   ├── index.ts
│   ├── tailorRun.ts
│   ├── config.ts
│   ├── types.ts
│   ├── locks/redisLock.ts
│   ├── notion/{client,jobsRepo,stateRepo}.ts
│   ├── telegram/{bot,cards,handlers}.ts
│   ├── github/dispatch.ts
│   ├── sources/{gmailAlerts,adzuna,jooble,normalize}.ts
│   ├── ai/{gemini,score,tailor,emailDraft,prompts}.ts
│   ├── resume/{render,compile,validate}.ts
│   ├── mail/{send,reconcile,replies}.ts
│   └── jobs/{pipeline,summary,backfill}.ts
├── .github/workflows/
│   ├── scheduled.yml
│   └── tailor.yml
└── tests/
```

---

## 5. Accounts and keys checklist (all free)

Do these in **Phase 0**.

1. **GitHub:** private repo `job-agent`.
2. **Telegram:** @BotFather, `/newbot`, save the token. Message your bot once, then read your chat ID from `https://api.telegram.org/bot<TOKEN>/getUpdates` (do this **before** setting the webhook).
3. **Notion:**
   - Create an internal integration at notion.so/my-integrations, copy the token.
   - Create a page "Job Tracker" with a Jobs database and a State database (schemas in section 6).
   - Share both with the integration (Connections menu).
   - Copy both database IDs.
4. **Google Cloud (Gmail API):**
   - Create a project and enable Gmail API.
   - Create an OAuth client (Desktop app); add yourself as a test user.
   - Scopes: `gmail.readonly`, `gmail.send`.
   - Run a one-time local script to get a **refresh token**.
   - Publish the consent screen to "In production" so the refresh token does not expire every 7 days. For personal use, you do not need full Google app verification—just click through "Advanced -> Go to app (unsafe)" once during the OAuth flow.
5. **Gemini:** free API key from Google AI Studio.
6. **Adzuna:** `app_id` and `app_key` at developer.adzuna.com.
7. **Jooble:** free API key at jooble.org/api/about.
8. **Vercel:** free Hobby account, connected to the GitHub repo.
9. **Upstash Redis (free tier):** create one small Redis DB at console.upstash.com and copy `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (Vercel env vars).
10. **GitHub token for dispatch:** fine-grained personal access token, only for this repo, permission **Actions: Read and write**. It goes into Vercel env vars only.
11. **Job alerts:** create Naukri and LinkedIn alerts for your roles and locations, sent to Gmail. Create the Gmail label `job-alerts` with a filter for those senders.

---

## 6. Environment variables and Notion schemas

### `.env.example`

```dotenv
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
TELEGRAM_WEBHOOK_SECRET=
NOTION_TOKEN=
NOTION_JOBS_DB_ID=
NOTION_STATE_DB_ID=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REFRESH_TOKEN=
GEMINI_API_KEY=
GEMINI_MODEL=
ADZUNA_APP_ID=
ADZUNA_APP_KEY=
JOOBLE_API_KEY=
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
GITHUB_DISPATCH_TOKEN=
GITHUB_REPO=owner/job-agent
MIN_SCORE=70
MAX_LEARNING_SKILLS=3
MAX_TAILOR_PER_RUN=8
DAILY_SEND_CAP=15
DEDUPE_WINDOW_DAYS=90
TIMEZONE=Asia/Kolkata
DRY_RUN=true
```

`UPSTASH_REDIS_*`, `GITHUB_DISPATCH_TOKEN`, and `GITHUB_REPO` are required by the deployed webhook. Keep them in Vercel environment variables; do not expose them to the scheduled workflow unless that workflow actually needs them. `DRY_RUN=true` prevents real email delivery.

### Job object (`types.ts`)

```ts
type JobSource = 'naukri' | 'linkedin' | 'adzuna' | 'jooble';
type JobStatus =
  | 'New' | 'Notified' | 'Sending' | 'Send Uncertain'
  | 'Applied (Email)' | 'Applied (Portal)' | 'Skipped'
  | 'Replied' | 'Interview' | 'Offer' | 'Rejected' | 'No Response';

interface Job {
  id: string;                 // stable hash of normalized company + title
  shortId: string;            // compact unique identifier for Telegram callbacks
  canonicalUrl: string;       // URL after safe tracking-parameter removal
  title: string;
  company: string;
  location: string;
  source: JobSource;
  url: string;
  description: string | null;
  recruiterEmail: string | null;
  score: number | null;
  scoreReason: string | null;
  status: JobStatus;
  sendAttemptedAt: string | null;
  learningUsed: string[];
  resumeFileId: string | null;
  resumeFileName: string | null;
  emailSubject: string | null;
  emailBody: string | null;
  notionPageId: string | null;
}
```

### Status flow

```text
New -> Notified -> Sending -> Applied (Email)
New -> Notified -> Sending -> Send Uncertain -> Applied (Email)  [found in Gmail Sent]
New -> Notified -> Sending -> Send Uncertain -> Notified       [confirmed not sent]
New -> Notified -> Applied (Portal)
New / Notified -> Skipped
Applied -> Replied -> Interview -> Offer
Applied -> Rejected
Applied -> No Response [after 14 days without a reply]
```

`Sending` is written while holding the atomic send lock, before any external send operation. Never blindly reset `Send Uncertain` to `Notified`; reconcile it against Gmail first.

### Notion Jobs database

| Property | Type |
|---|---|
| Job Title | Title |
| Company | Text |
| Location | Text |
| Source | Select |
| Link | URL (stores `canonicalUrl`) |
| Match Score | Number |
| Score Reason | Text |
| Status | Select (values above) |
| Applied Date | Date |
| Follow-up Date | Date |
| Send Attempted At | Date |
| Recruiter Email | Email |
| Resume File Name | Text |
| Resume File ID | Text (Telegram file_id) |
| Learning Skills Used | Text |
| Email Subject | Text |
| Email Body | Text (under 2000 chars) |
| Job ID | Text (full normalized company+title hash) |
| Short ID | Text |
| Notes | Text |

A pasted JD is stored in the **page body** of the job row (split into blocks under 2000 chars each).

### Notion State database

Columns `Key` (title) and `Value` (text). Keys: `last_update_id` (fallback if Redis is absent), `waiting_jd` (value = shortId or empty), `last_summary_date`, `processed_gmail_ids`, `sends_today` (date + count).

---

## 7. Resume rules: Core skills and Learning skills

### `data/master_profile.json` (you write it by hand)

```json
{
  "name": "Arbaaz",
  "contact": { "email": "", "phone": "", "location": "Chennai", "links": [] },
  "summaries": [
    { "id": "sum_mobile", "text": "..." },
    { "id": "sum_fullstack", "text": "..." }
  ],
  "skills": {
    "core": ["Flutter", "Dart", "React.js", "Node.js", "Express.js", "MongoDB", "TypeScript", "Firebase", "REST APIs"],
    "learning": [
      { "name": "Docker", "label": "Familiar with" },
      { "name": "Redis", "label": "Learning" }
    ]
  },
  "experience": [
    {
      "company": "", "role": "", "dates": "",
      "bullets": [ { "id": "exp1_b1", "text": "...", "tags": ["flutter", "firebase"] } ]
    }
  ],
  "projects": [
    { "id": "proj1", "name": "", "bullets": [ { "id": "proj1_b1", "text": "...", "tags": [] } ] }
  ],
  "education": []
}
```

**Core** = skills you have really used. **Learning** = tools you are willing to pick up fast. You choose both lists. The AI never edits them.

### What tailoring may do

| Allowed | Not allowed |
|---|---|
| Choose and reorder summary, skills, bullets, projects | Add any project or experience that is not in the profile |
| Reword a bullet using JD keywords with the same facts | Add or change numbers, dates, companies, titles, education |
| Show up to `MAX_LEARNING_SKILLS` skills from the Learning list that the JD asks for | Add any skill outside Core and Learning |
| Show Learning skills in a separate line, labelled honestly | Put a Learning skill in the Core skills line or inside experience bullets |

Resume layout: a **Skills** line (Core only) and a separate **Currently learning / Familiar with** line (Learning only, hidden when empty).

### Anti-fabrication validator (`resume/validate.ts`)

1. Every bullet id exists in the master profile.
2. Every skill in the Core line is in `skills.core`.
3. Every skill in the Learning line is in `skills.learning`, and the count is at most `MAX_LEARNING_SKILLS`.
4. A reworded bullet contains no digit sequence that is absent from the original bullet, and no skill name outside Core and Learning.
5. The PDF is exactly one page; if longer, drop the lowest-priority bullet and recompile (cap at 3 retries to protect Actions minutes).
6. On failure: retry once, then fall back to the master resume with no learning skills.

### Telegram control over Learning skills

When a Learning skill was used, the card says, for example: *"Learning skills added: Docker, Redis"*, with a button **Remove learning skills**. Tapping it triggers `tailor.yml` in `no_learning` mode, which rebuilds the PDF, sends the new one, and updates the Resume File ID in Notion. The Send button always uses the latest PDF.

Reminder to yourself: only keep a skill in Learning if you can spend a few hours on it before an interview.

---

## Project handoff status (15 December 2026)

The repository has been cloned locally and the credential-collection/setup work has been completed for Telegram, Notion, Gmail OAuth, Gemini, Adzuna, Jooble, Vercel, Upstash Redis, and GitHub Actions dispatch. Treat credentials as configured only after they are placed in the correct secret stores and each integration passes its test. Never paste token values into chat, source files, commits, logs, or screenshots.

**Important:** the presence of a key does not prove that an integration works. Before building the full pipeline, run a small connectivity test for each service and record the result without printing secret values. Telegram `getUpdates` is only for initial chat-ID discovery; once the webhook is registered, do not use polling (`getUpdates`) again.

---

## 8. Phases

### Phase 0: Accounts and repo setup

**Tasks**

1. Complete section 5.
2. Create the repo, `.gitignore` (`.env`, `node_modules`, `out/`, `*.pdf`, `token.json`).
3. Add every needed variable to GitHub Secrets (Actions). Vercel variables come in Phase 7.

**Done when:** all keys exist, both Notion databases are shared with the integration, and your bot answers `getUpdates` once.

**Antigravity prompt:** none, this phase is manual.

---

### Phase 1: Skeleton, config and Notion

**Tasks**

1. `npm init`, install dependencies, set up TypeScript, ESLint, vitest.
2. `config.ts`: load env, validate with zod, fail fast with clear messages. Webhook-only variables (including Upstash) are optional in the Actions run, and Actions-only variables are optional in Vercel.
3. `types.ts` with Job and Status (including `Send Uncertain` and `sendAttemptedAt`).
4. `notion/jobsRepo.ts`: `createJob`, `updateJob`, `findDuplicateJob(canonicalUrl, jobId, windowDays)`, `findByShortId`, `listByStatus`, `saveJdToPageBody`, `readJdFromPageBody`. Truncate text fields safely under Notion's 2000-char limit.
5. `notion/stateRepo.ts`: `getState`, `setState`.
6. `index.ts` creates one test job, reads it back, then deletes or archives it.

**Done when:** running twice never duplicates a row, and a short ID lookup returns the right row.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 1 only: skeleton, config validation, Notion repositories including JD page-body storage, 2000-char safety truncation, and rolling-window duplicate lookup, plus the test run. Respect DRY_RUN. Add vitest tests for dedupe and short ID lookup.

---

### Phase 2: Telegram core and job cards

**Tasks**

1. `telegram/bot.ts`: `sendMessage`, `sendDocument` (returns the Telegram `file_id`), `editMessageText`, `answerCallbackQuery`, `getFile` plus `downloadFile`.
2. `telegram/cards.ts`: build the job card text and inline buttons.
3. Callback data format: `action:shortId` (max 64 bytes). Actions: `send`, `skip`, `applied`, `tailor`, `nolearn`, `cancel_jd`.
4. Button visibility rules:
   - **Send:** only if a recruiter email and a PDF exist.
   - **Tailor:** only if there is no JD yet.
   - **Remove learning skills:** only if learning skills were used.
   - **Applied** and **Skip:** always.
5. Allow-list: ignore every update that is not from `TELEGRAM_CHAT_ID`.

**Done when:** a test card with the right buttons for each case appears in Telegram.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 2 only: Telegram client functions, card builder with the button visibility rules, callback data encoding, and chat ID allow-list. No webhook yet.

---

### Phase 3: Job sources, parsing and dedupe

**Tasks**

1. `gmailAlerts.ts`:
   - Read unread mail with label `job-alerts`.
   - Parse HTML with cheerio to get title, company, location and link per job.
   - If an unread `job-alerts` email yields `0` parsed jobs, log a warning and send a short Telegram alert so silent HTML template changes are caught early.
   - Remember processed message IDs in the State DB.
   - Alert emails usually have no full JD, so `description = null`.
2. `adzuna.ts` and `jooble.ts`: search using `search_config.json` (for example Flutter, React, Node.js, Full Stack; Chennai, Dubai, remote). These return descriptions.
3. `normalize.ts`:
   - Common Job shape.
   - Strip only known tracking params (`utm_*`, `trk`, `refId`, `trackingId`, `fbclid`, `gclid`) to build `canonicalUrl`, keeping job-ID query params (e.g. `?jobId=...`).
   - Normalize company (strip legal suffixes like `Pvt Ltd`, `Inc`, `LLC`, punctuation, extra spaces) and title to compute `id = sha1(normCompany + "|" + normTitle)`.
   - Extract a recruiter email by regex.
4. `pipeline.ts`: fetch all sources, drop jobs matching `findDuplicateJob(canonicalUrl, id, DEDUPE_WINDOW_DAYS)` in Notion (rolling 90-day window).
5. A failing source logs an error and never stops the others.

**Done when:** one run returns new jobs from Gmail and at least one API, a second run returns none (even across different sources with different location formatting), and a broken source doesn't crash the run.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 3 only: Gmail alert parsing with 0-job parser warning, Adzuna and Jooble clients, canonical URL cleaning, normalized company+title hashing, 2-step rolling-window dedupe against Notion, and per-source error isolation. Use saved sample alert HTML in tests/fixtures.

---

### Phase 4: Scoring with Gemini

**Tasks**

1. `ai/gemini.ts`: timeout, retry with backoff on 429 and 5xx, strict JSON parsing with zod.
2. `ai/score.ts`: send job fields and a compact version of the profile. Expect `{ score, reason, missingSkills }`.
3. Pre-filter by `search_config.json` before any AI call: wrong location, excluded words (intern, sales, unpaid), scam flags (asks for fees, WhatsApp-only contact, free-mail company address).
4. Batch several jobs per call and cap jobs per run (for example 40) to stay inside free limits.
5. Jobs without a description are scored from title, company and location, and `scoreReason` says "title-only score".
6. Save score and reason to Notion. Below `MIN_SCORE` means status `Skipped` with the reason.

**Done when:** 10 sample jobs get sensible scores, bad AI output is retried then safely skipped, and the cap is never exceeded.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 4 only: Gemini wrapper, pre-filter and scam rules, batch scoring with a per-run cap, saving scores to Notion. Mock Gemini in tests.

---

### Phase 5: Resume tailoring and PDF

**Tasks**

1. Fill `master_profile.json` and `resume_template.tex` (placeholders `{{SUMMARY}}`, `{{SKILLS}}`, `{{LEARNING}}`, `{{EXPERIENCE}}`, `{{PROJECTS}}`).
2. `ai/tailor.ts`: input = JD + master profile + `MAX_LEARNING_SKILLS`. Output JSON: `summaryId`, `coreSkillsOrder`, `learningSkills`, `bullets` (ids in order, optional reworded text), `projectIds`, `keywordsMatched`.
3. `resume/validate.ts`: all rules in section 7.
4. `resume/render.ts`: sanitize Unicode punctuation (`“”` -> `"`, `‘’` -> `'`, `—`/`–` -> `--`, strip emojis/non-printable chars), then escape LaTeX special characters (`& % $ # _ { } ~ ^ \`), fill the template, hide the Learning line when empty.
5. `resume/compile.ts`: Tectonic compile, file name `Arbaaz_<Company>_<YYYY-MM-DD>.pdf`.
6. `tailorRun.ts` (entry for `tailor.yml`), input: `shortId` and `mode` (`tailor` or `no_learning`):
   - Load the job and its JD (from the description or from the Notion page body).
   - Build the PDF, send it to Telegram, save `resumeFileId`, file name and learning skills used.
   - Draft the email (Phase 6 function), save subject and body.
   - Send or refresh the job card with the right buttons.
   - On any failure, send a short Telegram message with the reason.

**Done when:** a sample JD produces a one-page PDF, only profile facts and approved Learning skills appear, `no_learning` mode rebuilds without them, smart quotes/em-dashes compile cleanly, and a deliberately broken AI response falls back to the master resume.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 5 only: tailoring prompt and schema with Core and Learning rules, validator, Unicode sanitization + LaTeX rendering with a separate learning line, Tectonic compile, and tailorRun.ts supporting tailor and no_learning modes. Add validator and escaping tests.

---

### Phase 6: Notify pipeline and email draft

**Tasks**

1. In `pipeline.ts`, for every job scoring at least `MIN_SCORE`:
   - Create or update the Notion row, status `Notified`.
   - If a JD exists and `MAX_TAILOR_PER_RUN` is not yet reached: run the tailoring (Phase 5 code), draft the email, send the PDF and card.
   - If no JD exists (or `MAX_TAILOR_PER_RUN` was reached): send a card with the **Tailor** button (plus Applied, Skip) so you can trigger tailoring on demand without blowing Gemini/Actions limits.
2. `ai/emailDraft.ts`: under 150 words, plain and human, mentions the role and two real strengths, resume attached, no leftover placeholders. Save subject and body in Notion.
3. Include the email draft text in the card so you can read it before tapping Send.

**Done when:** a scheduled-style run produces cards with PDF and draft for jobs with a JD (up to `MAX_TAILOR_PER_RUN`), and Tailor-only cards for jobs without one.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 6 only: pipeline notification flow with MAX_TAILOR_PER_RUN cap, tailoring for jobs that have a JD, Tailor-only cards for the rest, email draft generation and saving to Notion.

---

### Phase 7: Instant webhook (Vercel) + Atomic locks + Send reconciliation

**Tasks**

1. `locks/redisLock.ts`:
   - `acquireLock(key, ttlSeconds)` using Upstash Redis REST `SET key 1 NX EX ttlSeconds`.
   - Used for `tg:update:<update_id>` (TTL 300s) and `job:send:<shortId>` (TTL 120s).
   - If Upstash env vars are missing (local tests), fall back cleanly with a warning.
2. `mail/send.ts` & `mail/reconcile.ts`:
   - Include deterministic header `X-Job-Agent-Id: <shortId>` in outgoing Gmail raw MIME message.
   - `reconcileUncertainSend(job)`: queries Gmail `in:sent` for `X-Job-Agent-Id` / recipient + subject after `sendAttemptedAt`. Returns `'sent' | 'not_sent'`.
3. `api/telegram.ts` (Vercel function):
   - Verify the header `X-Telegram-Bot-Api-Secret-Token` equals `TELEGRAM_WEBHOOK_SECRET`; otherwise return 401.
   - Ignore anything not from `TELEGRAM_CHAT_ID`.
   - Acquire atomic lock `tg:update:<update_id>`. If not acquired (duplicate/concurrent delivery), return `200` immediately.
   - Call `answerCallbackQuery` early so the button spinner stops.
   - Route to `telegram/handlers.ts`, then return 200 quickly.
4. `handlers.ts` actions:
   - **skip:** status `Skipped`, edit the card.
   - **applied:** status `Applied (Portal)`, Applied Date today, Follow-up Date +7 days.
   - **send:**
     1. Acquire atomic lock `job:send:<shortId>`. If locked, exit quietly.
     2. If status is `Send Uncertain`, run `reconcileUncertainSend(job)` first: if `'sent'`, promote to `Applied (Email)` and notify; if `'not_sent'`, allow send to proceed.
     3. Check status is `Notified` and `DAILY_SEND_CAP` is not reached; set status `Sending` and `sendAttemptedAt = now`.
     4. Download the PDF with the saved `resumeFileId`. If download or pre-send validation fails, reset status to `Notified` and report error.
     5. In `DRY_RUN`, message "would have sent" and reset status to `Notified`.
     6. Send via Gmail (`mail/send.ts`).
     7. On confirmed 2xx response: set status `Applied (Email)`, dates set, increment `sends_today`, confirm on Telegram.
     8. On timeout / 5xx / uncertain network error: set status `Send Uncertain` (do **not** reset to `Notified`) and ping Telegram that reconciliation will verify before any retry.
   - **tailor:** save `waiting_jd = shortId` in State, ask you to paste the JD, and attach a **Cancel** button (`cancel_jd:<shortId>`).
   - **cancel_jd:** clear `waiting_jd` in State and confirm cancellation.
   - **plain text message:** if `waiting_jd` is set:
     - If text starts with `/` or is under 100 characters, do **not** save it as a JD; ask the user to paste the full JD or tap Cancel.
     - Otherwise store the text in the job's page body, clear `waiting_jd`, and trigger `tailor.yml` (mode `tailor`). Reply "Building your resume, about 1-2 minutes".
   - **nolearn:** trigger `tailor.yml` with mode `no_learning`.
5. `github/dispatch.ts`: POST to `https://api.github.com/repos/<repo>/actions/workflows/tailor.yml/dispatches` with `ref` and `inputs` (`shortId`, `mode`), using `GITHUB_DISPATCH_TOKEN`.
6. `vercel.json`: set function max duration to the highest free-tier allowed; keep handlers fast anyway.
7. Add Vercel environment variables (all webhook-needed ones from section 6).
8. Register the webhook once:

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d "url=https://<your-app>.vercel.app/api/telegram" \
  -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>" \
  -d 'allowed_updates=["message","callback_query"]'
```

9. After this, **never use `getUpdates`**; Telegram does not allow polling together with a webhook.

**Done when:**

- Simultaneous duplicate webhook calls only execute once (atomic `tg:update` lock).
- Double-tapping Send mails the PDF at most once, and uncertain timeouts reconcile against Gmail `in:sent` before allowing retry.
- Tailor -> Cancel clears state; Tailor -> short text is safely ignored; Tailor -> pasted JD produces a PDF on Telegram within a couple of minutes.
- A request with a wrong secret returns 401 and does nothing.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 7 only: Upstash atomic locks, Gmail X-Job-Agent-Id + in:sent reconciliation, the Vercel webhook with secret/chat checks, all handlers in section 8 Phase 7, GitHub dispatch helper, and setWebhook instructions in README. Never compile LaTeX in the webhook.

---

### Phase 8: Reply tracking, follow-ups and daily summary

**Tasks**

1. In `scheduled.yml`, first reconcile any jobs stuck in `Send Uncertain` or stale `Sending` (>5 min old) using `reconcileUncertainSend(job)`.
2. `mail/replies.ts`: for `Applied (Email)` jobs, look for replies in the sent thread; for other applied jobs, search the inbox by company name.
3. Classify with keywords or Gemini: `Replied`, `Interview` (interview, schedule, call, assessment), `Rejected` (regret, unfortunately, not moving forward). Update Notion and ping Telegram with subject and a Gmail link.
4. `No Response` after 14 days without a reply.
5. Follow-up reminder on the Follow-up Date.
6. `summary.ts`: once a day (first run after 06:00 IST, tracked by `last_summary_date`). Content: new jobs, jobs waiting for your action, applied yesterday, replies, interviews, follow-ups due.

**Done when:** a stale `Send Uncertain` job reconciles properly, a test reply moves a row to Replied and pings you, and the summary arrives once per day.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 8 only: Send Uncertain reconciliation in scheduled runs, reply detection, classification, no-response rule, follow-up reminders, and the daily summary with state tracking.

---

### Phase 9: Past applications import

**Tasks**

1. `npm run backfill`: search Gmail for the last 90 days of confirmation mails ("application submitted", "thank you for applying", "your application was sent"), extract company, role and date, create rows as `Applied (Portal)` with the mail date.
2. `npm run import-csv file.csv` with columns `title,company,location,link,date,status` for applications without an email.
3. Dedupe against existing rows using the same 2-step `findDuplicateJob` logic.
4. Print a report: imported, skipped duplicates, unparsed mails (listed for manual check).

**Done when:** your past applications show in Notion without duplicates, and running it twice changes nothing.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 9 only: Gmail confirmation backfill, CSV import, dedupe, and the final report.

---

### Phase 10: Scheduling, hardening and launch

**Tasks**

1. Create `.github/workflows/scheduled.yml`:

```yaml
name: scheduled

on:
  schedule:
    # 06:00, 10:00, 14:00, 18:00 and 21:00 Asia/Kolkata (UTC times).
    - cron: "30 0,4,8,12,15 * * *"
  workflow_dispatch:

concurrency:
  group: scheduled
  cancel-in-progress: false

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - uses: actions/cache@v4
        with:
          path: |
            ~/.cache/Tectonic
            ~/.local/bin/tectonic
          key: tectonic-${{ runner.os }}-v1
      - name: Install Tectonic if needed
        run: ./scripts/install-tectonic.sh
      - run: npm ci
      - run: npm start
        env:
          TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
          TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}
          NOTION_TOKEN: ${{ secrets.NOTION_TOKEN }}
          NOTION_JOBS_DB_ID: ${{ secrets.NOTION_JOBS_DB_ID }}
          NOTION_STATE_DB_ID: ${{ secrets.NOTION_STATE_DB_ID }}
          GOOGLE_CLIENT_ID: ${{ secrets.GOOGLE_CLIENT_ID }}
          GOOGLE_CLIENT_SECRET: ${{ secrets.GOOGLE_CLIENT_SECRET }}
          GOOGLE_REFRESH_TOKEN: ${{ secrets.GOOGLE_REFRESH_TOKEN }}
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GEMINI_MODEL: ${{ vars.GEMINI_MODEL }}
          ADZUNA_APP_ID: ${{ secrets.ADZUNA_APP_ID }}
          ADZUNA_APP_KEY: ${{ secrets.ADZUNA_APP_KEY }}
          JOOBLE_API_KEY: ${{ secrets.JOOBLE_API_KEY }}
          MIN_SCORE: ${{ vars.MIN_SCORE }}
          MAX_LEARNING_SKILLS: ${{ vars.MAX_LEARNING_SKILLS }}
          MAX_TAILOR_PER_RUN: ${{ vars.MAX_TAILOR_PER_RUN }}
          DAILY_SEND_CAP: ${{ vars.DAILY_SEND_CAP }}
          DEDUPE_WINDOW_DAYS: ${{ vars.DEDUPE_WINDOW_DAYS }}
          TIMEZONE: Asia/Kolkata
          DRY_RUN: "true"
```

2. Create `.github/workflows/tailor.yml`:

```yaml
name: tailor

on:
  workflow_dispatch:
    inputs:
      shortId:
        description: Job short ID
        required: true
        type: string
      mode:
        description: tailor or no_learning
        required: true
        type: choice
        options: [tailor, no_learning]

concurrency:
  group: tailor-${{ inputs.shortId }}
  cancel-in-progress: false

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - uses: actions/cache@v4
        with:
          path: |
            ~/.cache/Tectonic
            ~/.local/bin/tectonic
          key: tectonic-${{ runner.os }}-v1
      - name: Install Tectonic if needed
        run: ./scripts/install-tectonic.sh
      - run: npm ci
      - run: npm run tailor -- "${{ inputs.shortId }}" "${{ inputs.mode }}"
        env:
          TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
          TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}
          NOTION_TOKEN: ${{ secrets.NOTION_TOKEN }}
          NOTION_JOBS_DB_ID: ${{ secrets.NOTION_JOBS_DB_ID }}
          NOTION_STATE_DB_ID: ${{ secrets.NOTION_STATE_DB_ID }}
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GEMINI_MODEL: ${{ vars.GEMINI_MODEL }}
          MAX_LEARNING_SKILLS: ${{ vars.MAX_LEARNING_SKILLS }}
          TIMEZONE: Asia/Kolkata
```

The workflow examples intentionally keep `DRY_RUN` enabled until end-to-end tests pass. Promote it to a protected GitHub variable or environment setting only after verifying a test-recipient send. Implement `scripts/install-tectonic.sh` as part of Phase 10 and make it idempotent.

3. Scheduled run order in `index.ts`:
   1. Reconcile any `Send Uncertain` / stale `Sending` jobs
   2. Fetch jobs
   3. Dedupe (2-step), pre-filter, score
   4. Tailor (up to `MAX_TAILOR_PER_RUN`) and notify
   5. Check replies and follow-ups
   6. Daily summary if due
4. One clear log line per step; never log secrets.
5. Any failed step sends a short Telegram message and the run continues where safe.
6. Test in this order: local with `DRY_RUN=true`, Actions with `DRY_RUN=true`, then `DRY_RUN=false` with a test recipient, then real use.
7. Keep runs short (npm + Tectonic cache, job/tailor caps) so the private repo stays well inside the 2,000 free Actions minutes/month.

**Done when:** three scheduled runs complete by themselves, a tap is handled within seconds by the webhook, a Tailor request returns a PDF within a couple of minutes, failures appear on Telegram, and nothing is ever sent twice.

**Antigravity prompt:**

> Read SPEC.md. Implement Phase 10 only: both GitHub workflows with daytime IST cron, Tectonic + npm caching, concurrency and timeouts, final run order in index.ts, Telegram error reporting, and a README with setup, webhook registration and troubleshooting.

---

## 9. Prompt templates (`ai/prompts.ts`)

**Scoring**

> You are screening jobs for one candidate. Use ONLY the candidate profile provided. Return strict JSON: `{"score": 0-100, "reason": "max 2 sentences", "missingSkills": []}`. Score high only when role, skills and location fit. Do not guess missing information.

**Tailoring**

> Select and reorder content from the candidate's master profile for this job description. Use only ids and skills that exist in the profile. Skills in the Core list may go in the skills line. Skills in the Learning list may be chosen only if the JD asks for them, at most N of them, and only for the separate learning line. Never add a project, experience, number, company, date or any skill not in the profile. You may reword a bullet using JD keywords only if all facts stay identical. Return strict JSON matching the schema.

**Email draft**

> Write a short, polite, human application email under 150 words. Mention the role, two relevant strengths from the profile, and that the resume is attached. No exaggeration, no keyword lists, no placeholders.

---

## 10. Limits and safety

- **Free tiers change.** Check current Gemini, Vercel, Upstash and GitHub Actions limits; keep batching, job/tailor caps, Tectonic caching, and daytime-only cron.
- **Webhook safety:** secret header, chat ID allow-list, atomic Upstash `update_id` & `send` locks, `Send Uncertain` Gmail reconciliation, daily send cap, `waiting_jd` Cancel + length guard.
- **Secrets:** only in `.env` (git-ignored), GitHub Secrets and Vercel variables. Rotate any key that was ever pasted into a chat.
- **Privacy:** keep the repo private. The data folder holds your resume details.
- **LinkedIn and Naukri:** you submit portal applications yourself, using the tailored PDF.
- **Resume honesty:** read each tailored PDF before applying. Keep a skill in Learning only if you can discuss it in an interview.

---

## 11. Final launch checklist

- [ ] All keys created; secrets set in GitHub and Vercel (including Upstash Redis)
- [ ] Notion Jobs and State databases shared with the integration
- [ ] `master_profile.json` (Core and Learning) and `resume_template.tex` filled with real facts
- [ ] Gmail alerts and the `job-alerts` label working
- [ ] Webhook registered, and `getUpdates` no longer used
- [ ] Phases 1 to 10 each passed their Done-when checks
- [ ] DRY_RUN tested, then switched off with a test recipient
- [ ] Past applications imported
- [ ] First real scheduled runs reviewed on Telegram and Notion
