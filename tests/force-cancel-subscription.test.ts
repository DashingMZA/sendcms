// Force-cancel subscriptions (decisions-followup plan §2.3) with a
// mocked Prisma client. No test hits the real DB.
//
// Fail-first: every case fails on the old tree — forceCancelSubscription
// and ForceCancelSubscriptionSchema do not exist there.
import { beforeEach, describe, expect, it, vi } from "vitest"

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
    // DB-025: the force-cancel write is a conditional updateMany —
    // exactly one row while it still holds a live status.
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
  subscriptionEvent: {
    create: vi.fn(),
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
import { cancelSubscription, forceCancelSubscription } from "@sendcms/plans"
import { ForceCancelSubscriptionSchema } from "@sendcms/plans/validators"
import { ApiError } from "@sendcms/api-client"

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

function makeSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    userId,
    user: { id: userId, name: "Customer", email: "customer@example.com" },
    planId: "plan-1",
    plan: { id: "plan-1", name: "Free", slug: "free" },
    planVersionId: "version-1",
    planVersion: {
      id: "version-1",
      version: 1,
      planId: "plan-1",
      plan: { name: "Free" },
      priceAmount: null,
      priceCurrency: "USD",
      billingInterval: "MONTHLY",
      trialDays: 0,
    },
    status: "ACTIVE",
    currentPeriodStart: new Date("2026-11-01T00:00:00Z"),
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    provider: "STRIPE",
    providerSubscriptionId: "sub_123",
    providerCancelConfirmed: true,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    updatedAt: new Date("2026-11-01T00:00:00Z"),
    ...overrides,
  }
}

const refusingProvider = vi.fn(async () => ({
  canceledAtProvider: false,
  immediate: false,
}))
const confirmingProvider = vi.fn(async () => ({
  canceledAtProvider: true,
  immediate: true,
}))
const gumroadProvider = vi.fn(async () => {
  throw new ApiError(
    "Gumroad has no subscription-cancel API, so this subscription cannot be canceled at the provider.",
    502
  )
})

beforeEach(() => {
  vi.clearAllMocks()
  mockDb.subscription.updateMany.mockResolvedValue({ count: 1 })
})

describe("ForceCancelSubscriptionSchema", () => {
  it("requires a non-empty reason (missing reason → 422 at the route)", () => {
    expect(ForceCancelSubscriptionSchema.safeParse({}).success).toBe(false)
    expect(
      ForceCancelSubscriptionSchema.safeParse({ reason: "   " }).success
    ).toBe(false)
    expect(
      ForceCancelSubscriptionSchema.safeParse({ reason: "a".repeat(501) })
        .success
    ).toBe(false)
  })

  it("accepts a trimmed reason and offers no cancelAtPeriodEnd", () => {
    const parsed = ForceCancelSubscriptionSchema.safeParse({
      reason: "  Provider stuck  ",
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.reason).toBe("Provider stuck")
      expect("cancelAtPeriodEnd" in parsed.data).toBe(false)
    }
  })
})

