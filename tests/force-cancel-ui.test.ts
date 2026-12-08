// Force-cancel UI (decisions-followup plan §2.3 D7 + D9, Stream D).
//
// Two parts: (1) mocked-service tests for the Jobs-page reconciliation
// list (`listUnconfirmedForceCancels`) and its "mark checked" action
// (`markForceCancelChecked`), plus the provider-dashboard link helper;
// (2) static guards pinning the CancelDialog force action wiring, the
// warning copy, and the Jobs-page section wiring — the repo has no
// component-test infra (vitest is node-env, tests are `.test.ts`), so
// UI wiring is pinned the same way Stream C pinned the retry keys.
//
// Fail-first: every case fails on the old tree — the service functions,
// the validator, the hooks, the dialog wiring, and the locale keys do
// not exist there. No test hits the real DB (the live-DB companion is
// tests/force-cancel-jobs-live-db.test.ts, gated on
// FORCE_CANCEL_JOBS_LIVE_DB=1).
import { readFileSync } from "node:fs"
import path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

const repoRoot = process.cwd()
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf-8")

function readJson(rel: string): Record<string, string> {
  return JSON.parse(read(rel)) as Record<string, string>
}

const mockLogAudit = vi.hoisted(() => vi.fn(async () => {}))
const mockRequireStepUp = vi.hoisted(() =>
  vi.fn(async () => ({
    verifiedUntil: new Date("2099-01-01T00:00:00.000Z"),
  }))
)

const mockDb = vi.hoisted(() => ({
  subscription: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findMany: vi.fn(),
    // DB-025: the mark-checked write is a conditional updateMany —
    // exactly one row while it still holds CANCELED + unconfirmed.
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
  subscriptionEvent: {
    create: vi.fn(),
  },
  auditLog: {
    findMany: vi.fn(),
  },
  $transaction: vi.fn(async (arg: unknown) => {
    if (typeof arg === "function") {
      return (arg as (tx: typeof mockDb) => unknown)(mockDb)
    }
    if (Array.isArray(arg)) return Promise.all(arg)
    return arg
  }),
}))
vi.mock("@sendcms/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sendcms/database")>()
  return { ...actual, db: mockDb }
})
vi.mock("@sendcms/security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sendcms/security")>()
  return {
    ...actual,
    logAudit: mockLogAudit,
    requireStepUp: mockRequireStepUp,
  }
})

import type { AdminSession } from "@sendcms/auth"
import {
  listUnconfirmedForceCancels,
  markForceCancelChecked,
  providerDashboardUrlFor,
} from "@sendcms/plans"
import { MarkForceCancelCheckedSchema } from "@sendcms/plans/validators"
import { ApiError } from "@sendcms/api-client"

// Route-level 403 proof (ADM-036 pattern): the admin guard + rate
// limiter are mocked, the service is real, the DB is mocked — so a
// missing step-up must surface as an HTTP 403 from the route itself,
// which is exactly what the dialog's mutation sees.
const mockSession: AdminSession = {
  user: {
    id: "owner-1",
    name: "Owner",
    email: "owner@example.com",
    image: null,
    platformRole: "PLATFORM_OWNER",
    status: "ACTIVE",
    adminRole: null,
    emailVerified: true,
  },
  session: {
    id: "sess-1",
    userId: "owner-1",
    expiresAt: new Date("2027-01-01T00:00:00Z"),
  },
}
const mockRequireAdminApi = vi.hoisted(() => vi.fn(async () => mockSession))
const mockEnforceRateLimit = vi.hoisted(() => vi.fn(async () => null))
vi.mock("@/lib/require-admin-api", () => ({
  requireAdminApi: mockRequireAdminApi,
}))
vi.mock("@/lib/rate-limit", () => ({
  enforceAdminApiRateLimit: mockEnforceRateLimit,
}))

import { NextRequest } from "next/server"
import { POST as markCheckedPOST } from "../apps/api/app/api/v1/admin/subscriptions/[subscriptionId]/mark-force-cancel-checked/route"
import { POST as forceCancelPOST } from "../apps/api/app/api/v1/admin/subscriptions/[subscriptionId]/force-cancel/route"

