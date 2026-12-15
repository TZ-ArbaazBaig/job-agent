# Job Automation Agent

Free-tier, semi-automatic job search assistant built with Node.js 20, TypeScript, Notion, Telegram, Gmail, Gemini, GitHub Actions, Vercel, and Upstash Redis.

See [`SPEC.md`](./SPEC.md) for the full architecture and rules.

## Local Setup

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Copy `.env.example` to `.env` and fill in your credentials (never commit `.env`).
3. Verify build, lint, and tests:
   ```bash
   npm run typecheck
   npm run lint
   npm test
   ```

## GitHub Actions Setup

Add these **Repository Secrets**:
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
- `NOTION_TOKEN`, `NOTION_JOBS_DB_ID`, `NOTION_STATE_DB_ID`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`
- `GEMINI_API_KEY`, `JOOBLE_API_KEY`
- Optional (Adzuna is disabled by default in `data/search_config.json` via `"enableAdzuna": false` for free-first sourcing): `ADZUNA_APP_ID`, `ADZUNA_APP_KEY`

Add these **Repository Variables** (`vars`):
- `GEMINI_MODEL` (e.g. `gemini-3.5-flash-lite`)
- `MIN_SCORE` (`70`), `MAX_LEARNING_SKILLS` (`3`), `MAX_TAILOR_PER_RUN` (`8`), `DAILY_SEND_CAP` (`15`), `DEDUPE_WINDOW_DAYS` (`90`)

`scheduled.yml` runs 5 times/day during daytime IST (`06:00, 10:00, 14:00, 18:00, 21:00 IST`) and caches both `node_modules` and Tectonic (`~/.cache/Tectonic`, `~/.local/bin/tectonic`).

## Vercel Webhook Setup

1. Deploy this repo to Vercel (Hobby free tier).
2. Add the webhook environment variables in Vercel:
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, `NOTION_TOKEN`, `NOTION_JOBS_DB_ID`, `NOTION_STATE_DB_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `DISPATCH_TOKEN` (or `GITHUB_DISPATCH_TOKEN`), `REPO` (or `GITHUB_REPO`), `DAILY_SEND_CAP`, `DRY_RUN`.
3. Register the Telegram webhook once (do **not** use `getUpdates` after this):
   ```bash
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<your-app>.vercel.app/api/telegram" \
     -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>" \
     -d 'allowed_updates=["message","callback_query"]'
   ```

## Rollout Order

1. Local test with `DRY_RUN=true`.
2. GitHub Actions `workflow_dispatch` with `DRY_RUN="true"`.
3. Test `DRY_RUN=false` against a test recipient.
4. Backfill past applications:
   ```bash
   npm run backfill
   npm run import-csv path/to/applications.csv
   ```

## Troubleshooting

- **Webhook returns 401:** Check `TELEGRAM_WEBHOOK_SECRET` matches `setWebhook`'s `secret_token`.
- **Send stuck in `Send Uncertain`:** The next `scheduled.yml` run (or tapping `Send` again) automatically checks Gmail `in:sent` before allowing a retry.
- **0 jobs parsed from Gmail alert:** Check Telegram for the `[gmailAlerts]` warning and update selectors in `src/sources/gmailAlerts.ts`.
