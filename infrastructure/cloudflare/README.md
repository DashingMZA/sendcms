# Cloudflare infrastructure (Phase 10)

SendCMS deploys as **one Cloudflare Worker per Next.js app** via
OpenNext. Each app owns its own `wrangler.jsonc` +
`open-next.config.ts` in its own directory; the OpenNext R2-cache
config is shared from here (`open-next.config.ts`, re-exported by
each app). There is no root `wrangler.jsonc`.

## Contents

- [The six workers](#the-six-workers)
- [How a request flows](#how-a-request-flows)
- [Shared config](#shared-config)
- [Deploying (owner-side, Cloudflare dashboard)](#deploying-owner-side-cloudflare-dashboard)
- [Secrets per app](#secrets-per-app)
- [Production URLs](#production-urls)
- [Shared R2 bucket — known caveat](#shared-r2-bucket--known-caveat)
- [Worker types (`cf-typegen`)](#worker-types-cf-typegen)
- [Scheduled cron trigger](#scheduled-cron-trigger)
- [What does NOT deploy here](#what-does-not-deploy-here)

## The six workers

| App              | Worker name         | Cloudflare Root directory | Serves                                                                    |
| ---------------- | ------------------- | ------------------------- | ------------------------------------------------------------------------- |
| `apps/api`       | `sendcms`           | `apps/api`                | Auth handler, all `/api/*` routes, the SDK bundle                         |
| `apps/marketing` | `sendcms-marketing` | `apps/marketing`          | Landing, terms, SEO routes                                                |
| `apps/dashboard` | `sendcms-dashboard` | `apps/dashboard`          | Dashboard + auth pages                                                    |
| `apps/docs`      | `sendcms-docs`      | `apps/docs`               | The user docs                                                             |
| `apps/updates`   | `sendcms-updates`   | `apps/updates`            | The changelog                                                             |
| `apps/admin`     | `sendcms-admin`     | `apps/admin`              | Admin app (`/admin/*`) — live on the `feature/admin-control-plane` branch |

The api app keeps the existing `sendcms` worker name (and its R2
bucket + self-reference), so the current deployment's bindings keep
working. The other five are new workers. Every app's `wrangler.jsonc`
sets `compatibility_date: "2026-11-13"` with the `nodejs_compat`
flag, serves `.open-next/worker.js` as its entry, and binds
`.open-next/assets` as static assets.

## How a request flows

```mermaid
flowchart TB
    Browser["Browser"]
    Site["Customer website\n(SDK form)"]
    Api["sendcms\n(apps/api)"]
    Marketing["sendcms-marketing"]
    Dashboard["sendcms-dashboard"]
    Docs["sendcms-docs"]
    Updates["sendcms-updates"]
    Admin["sendcms-admin"]
    R2[("R2 bucket\nopen-remark-opennext-cache\n(shared incremental cache)")]
    DB[("PostgreSQL\nvia DATABASE_URL secret")]

    Browser --> Marketing
    Browser --> Dashboard
    Browser --> Admin
    Browser --> Docs
    Browser --> Updates
    Site -- "POST /api/public/v1/submit" --> Api
    Dashboard -- "/api/v1/* rewrite" --> Api
    Admin -- "/api/v1/* rewrite" --> Api
    Api --> R2
    Marketing --> R2
    Dashboard --> R2
    Docs --> R2
    Updates --> R2
    Admin --> R2
    Api --> DB
    Dashboard --> DB
    Admin --> DB
```

All six workers bind the same R2 bucket for the OpenNext
incremental cache (see [Shared R2 bucket](#shared-r2-bucket--known-caveat)).
Only the api, dashboard, and admin workers talk to PostgreSQL —
marketing, docs, and updates serve static content and need no
database connection.

## Shared config

`open-next.config.ts` (this directory, re-exported by each app's
own `open-next.config.ts`) enables only the R2 incremental cache:

- **Incremental cache:** R2 (`NEXT_INC_CACHE_R2_BUCKET` =
  `open-remark-opennext-cache`, bound in each `wrangler.jsonc`).
- **Queue and tag cache:** dummy defaults. The apps have no
  time-based revalidation (no `revalidate` intervals) and no D1
  database for a tag cache; the `revalidatePath` calls target
  dynamic dashboard routes, which are never cached.

## Deploying (owner-side, Cloudflare dashboard)

For each app, create a Workers project with:

- **Root directory:** `apps/<app>` (the build command runs there).
- **Build command:** the `build.command` in that app's `wrangler.jsonc`
  (`pnpm --filter @sendcms/database db:generate
&& npx @opennextjs/cloudflare build`). The api app's command
additionally runs `pnpm -w run sdk:build` (SDK bundle) before the
OpenNext build — api-only; the other five apps do not run it.
  Or run it locally first:
  `pnpm --filter @sendcms/<app> build:cf`, then `wrangler deploy`
  from the app directory.
- **Vars:** the `vars` in that app's `wrangler.jsonc` (see
  [Production URLs](#production-urls) — all six now use
  `sendcms.bond`).
- **Secrets:** the list in that app's `wrangler.jsonc` comment
  (dashboard → Settings → Variables, or `wrangler secret put`).
  See [Secrets per app](#secrets-per-app).

Notes:

- `pnpm build:cf` writes `apps/<app>/.open-next/` (gitignored
  build output). Delete those dirs before committing — the
  pre-commit lint traverses them if present and fails on the
  generated files.
- Bindings already configured in the dashboard must also live in
  the app's `wrangler.jsonc`, otherwise the next `wrangler deploy`
  drops them: `NEXT_INC_CACHE_R2_BUCKET` (R2 incremental cache),
  `WORKER_SELF_REFERENCE` (the adapter's queue/revalidation
  self-reference), and `IMAGES` (Next.js image optimization via
  Cloudflare Images).

## Secrets per app

Secrets are never stored in `wrangler.jsonc`. Set them in the
Cloudflare dashboard (or `wrangler secret put`):

| App                                           | Secrets                                                                                                                                                                                                   |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`                                    | `DATABASE_URL`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `RESEND_API_KEY`, `RESEND_FROM`, `CRON_SECRET`, `TURNSTILE_SECRET_KEY`, AI keys (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` / `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY`) + `AI_BYOK_MASTER_KEY`, billing keys (`STRIPE_*` / `PAYPAL_*` / `POLAR_*` / `FREEMIUS_*`), `RESEND_WEBHOOK_SECRET`, `RESEND_VERIFIED_DOMAINS`, `CRON_HEARTBEAT_URL` (plus `GITHUB_` / `FACEBOOK_` client secrets and `SMTP_*` when used). Vars (in `wrangler.jsonc`, not secrets): `BETTER_AUTH_URL`, `TRUSTED_PROXY_IPS`, `COOKIE_DOMAIN` |
| `apps/dashboard`                              | `DATABASE_URL`, `BETTER_AUTH_SECRET`. Vars (in `wrangler.jsonc`, not secrets): `BETTER_AUTH_URL`, `COOKIE_DOMAIN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `apps/admin`                                  | `DATABASE_URL`, `BETTER_AUTH_SECRET`. Vars (in `wrangler.jsonc`, not secrets): `BETTER_AUTH_URL`, `COOKIE_DOMAIN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `apps/marketing`, `apps/docs`, `apps/updates` | None (static content only)                                                                                                                                                                                |

## Production URLs

📌 **The production domain is decided: `sendcms.bond`.**
Production runs on Vercel today at `https://sendcms.bond` with the
`api`, `dashboard`, `docs`, `updates`, and `admin` subdomains. The
Cloudflare `vars` use `sendcms.bond` in all six apps:

| App              | `vars` in `wrangler.jsonc` today | Target                           |
| ---------------- | -------------------------------- | -------------------------------- |
| `apps/admin`     | ✅ `*.sendcms.bond`              | `https://admin.sendcms.bond`     |
| `apps/api`       | ✅ `*.sendcms.bond`              | `https://api.sendcms.bond`       |
| `apps/marketing` | ✅ `*.sendcms.bond`              | `https://sendcms.bond`           |
| `apps/dashboard` | ✅ `*.sendcms.bond`              | `https://dashboard.sendcms.bond` |
| `apps/docs`      | ✅ `*.sendcms.bond`              | `https://docs.sendcms.bond`      |
| `apps/updates`   | ✅ `*.sendcms.bond`              | `https://updates.sendcms.bond`   |

The `vars` were switched from the `jadoo.bond` placeholders to
`sendcms.bond` in Wave 12 (LVE-006) — the production domain
decision (2026-11-20) is now applied in all six files. Change the
vars, never the code: each app reads only the URLs it links to, and
`NEXT_PUBLIC_*` values are baked into the browser bundle at build
time, so changing one means rebuilding. The shared fallback
(`FALLBACK_APP_URL`) follows the same rule.

## Shared R2 bucket — known caveat

All six workers bind the same R2 bucket (`open-remark-opennext-cache`,
the legacy name — renaming needs a new bucket in the dashboard) for
the OpenNext incremental cache. The apps are dynamic (no `revalidate`
intervals; the dashboard's `revalidatePath` calls target dynamic
routes that are never cached), so the cache is near-empty in practice —
but identical paths across apps (e.g. `/` on marketing vs the
dashboard's 404) share cache keys. If the cache ever matters, give
each app its own bucket.

## Worker types (`cf-typegen`)

`pnpm cf-typegen` generates one `cloudflare-env.d.ts` per app
(`apps/<app>/cloudflare-env.d.ts`), from that app's own
`wrangler.jsonc` — not one shared file. The bindings are the same
across apps (R2, Images, assets, self-reference), but the `vars`
differ per app (each app's own public URLs), so a single api-only
file would mistype the other five workers. The files are generated
output: gitignored (and prettier-ignored) — never commit them, and
rerun `pnpm cf-typegen` after changing any `wrangler.jsonc`. CI runs
it in the `build-cf` job. No code imports `CloudflareEnv` yet; the
files exist so Worker env access can be typed when it is needed.

## Scheduled cron trigger

The email-outbox cron (`GET /api/cron/email-outbox` on the api worker)
is driven by a seventh, standalone worker — **not** by a `triggers`
block on any of the six app workers, and not by Vercel Cron anymore.

| Worker | Source | Schedule | Calls |
| ------ | ------ | -------- | ----- |
| `sendcms-cron-trigger` | `services/cron-trigger/` | `*/5 * * * *` (every 5 min) | `GET https://api.sendcms.bond/api/cron/email-outbox` with `Authorization: Bearer <CRON_SECRET>` |

Why a separate worker: a Cloudflare Cron Trigger invokes directly with
no HTTP request and therefore no header, and the cron route requires
the bearer header. The trigger worker is just an HTTP caller — it
supplies the header and logs the result. It also sends an
`X-Cron-Trigger: CLOUDFLARE_CRON` header so the route records the run
as `CLOUDFLARE_CRON` (rather than the default `VERCEL_CRON`) on the
`CronRun` row. The alternative (a `triggers` block on the api worker
itself) was not chosen: `@opennextjs/cloudflare` support for a
scheduled handler on the OpenNext worker is unverified.

The trigger holds no state and no database connection: it never
imports `@sendcms/database` or any Next.js code. One tick runs the
route's five steps (outbox drain, AI re-score, AI digests,
subscription expiry, missed-notification reconcile) and the route
still pings the dead-man's-switch heartbeat from inside
`runEmailOutboxCron` — the trigger path needs no separate wiring.

Secrets: `CRON_SECRET` on the trigger worker, the **same value** as
the api worker's (owner sets it in the dashboard or with
`wrangler secret put CRON_SECRET` from `services/cron-trigger/`).
`CRON_URL` is a plain var in `services/cron-trigger/wrangler.jsonc`
(default `https://api.sendcms.bond/api/cron/email-outbox`) — point it
at a staging api host for non-production deploys. A failed tick logs
one error line and returns; the next tick (5 min later) retries the
drain, and the outbox retry ladder paces the jobs themselves. Watch
live runs with `wrangler tail`.

Do not stop the Vercel cron until 2 consecutive Workers-triggered
runs succeed with all five steps green (migration plan §2, Phase 4
step 6). During the overlap both schedulers drain the same outbox —
the atomic claim (`claimEmailJob`, PENDING → SENDING in one write)
prevents double-send, but `CronRun` rows will double.

Deploy (owner-side):

```bash
cd services/cron-trigger
wrangler secret put CRON_SECRET   # same value as the api worker
wrangler deploy
```

## What does NOT deploy here

- **The email worker** (`services/email-worker`) is a long-running Node
  process — it does not run on Cloudflare Workers. **Verdict (Q2
  decision, 2026-12-10, owner-approved, cron-route-only): retired
  from production hosting.** The cron route
  (`GET /api/cron/email-outbox`) is the production drain, driven by
  the scheduled trigger worker (`services/cron-trigger`, every 5 min —
  see [Scheduled cron trigger](#scheduled-cron-trigger)). The worker
  is kept for local dev (`pnpm dev`) and Docker only — its
  `GET /health` endpoint (port 3005) ceases to exist in production,
  and the 30 s poll cadence goes away with it.
- **The old `open-remark` worker** in the dashboard is the pre-SendCMS
  deployment — delete it once the `sendcms` worker is live (owner
  step, unchanged from the pre-migration deployment notes).