function post(subscriptionId: string, path: string, body: unknown) {
  return new NextRequest(
    `http://localhost:3001/api/v1/admin/subscriptions/${subscriptionId}/${path}`,
    { method: "POST", body: JSON.stringify(body) }
  )
}

const adminId = "admin-1"
const userId = "user-1"

function makeActor(
  overrides: Partial<AdminSession["user"]> = {}
): AdminSession {
  return {
    user: {
      id: adminId,
      name: "Admin",
      email: "admin@example.com",
      image: null,
      platformRole: "PLATFORM_USER",
      status: "ACTIVE",
      adminRole: null,
      emailVerified: true,
      ...overrides,
    },
    session: {
      id: "sess-1",
      userId: adminId,
      expiresAt: new Date("2027-01-01T00:00:00Z"),
    },
  }
}

const ownerActor = () =>
  makeActor({ id: "owner-1", platformRole: "PLATFORM_OWNER" })
const superAdminActor = () => makeActor({ adminRole: "SUPER_ADMIN" })
const managerActor = () => makeActor({ adminRole: "MANAGER" })
const supportActor = () => makeActor({ adminRole: "SUPPORT" })
const plainUserActor = () => makeActor()

function makeSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    userId,
    user: { id: userId, name: "Customer", email: "customer@example.com" },
    planId: "plan-1",
    plan: { id: "plan-1", name: "Pro", slug: "pro" },
    planVersionId: "version-1",
    planVersion: {
      id: "version-1",
      version: 1,
      planId: "plan-1",
      plan: { name: "Pro" },
      priceAmount: 1999,
      priceCurrency: "USD",
      billingInterval: "MONTHLY",
      trialDays: 0,
    },
    status: "CANCELED",
    currentPeriodStart: new Date("2026-11-01T00:00:00Z"),
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    provider: "STRIPE",
    providerSubscriptionId: "sub_123",
    providerCancelConfirmed: false,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    updatedAt: new Date("2026-12-06T10:00:00Z"),
    ...overrides,
  }
}

function makeForceCancelAudit(overrides: Record<string, unknown> = {}) {
  return {
    id: "audit-1",
    action: "CANCEL",
    resourceType: "SUBSCRIPTION",
    resourceId: "sub-1",
    reason: "Provider stuck",
    detail: {
      event: "subscription-force-canceled",
      forced: true,
      providerCancelConfirmed: false,
      provider: "STRIPE",
      providerSubscriptionId: "sub_123",
      providerLastError: "The provider did not confirm the cancellation.",
      reason: "Provider stuck",
    },
    createdAt: new Date("2026-12-06T10:00:00Z"),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDb.subscription.updateMany.mockResolvedValue({ count: 1 })
  mockDb.subscription.findMany.mockResolvedValue([])
  mockDb.auditLog.findMany.mockResolvedValue([])
})

describe("MarkForceCancelCheckedSchema", () => {
  it("requires a non-empty reason (missing reason → 422 at the route)", () => {
    expect(MarkForceCancelCheckedSchema.safeParse({}).success).toBe(false)
    expect(
      MarkForceCancelCheckedSchema.safeParse({ reason: "   " }).success
    ).toBe(false)
    expect(
      MarkForceCancelCheckedSchema.safeParse({ reason: "a".repeat(501) })
        .success
    ).toBe(false)
  })

  it("accepts a trimmed reason", () => {
    const parsed = MarkForceCancelCheckedSchema.safeParse({
      reason: "  Confirmed canceled at Stripe  ",
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.reason).toBe("Confirmed canceled at Stripe")
    }
  })
})

describe("providerDashboardUrlFor", () => {
  it("deep-links Stripe to the subscription; other providers link to their dashboard home", () => {
    expect(providerDashboardUrlFor("STRIPE", "sub_123")).toBe(
      "https://dashboard.stripe.com/subscriptions/sub_123"
    )
    expect(providerDashboardUrlFor("PAYPAL", "I-ABC")).toBe(
      "https://www.paypal.com/"
    )
    expect(providerDashboardUrlFor("POLAR", "sub-polar-1")).toBe(
      "https://polar.sh/dashboard"
    )
    expect(providerDashboardUrlFor("FREEMIUS", "fs-1")).toBe(
      "https://dashboard.freemius.com/"
    )
    expect(providerDashboardUrlFor("GUMROAD", "gum-1")).toBe(
      "https://app.gumroad.com/"
    )
  })

  it("returns null without a provider or provider subscription id", () => {
    expect(providerDashboardUrlFor(null, "sub_123")).toBeNull()
    expect(providerDashboardUrlFor("STRIPE", null)).toBeNull()
  })
})

