// Scheduled trigger worker — entry point (Phase 4, Cloudflare
// Workers migration plan §2). A tiny standalone Worker whose only
// job is to call the api worker's cron route every 5 minutes. It
// holds no state, no database connection, and no Next.js code.
//
// Deploy: `pnpm --filter @sendcms/cron-trigger deploy` (owner-side:
// CRON_SECRET must be set first — see README.md).
import { triggerEmailOutboxCron, type CronTriggerEnv } from "./handler"

export type { CronTriggerEnv } from "./handler"

// Minimal Cloudflare Worker event type, defined locally — this
// worker has no @cloudflare/workers-types dependency (it uses only
// Web-standard APIs: fetch, console, AbortSignal).
export interface ScheduledEvent {
  cron: string
  scheduledTime: number
}

const worker = {
  async scheduled(_event: ScheduledEvent, env: CronTriggerEnv): Promise<void> {
    await triggerEmailOutboxCron(env)
  },
}

export default worker
