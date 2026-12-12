// Scheduled cron-trigger worker (Phase 4, Cloudflare Workers
// migration plan §2): the worker is just an HTTP caller — it fetches
// the existing cron route with the bearer secret. These tests pin the
// trigger's own behavior with fetch mocked, so no worker or live
// route is needed.
import { describe, expect, it, vi } from "vitest"
import { CronTrigger } from "@sendcms/database"
import {
  DEFAULT_CRON_URL,
  triggerEmailOutboxCron,
} from "@sendcms/cron-trigger/handler"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

describe("triggerEmailOutboxCron", () => {
  it("fetches the cron route URL with Authorization: Bearer <CRON_SECRET> and identifies itself with the X-Cron-Trigger header", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ processed: 1, sent: 1 })
    )
    const result = await triggerEmailOutboxCron(
      { CRON_SECRET: "test-secret" },
      mockFetch
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0] as [
      string,
      RequestInit | undefined,
    ]
    expect(url).toBe(DEFAULT_CRON_URL)
    expect(url).toBe("https://api.sendcms.bond/api/cron/email-outbox")
    expect(init?.method).toBe("GET")
    expect(
      (init?.headers as Record<string, string> | undefined)?.Authorization
    ).toBe("Bearer test-secret")
    // The route records CLOUDFLARE_CRON only when the trigger worker
    // identifies itself with this header (Phase 4, Q3); the wire
    // value is pinned here as a literal, not via the shared
    // constant, so a rename breaks loudly instead of drifting.
    expect(
      (init?.headers as Record<string, string> | undefined)?.["X-Cron-Trigger"]
    ).toBe("CLOUDFLARE_CRON")
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.status).toBe(200)
  })

  it("uses CRON_URL from the worker env when set", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ processed: 0, sent: 0 })
    )
    await triggerEmailOutboxCron(
      {
        CRON_SECRET: "test-secret",
        CRON_URL: "https://staging.example.test/api/cron/email-outbox",
      },
      mockFetch
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      "https://staging.example.test/api/cron/email-outbox"
    )
  })

  it("handles a non-200 response without throwing (logs and returns)", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: "Unauthorized" }, 401)
    )
    const result = await triggerEmailOutboxCron(
      { CRON_SECRET: "wrong-secret" },
      mockFetch
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(401)
      expect(result.reason).toBe("non-200")
    }
  })

  it("handles a fetch failure without throwing (logs and returns)", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("network down")
    })
    const result = await triggerEmailOutboxCron(
      { CRON_SECRET: "test-secret" },
      mockFetch
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("fetch-failed")
  })

  it("refuses to call the route when CRON_SECRET is not set", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ processed: 0, sent: 0 })
    )
    const result = await triggerEmailOutboxCron({}, mockFetch)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("missing-secret")
  })
})

describe("CronTrigger enum", () => {
  it("includes CLOUDFLARE_CRON (Phase 4 schema change)", () => {
    expect(Object.values(CronTrigger)).toContain("CLOUDFLARE_CRON")
    expect(CronTrigger.CLOUDFLARE_CRON).toBe("CLOUDFLARE_CRON")
  })
})