describe("listUnconfirmedForceCancels", () => {
  it("queries CANCELED + unconfirmed only, and maps the audit row onto the list row", async () => {
    mockDb.subscription.findMany.mockResolvedValue([makeSubscription()])
    mockDb.auditLog.findMany.mockResolvedValue([makeForceCancelAudit()])

    const rows = await listUnconfirmedForceCancels(ownerActor())

    expect(mockDb.subscription.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: "CANCELED", providerCancelConfirmed: false },
        orderBy: { updatedAt: "desc" },
      })
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: "sub-1",
      provider: "STRIPE",
      providerSubscriptionId: "sub_123",
      reason: "Provider stuck",
      providerLastError: "The provider did not confirm the cancellation.",
      providerDashboardUrl:
        "https://dashboard.stripe.com/subscriptions/sub_123",
    })
    expect(rows[0]?.user).toEqual({
      id: userId,
      name: "Customer",
      email: "customer@example.com",
    })
    // Forced-at is the subscription's updatedAt (plan §2.3 D7).
    expect(rows[0]?.forcedAt).toEqual(new Date("2026-12-06T10:00:00Z"))
  })

  it("lists a row even when its force-cancel audit row is missing (null reason + error)", async () => {
    mockDb.subscription.findMany.mockResolvedValue([makeSubscription()])
    mockDb.auditLog.findMany.mockResolvedValue([])

    const rows = await listUnconfirmedForceCancels(superAdminActor())

    expect(rows).toHaveLength(1)
    expect(rows[0]?.reason).toBeNull()
    expect(rows[0]?.providerLastError).toBeNull()
  })

  it("ignores audit rows that are not the force-cancel event", async () => {
    mockDb.subscription.findMany.mockResolvedValue([makeSubscription()])
    mockDb.auditLog.findMany.mockResolvedValue([
      makeForceCancelAudit({
        id: "audit-2",
        detail: { event: "subscription-canceled" },
        reason: "Normal cancel",
      }),
    ])

    const rows = await listUnconfirmedForceCancels(ownerActor())

    expect(rows).toHaveLength(1)
    expect(rows[0]?.reason).toBeNull()
    expect(rows[0]?.providerLastError).toBeNull()
  })

  it("is VIEW_JOBS-gated: SUPPORT may view, a plain platform user may not", async () => {
    await expect(listUnconfirmedForceCancels(supportActor())).resolves.toEqual(
      []
    )
    await expect(
      listUnconfirmedForceCancels(plainUserActor())
    ).rejects.toMatchObject({ status: 403 })
    // MANAGER holds VIEW_JOBS too (all staff view Jobs).
    await expect(listUnconfirmedForceCancels(managerActor())).resolves.toEqual(
      []
    )
  })
})

