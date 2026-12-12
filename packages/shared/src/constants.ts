// Protocol constants shared by the server and the browser SDK — a
// single source of truth so the two sides can never drift apart.

// The hidden honeypot input the SDK renders in every enhanced form.
// Humans leave it empty; a filled value marks the submission as spam
// (see @sendcms/submissions validators + the SDK's api.ts).
export const HONEYPOT_FIELD = "_sendcms_honeypot"

// The header the Cloudflare cron-trigger worker sends when it calls
// the cron route, so the route records CLOUDFLARE_CRON on the CronRun
// row instead of the default VERCEL_CRON (Phase 4, Q3 — record the
// trigger value from day one). Both sides import these constants so
// the name and value can never drift apart.
export const CRON_TRIGGER_HEADER = "X-Cron-Trigger"
export const CRON_TRIGGER_CLOUDFLARE = "CLOUDFLARE_CRON"
