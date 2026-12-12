# @sendcms/cron-trigger — scheduled cron trigger (Phase 4)

A tiny standalone Cloudflare Worker that fires the email-outbox cron
on a schedule. It is just an HTTP caller: every 5 minutes it fetches
`GET https://api.sendcms.bond/api/cron/email-outbox` with
`Authorization: Bearer <CRON_SECRET>` and logs the result. The cron
route itself is unchanged — it still runs all five steps (outbox
drain, AI re-score, AI digests, subscription expiry, missed-
notification reconcile) and still pings the dead-man's-switch
heartbeat from inside `runEmailOutboxCron`.

## Why a separate worker

A Cloudflare Cron Trigger invokes directly with no HTTP request and
therefore no header — it cannot call the bearer-authenticated cron
route itself. The trigger worker supplies the header. The
alternative (a `triggers` block on the api worker) was not chosen:
`@opennextjs/cloudflare` support for a scheduled handler on the
OpenNext worker is unverified — do not assume it works.

## Schedule

`*/5 * * * *` — every 5 minutes (`wrangler.jsonc`, `triggers.crons`).
The old Vercel cadence (once daily, midnight UTC) was a Hobby-plan
artifact, not a product requirement: the retry ladder's shortest
rung is 1 min and the per-invocation caps are 25/step, so a 5-min
cadence drains retries the same day instead of the next.

## Secret

`CRON_SECRET` — owner-side, set as a secret on this worker
(Cloudflare dashboard → Settings → Variables, or
`wrangler secret put CRON_SECRET` from `services/cron-trigger/`).
It must be the **same value** as the api worker's `CRON_SECRET`,
or the route answers 401. It is never hardcoded and never in the
repo. Without it the worker logs one error line per tick and calls
nothing.

`CRON_URL` is a plain var (`wrangler.jsonc`, default
`https://api.sendcms.bond/api/cron/email-outbox`) — point it at a
staging api host for non-production deploys without a code change.

## What it does not do

- No database access, no `@sendcms/database`, no Next.js code — the
  worker cannot double-send: the outbox claim
  (`claimEmailJob`, PENDING → SENDING in one write) is atomic, so
  even while the Vercel cron still runs during the overlap both
  schedulers drain safely (only `CronRun` rows double).
- No retries of its own: a failed tick logs one error line and
  returns. The next tick (5 min later) retries the drain, and the
  outbox retry ladder paces the jobs themselves.
- Logging is a minimal JSON line via `console` (see `src/handler.ts`
  for why `createLogger` is not used here: it writes through
  `process.stdout`/`process.stderr`, which is not a Workers API
  surface). Watch live runs with `wrangler tail`.

## Local test

```bash
pnpm --filter @sendcms/cron-trigger dev -- --test-scheduled
# then trigger a test tick against the local dev server:
curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"
```

`CRON_SECRET` must be set for the local run too (`.dev.vars` in
this directory, gitignored — never commit it). Unit tests:
`pnpm vitest run tests/cron-trigger.test.ts`.

## Deploy (owner-side)

```bash
cd services/cron-trigger
wrangler secret put CRON_SECRET   # same value as the api worker
wrangler deploy
```

Do not stop the Vercel cron until 2 consecutive Workers-triggered
runs succeed with all five steps green (migration plan §2, Phase 4
step 6).