describe("markForceCancelChecked", () => {
  function checkedRow() {
    return makeSubscription({ providerCancelConfirmed: true })
  }

  it("MANAGER cannot mark checked (MANAGE_JOBS is SUPER_ADMIN + owner)", async () => {
    await expect(
      markForceCancelChecked(managerActor(), "sub-1", {
        reason: "Checked at Stripe",
      })
    ).rejects.toMatchObject({ status: 403 })
    expect(mockDb.subscription.findUnique).not.toHaveBeenCalled()
  })

  it("404s on a missing subscription", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(null)
    await expect(
      markForceCancelChecked(ownerActor(), "sub-1", {
        reason: "Checked at Stripe",
      })
    ).rejects.toMatchObject({ status: 404 })
  })

  it("409s when the row is not an unconfirmed force-cancel", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(
      makeSubscription({ status: "ACTIVE", providerCancelConfirmed: true })
    )
    await expect(
      markForceCancelChecked(ownerActor(), "sub-1", {
        reason: "Checked at Stripe",
      })
    ).rejects.toMatchObject({ status: 409 })

    mockDb.subscription.findUnique.mockResolvedValue(checkedRow())
    await expect(
      markForceCancelChecked(ownerActor(), "sub-1", {
        reason: "Checked at Stripe",
      })
    ).rejects.toMatchObject({ status: 409 })
  })

  it("missing step-up → 403 and nothing is written", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockRequireStepUp.mockRejectedValueOnce(
      new ApiError("Step-up re-authentication is required.", 403)
    )
    await expect(
      markForceCancelChecked(ownerActor(), "sub-1", {
        reason: "Checked at Stripe",
      })
    ).rejects.toMatchObject({ status: 403 })
    expect(mockDb.subscription.updateMany).not.toHaveBeenCalled()
    expect(mockLogAudit).not.toHaveBeenCalled()
  })

  it("flips the flag with an exactly-one-row guard and writes an audited UPDATE", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockDb.subscription.findUniqueOrThrow.mockResolvedValue(checkedRow())
    const result = await markForceCancelChecked(ownerActor(), "sub-1", {
      reason: "Checked at Stripe",
    })

    expect(mockDb.subscription.updateMany).toHaveBeenCalledWith({
      where: {
        id: "sub-1",
        status: "CANCELED",
        providerCancelConfirmed: false,
      },
      data: { providerCancelConfirmed: true },
    })
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "UPDATE",
        resourceType: "SUBSCRIPTION",
        resourceId: "sub-1",
        reason: "Checked at Stripe",
        detail: expect.objectContaining({
          event: "subscription-force-cancel-checked",
          provider: "STRIPE",
          providerSubscriptionId: "sub_123",
          reason: "Checked at Stripe",
        }),
      })
    )
    expect(result.providerCancelConfirmed).toBe(true)
  })

  it("a lost race (0 rows updated) → 409, no audit row", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockDb.subscription.updateMany.mockResolvedValue({ count: 0 })
    await expect(
      markForceCancelChecked(ownerActor(), "sub-1", {
        reason: "Checked at Stripe",
      })
    ).rejects.toMatchObject({ status: 409 })
    expect(mockLogAudit).not.toHaveBeenCalled()
  })
})

// ─── Route-level: missing step-up surfaces as HTTP 403 ─────────────

describe("mark-checked + force-cancel routes — missing step-up → HTTP 403", () => {
  beforeEach(() => {
    mockRequireAdminApi.mockResolvedValue(mockSession)
    mockEnforceRateLimit.mockResolvedValue(null)
  })

  it("mark-checked without step-up → 403, nothing written", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockRequireStepUp.mockRejectedValueOnce(
      new ApiError("Step-up re-authentication is required.", 403)
    )
    const res = await markCheckedPOST(
      post("sub-1", "mark-force-cancel-checked", {
        reason: "Checked at Stripe",
      }),
      { params: Promise.resolve({ subscriptionId: "sub-1" }) }
    )
    expect(res.status).toBe(403)
    expect(mockDb.subscription.updateMany).not.toHaveBeenCalled()
  })

  it("mark-checked with step-up → 200 and the flag flipped", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockDb.subscription.findUniqueOrThrow.mockResolvedValue(
      makeSubscription({ providerCancelConfirmed: true })
    )
    const res = await markCheckedPOST(
      post("sub-1", "mark-force-cancel-checked", {
        reason: "Checked at Stripe",
      }),
      { params: Promise.resolve({ subscriptionId: "sub-1" }) }
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.providerCancelConfirmed).toBe(true)
  })

  it("force-cancel without step-up → 403 (the 403 the dialog's force mutation sees)", async () => {
    // No provider on the row: no provider call happens before the
    // step-up guard, so the 403 is proven without any network.
    mockDb.subscription.findUnique.mockResolvedValue(
      makeSubscription({
        status: "ACTIVE",
        provider: null,
        providerSubscriptionId: null,
      })
    )
    mockRequireStepUp.mockRejectedValueOnce(
      new ApiError("Step-up re-authentication is required.", 403)
    )
    const res = await forceCancelPOST(
      post("sub-1", "force-cancel", { reason: "Provider stuck" }),
      { params: Promise.resolve({ subscriptionId: "sub-1" }) }
    )
    expect(res.status).toBe(403)
    expect(mockDb.subscription.updateMany).not.toHaveBeenCalled()
  })
})