describe("forceCancelSubscription", () => {
  it("leaves the normal cancel strict: provider refusal still 502s", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    await expect(
      cancelSubscription(
        ownerActor(),
        "sub-1",
        {},
        {
          cancelAtProvider: refusingProvider,
        }
      )
    ).rejects.toMatchObject({ status: 502 })
    expect(mockDb.subscription.updateMany).not.toHaveBeenCalled()
    expect(mockDb.subscriptionEvent.create).not.toHaveBeenCalled()
  })

  it("force-cancels after provider refusal: CANCELED + flag false + forced audit", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockDb.subscription.findUniqueOrThrow.mockResolvedValue(
      makeSubscription({ status: "CANCELED", providerCancelConfirmed: false })
    )

    const result = await forceCancelSubscription(
      superAdminActor(),
      "sub-1",
      { reason: "Provider stuck, customer charged twice" },
      { cancelAtProvider: refusingProvider }
    )

    expect(result.status).toBe("CANCELED")
    expect(result.providerCancelConfirmed).toBe(false)
    expect(refusingProvider).toHaveBeenCalledTimes(1)
    expect(mockDb.subscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "sub-1" }),
        data: {
          status: "CANCELED",
          cancelAtPeriodEnd: false,
          providerCancelConfirmed: false,
        },
      })
    )
    expect(mockDb.subscriptionEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "CANCELED",
          reason: expect.stringContaining("Force-cancel"),
        }),
      })
    )
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: adminId,
        action: "CANCEL",
        resourceType: "SUBSCRIPTION",
        resourceId: "sub-1",
        reason: "Provider stuck, customer charged twice",
        detail: expect.objectContaining({
          event: "subscription-force-canceled",
          forced: true,
          providerCancelConfirmed: false,
          provider: "STRIPE",
          providerSubscriptionId: "sub_123",
          providerLastError: expect.stringContaining(
            "did not confirm the cancellation"
          ),
          reason: "Provider stuck, customer charged twice",
        }),
      })
    )
  })

  it("behaves exactly like a normal cancel when the provider confirms", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockDb.subscription.findUniqueOrThrow.mockResolvedValue(
      makeSubscription({ status: "CANCELED", providerCancelConfirmed: true })
    )

    const result = await forceCancelSubscription(
      superAdminActor(),
      "sub-1",
      { reason: "Provider stuck" },
      { cancelAtProvider: confirmingProvider }
    )

    expect(result.status).toBe("CANCELED")
    expect(result.providerCancelConfirmed).toBe(true)
    expect(mockDb.subscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          status: "CANCELED",
          cancelAtPeriodEnd: false,
          providerCancelConfirmed: true,
        },
      })
    )
    expect(mockDb.subscriptionEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "CANCELED",
          reason: "Provider stuck",
        }),
      })
    )
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          event: "subscription-canceled",
          providerCanceled: true,
        }),
      })
    )
  })

  it("force-cancels a Gumroad subscription (no cancel API) and records it", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(
      makeSubscription({
        provider: "GUMROAD",
        providerSubscriptionId: "gum_123",
      })
    )
    mockDb.subscription.findUniqueOrThrow.mockResolvedValue(
      makeSubscription({
        status: "CANCELED",
        provider: "GUMROAD",
        providerSubscriptionId: "gum_123",
        providerCancelConfirmed: false,
      })
    )

    const result = await forceCancelSubscription(
      ownerActor(),
      "sub-1",
      { reason: "Gumroad has no cancel API" },
      { cancelAtProvider: gumroadProvider }
    )

    expect(result.status).toBe("CANCELED")
    expect(result.providerCancelConfirmed).toBe(false)
    expect(gumroadProvider).toHaveBeenCalledTimes(1)
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          event: "subscription-force-canceled",
          provider: "GUMROAD",
          providerLastError: expect.stringContaining(
            "Gumroad has no subscription-cancel API"
          ),
          providerHasCancelApi: false,
        }),
      })
    )
  })

  it("refuses a MANAGER (no MANAGE_FORCE_CANCEL) with 403", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())

    await expect(
      forceCancelSubscription(
        managerActor(),
        "sub-1",
        { reason: "x" },
        {
          cancelAtProvider: refusingProvider,
        }
      )
    ).rejects.toMatchObject({ status: 403 })
    expect(refusingProvider).not.toHaveBeenCalled()
    expect(mockDb.subscription.updateMany).not.toHaveBeenCalled()
  })

  it("refuses an empty reason in the service with 400", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())

    await expect(
      forceCancelSubscription(
        superAdminActor(),
        "sub-1",
        { reason: "  " },
        {
          cancelAtProvider: refusingProvider,
        }
      )
    ).rejects.toMatchObject({ status: 400 })
    expect(refusingProvider).not.toHaveBeenCalled()
    expect(mockDb.subscription.updateMany).not.toHaveBeenCalled()
  })

  it("refuses a missing subscription with 404 and an already-canceled one with 409", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(null)
    await expect(
      forceCancelSubscription(
        superAdminActor(),
        "sub-1",
        { reason: "x" },
        {
          cancelAtProvider: refusingProvider,
        }
      )
    ).rejects.toMatchObject({ status: 404 })

    mockDb.subscription.findUnique.mockResolvedValue(
      makeSubscription({ status: "CANCELED" })
    )
    await expect(
      forceCancelSubscription(
        superAdminActor(),
        "sub-1",
        { reason: "x" },
        {
          cancelAtProvider: refusingProvider,
        }
      )
    ).rejects.toMatchObject({ status: 409 })
    expect(refusingProvider).not.toHaveBeenCalled()
  })

  it("refuses without step-up with 403 and writes nothing", async () => {
    mockDb.subscription.findUnique.mockResolvedValue(makeSubscription())
    mockRequireStepUp.mockRejectedValueOnce(
      new ApiError("Step-up verification required.", 403)
    )

    await expect(
      forceCancelSubscription(
        superAdminActor(),
        "sub-1",
        { reason: "x" },
        {
          cancelAtProvider: refusingProvider,
        }
      )
    ).rejects.toMatchObject({ status: 403 })
    // The provider attempt happens first; the local write is gated
    // on step-up, so nothing local changes.
    expect(refusingProvider).toHaveBeenCalledTimes(1)
    expect(mockDb.subscription.updateMany).not.toHaveBeenCalled()
    expect(mockDb.subscriptionEvent.create).not.toHaveBeenCalled()
    expect(mockLogAudit).not.toHaveBeenCalled()
  })
})
