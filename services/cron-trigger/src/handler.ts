// Scheduled trigger worker — handler (Phase 4, Cloudflare Workers
// migration plan §2). The trigger is just an HTTP caller: on each
// Cron Trigger tick it fetches the existing cron route
// (GET /api/cron/email-outbox on the api worker) with
// `Authorization: Bearer <CRON_SECRET>` and logs the result. The
// route's auth is unchanged — a Cloudflare Cron Trigger sends no
// HTTP header itself, so the trigger supplies the bearer header the
// route requires. It also sends the X-Cron-Trigger header so the
// route records CLOUDFLARE_CRON on the CronRun row instead of the
// default VERCEL_CRON (Q3 — record the trigger value from day one).
//
// This module imports nothing from @sendcms/database, @sendcms/cron,
// or any Next.js code: it must stay deployable as a plain Worker.
// The fetch implementation is injectable so tests can drive the
// handler without a live route.
import {
  CRON_TRIGGER_CLOUDFLARE,
  CRON_TRIGGER_HEADER,
} from "@sendcms/shared/constants"

// Production cron route URL. Overridable per deploy via the CRON_URL
// worker var (wrangler.jsonc) — staging deploys point it at their
// own api host without a code change.
export const DEFAULT_CRON_URL = "https://api.sendcms.bond/api/cron/email-outbox"

// The cron route's maxDuration is 60 s; bound the trigger's fetch
// below it so a hung route cannot hold the scheduled invocation
// past the route's own limit.
export const CRON_FETCH_TIMEOUT_MS = 55_000

export type CronTriggerEnv = {
  // Secret (wrangler secret, never in the repo): the SAME value as
  // the api worker's CRON_SECRET, so the trigger passes the cron
  // route's bearer check.
  CRON_SECRET?: string
  // Optional override of DEFAULT_CRON_URL (wrangler var).
  CRON_URL?: string
}

export type CronTriggerResult =
  | {
      ok: true
      status: number
      durationMs: number
      body: unknown
    }
  | {
      ok: false
      status?: number
      durationMs: number
      reason: "missing-secret" | "fetch-failed" | "non-200"
    }

// Logging: a minimal JSON log line via console — NOT createLogger
// from @sendcms/observability. That logger writes with
// process.stdout/process.stderr, which is not a Workers API surface;
// console.* is how a Worker emits logs to Cloudflare (visible in
// `wrangler tail` and the dashboard). Same one-line JSON shape
// ({ timestamp, level, scope, message, ...fields }) so the lines
// grep the same way.
function logJson(
  level: "info" | "error",
  message: string,
  fields: Record<string, unknown>
): void {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    scope: "cron-trigger",
    message,
    ...fields,
  })
  if (level === "error") console.error(line)
  else console.log(line)
}

// One trigger tick: call the cron route and log the outcome. Never
// throws — a missing secret, a failed fetch, or a non-200 response
// is one error log line and a returned result, not a thrown
// exception (a thrown scheduled handler only marks the invocation
// failed in Cloudflare; the log line is the signal either way).
export async function triggerEmailOutboxCron(
  env: CronTriggerEnv,
  fetchImpl: typeof fetch = fetch
): Promise<CronTriggerResult> {
  const startedMs = Date.now()
  const url = env.CRON_URL?.trim() || DEFAULT_CRON_URL
  const secret = env.CRON_SECRET?.trim()
  if (!secret) {
    logJson(
      "error",
      "cron-trigger: CRON_SECRET is not set — refusing to call the cron route",
      { url }
    )
    return {
      ok: false,
      durationMs: Date.now() - startedMs,
      reason: "missing-secret",
    }
  }
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secret}`,
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_CLOUDFLARE,
      },
      signal: AbortSignal.timeout(CRON_FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    logJson("error", "cron-trigger: cron route fetch failed", {
      url,
      durationMs: Date.now() - startedMs,
      error: err instanceof Error ? err.message : "Unknown error",
    })
    return {
      ok: false,
      durationMs: Date.now() - startedMs,
      reason: "fetch-failed",
    }
  }
  const durationMs = Date.now() - startedMs
  const text = await res.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // Non-JSON body (e.g. a 401/503 error page): keep the raw text.
  }
  if (!res.ok) {
    logJson("error", "cron-trigger: cron route returned non-200", {
      url,
      status: res.status,
      durationMs,
      body,
    })
    return { ok: false, status: res.status, durationMs, reason: "non-200" }
  }
  logJson("info", "cron-trigger: cron route run complete", {
    url,
    status: res.status,
    durationMs,
    body,
  })
  return { ok: true, status: res.status, durationMs, body }
}