// ─── Static guards: CancelDialog force action ─────────────────────────

const DIALOGS_PATH =
  "apps/admin/components/admin/subscriptions-table/subscription-dialogs.tsx"
const QUERIES_PATH = "packages/modules/plans/src/queries.ts"

describe("CancelDialog force action — wiring", () => {
  it("offers force-cancel only after a 502 and only to force-cancel holders", () => {
    const src = read(DIALOGS_PATH)
    // The 502 catch arms the offer; the dialog stays open.
    expect(src).toContain("err.status === 502")
    expect(src).toContain("setForceOffer(true)")
    // Both conditions gate the callout + button — never one alone.
    expect(src).toContain("forceOffer && canForceCancel")
    // The prop exists and defaults to hidden.
    expect(src).toContain("canForceCancel?: boolean")
    expect(src).toContain("canForceCancel = false")
  })

  it("shows the owner warning verbatim as a destructive callout above the force button", () => {
    const src = read(DIALOGS_PATH)
    expect(src).toContain('t("forceCancelWarning")')
    expect(src).toContain('role="alert"')
    expect(src).toContain("border-destructive/50 bg-destructive/10")
    expect(src).toContain('t("forceCancelSubmit")')
  })

  it("runs the force action only after the shared StepUpDialog verifies, with the mandatory reason", () => {
    const src = read(DIALOGS_PATH)
    expect(src).toContain("StepUpDialog")
    expect(src).toContain("onVerified={() => void confirmForce()}")
    expect(src).toContain("useForceCancelSubscription(subscriptionId)")
    expect(src).toContain('t("toastForceCanceled")')
    // Reason is mandatory for force-cancel: the button stays disabled
    // while the (already mandatory) reason input is empty.
    expect(src).toContain('reason.trim() === ""')
  })

  it("both cancel homes pass the capability signal — never a raw role string", () => {
    const table = read("apps/admin/components/admin/subscriptions-table.tsx")
    const tab = read("apps/admin/components/admin/user-package-tab.tsx")
    for (const src of [table, tab]) {
      expect(src).toContain(
        'canForceCancel={adminCan(actorRole, "MANAGE_FORCE_CANCEL")}'
      )
      // No ad-hoc `adminRole === "SUPER_ADMIN"` check: adminCan covers
      // the owner too, and a raw check would hide the button from them.
      expect(src).not.toContain('adminRole === "SUPER_ADMIN"')
    }
  })

  it("the normal cancel path is untouched: still MANAGE_SUBSCRIPTIONS, no force route", () => {
    const cancelRoute = read(
      "apps/api/app/api/v1/admin/subscriptions/[subscriptionId]/cancel/route.ts"
    )
    expect(cancelRoute).toContain('"MANAGE_SUBSCRIPTIONS"')
    expect(cancelRoute).toContain("cancelSubscription(")
    expect(cancelRoute).not.toContain("force-cancel")
    expect(cancelRoute).not.toContain("MANAGE_FORCE_CANCEL")
  })
})

describe("force-cancel locale copy", () => {
  it("warning + button + toast exist in en + ur, warning verbatim", () => {
    for (const locale of ["en", "ur"]) {
      const keys = readJson(
        `packages/i18n/locales/${locale}/admin/subscriptions.json`
      )
      expect(keys.forceCancelWarning, `${locale} forceCancelWarning`).toBe(
        locale === "en"
          ? "Charges may continue at the provider."
          : "پرووائیڈر پر چارج جاری رہ سکتا ہے۔"
      )
      // The button label itself must contain "Force" (en) so it can
      // never be mistaken for the normal cancel.
      expect(keys.forceCancelSubmit, `${locale} forceCancelSubmit`).toBe(
        locale === "en"
          ? "Force cancel subscription"
          : "فورس سبسکرپشن منسوخ کریں"
      )
      expect(keys.toastForceCanceled, `${locale} toastForceCanceled`).toBe(
        locale === "en"
          ? "Subscription force-canceled."
          : "سبسکرپشن فورس منسوخ کر دی گئی۔"
      )
    }
  })
})

describe("force-cancel hooks", () => {
  it("useForceCancelSubscription posts the reason to the force-cancel route", () => {
    const src = read(QUERIES_PATH)
    expect(src).toContain("export function useForceCancelSubscription")
    expect(src).toContain("/force-cancel")
    expect(src).toContain("ForceCancelSubscriptionInput")
  })

  it("useMarkForceCancelChecked posts the reason to the mark-checked route", () => {
    const src = read(QUERIES_PATH)
    expect(src).toContain("export function useMarkForceCancelChecked")
    expect(src).toContain("/mark-force-cancel-checked")
    expect(src).toContain("MarkForceCancelCheckedInput")
  })
})

// ─── Static guards: Jobs-page "needs provider check" list ────────────

const JOBS_PAGE_PATH = "apps/admin/app/admin/jobs/page.tsx"
const JOBS_TABLE_PATH =
  "apps/admin/components/admin/jobs-force-cancel-table.tsx"

describe("Jobs-page needs-provider-check list — wiring", () => {
  it("the Jobs page fetches the list server-side and renders the new section", () => {
    const src = read(JOBS_PAGE_PATH)
    expect(src).toContain("listUnconfirmedForceCancels(session)")
    expect(src).toContain("JobsForceCancelTable")
    expect(src).toContain('t("checkTitle")')
    expect(src).toContain('t("checkDescription")')
    expect(src).toContain("canManage={canManage}")
  })

  it("the list renders every required field + the provider link + the gated mark-checked action", () => {
    const src = read(JOBS_TABLE_PATH)
    for (const key of [
      "checkColSubscription",
      "checkColUser",
      "checkColProvider",
      "checkColProviderSubscription",
      "checkColReason",
      "checkColForcedAt",
      "checkColLastError",
    ]) {
      expect(src, key).toContain(`t("${key}")`)
    }
    expect(src).toContain('t("checkProviderLink")')
    expect(src).toContain('target="_blank"')
    expect(src).toContain("providerDashboardUrl")
    // Mark-checked is MANAGE_JOBS-gated in the UI (service is the
    // real gate) and runs through the shared StepUpDialog first.
    expect(src).toContain("canManage")
    expect(src).toContain('t("checkMarkChecked")')
    expect(src).toContain("useMarkForceCancelChecked")
    expect(src).toContain("StepUpDialog")
    expect(src).toContain("onVerified=")
  })

  it("the check-section keys exist in en + ur", () => {
    for (const locale of ["en", "ur"]) {
      const keys = readJson(`packages/i18n/locales/${locale}/admin/jobs.json`)
      expect(keys.checkTitle, `${locale} checkTitle`).toBe(
        locale === "en" ? "Needs provider check" : "پرووائیڈر جانچ درکار"
      )
      expect(keys.checkDescription, `${locale} checkDescription`).toContain(
        locale === "en" ? "provider did not confirm" : "پرووائیڈر"
      )
      expect(keys.checkMarkChecked, `${locale} checkMarkChecked`).toBe(
        locale === "en" ? "Mark checked" : "چیک شدہ نشان زد کریں"
      )
      expect(keys.checkProviderLink, `${locale} checkProviderLink`).toBe(
        locale === "en" ? "View at provider" : "پرووائیڈر پر دیکھیں"
      )
      expect(keys.checkEmptyTitle, `${locale} checkEmptyTitle`).toBeDefined()
      expect(keys.checkToast, `${locale} checkToast`).toBeDefined()
    }
  })

  it("the background reconciliation job is NOT built (list only, per plan §2.3 D7)", () => {
    const cron = read("packages/modules/cron/src/service.ts")
    expect(cron).not.toContain("forceCancel")
    expect(cron).not.toContain("providerCancelConfirmed")
    expect(cron).not.toContain("markForceCancelChecked")
  })

  it("the mark-checked route is thin: MANAGE_JOBS + rate limit + schema + service", () => {
    const src = read(
      "apps/api/app/api/v1/admin/subscriptions/[subscriptionId]/mark-force-cancel-checked/route.ts"
    )
    expect(src).toContain('requireAdminApi("MANAGE_JOBS")')
    expect(src).toContain("enforceAdminApiRateLimit")
    expect(src).toContain("MarkForceCancelCheckedSchema")
    expect(src).toContain("markForceCancelChecked(")
    expect(src.split("\n").length).toBeLessThanOrEqual(60)
  })
})
