// ADM-036 (decisions follow-up, 2026-12-06) — HTTP-level regression
// test: GET /api/v1/admin/users/[userId]/subscription must return the
// EFFECTIVE entitlements (overrides merged), not the plan version's raw
// values. The service-level case already lives in
// tests/plans.test.ts:696; this file proves the same property through
// the route handler, with the real getUserSubscription service and a
// mocked Prisma client. No test hits the real DB.
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AdminSession } from "@sendcms/auth"

const mockSession: AdminSession = {
  user: {
    id: "admin-1",
    name: "Admin",
    email: "admin@csofts.com",
    image: null,
    platformRole: "PLATFORM_OWNER",
    status: "ACTIVE",
    adminRole: null,
    emailVerified: true,
  },
  session: {
    id: "sess-1",
    userId: "admin-1",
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

const mockDb = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  subscription: { findFirst: vi.fn() },
  entitlementOverride: { findMany: vi.fn() },
  // Not on this path when the user has an active subscription; present
  // only so an unexpected call fails loudly instead of on `undefined`.
  plan: { findFirst: vi.fn() },
}))
vi.mock("@sendcms/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sendcms/database")>()
  return { ...actual, db: mockDb }
})

import { NextRequest } from "next/server"
import { GET } from "../apps/api/app/api/v1/admin/users/[userId]/subscription/route"
import {
  FREE_PLAN_V1_ENTITLEMENTS,
  type PlanEntitlements,
} from "@sendcms/plans/validators"

const userId = "user-1"

// Plan v2 (Pro): FORMS 10, DOMAINS 5 — the raw values the override
// must beat.
const proEntitlements: PlanEntitlements = {
  ...FREE_PLAN_V1_ENTITLEMENTS,
  forms: 10,
  domains: 5,
  submissionsPerMonth: 1000,
  apiKeys: 25,
  aiRequestsPerDay: 500,
  mcpRequestsPerMinute: 300,
  mcpRequestsPerHour: 5000,
  features: ["priority-support"],
}

function makeSubscription() {
  return {
    id: "sub-1",
    userId,
    user: { id: userId, name: "Customer", email: "customer@example.com" },
    planId: "plan-2",
    plan: { id: "plan-2", name: "Pro", slug: "pro" },
    planVersionId: "version-2",
    planVersion: {
      id: "version-2",
      planId: "plan-2",
      plan: { name: "Pro" },
      version: 2,
      status: "PUBLISHED",
      priceAmount: 1999,
      priceCurrency: "USD",
      billingInterval: "MONTHLY",
      trialDays: 0,
      entitlements: proEntitlements,
      changeReason: null,
      publishedAt: new Date("2026-11-01T00:00:00Z"),
      createdById: null,
      createdAt: new Date("2026-11-01T00:00:00Z"),
      updatedAt: new Date("2026-11-01T00:00:00Z"),
    },
    status: "ACTIVE",
    provider: null,
    providerSubscriptionId: null,
    currentPeriodStart: new Date("2026-11-01T00:00:00Z"),
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    updatedAt: new Date("2026-11-01T00:00:00Z"),
  }
}

function get(userIdParam: string) {
  return new NextRequest(
    `http://localhost:3001/api/v1/admin/users/${userIdParam}/subscription`,
    { method: "GET" }
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDb.user.findUnique.mockResolvedValue({ id: userId, status: "ACTIVE" })
  mockDb.subscription.findFirst.mockResolvedValue(makeSubscription())
  mockDb.entitlementOverride.findMany.mockResolvedValue([])
})

describe("ADM-036 GET /users/[userId]/subscription (HTTP)", () => {
  it("returns the effective entitlements: a FORMS override of 5 beats the plan value of 10", async () => {
    mockDb.entitlementOverride.findMany.mockResolvedValue([
      { meter: "FORMS", value: 5 },
    ])

    const res = await GET(get(userId), {
      params: Promise.resolve({ userId }),
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.planVersionId).toBe("version-2")
    expect(body.entitlements.forms).toBe(5)
    expect(body.entitlements.domains).toBe(5)
  })

  it("returns the plan values when no override exists (baseline)", async () => {
    const res = await GET(get(userId), {
      params: Promise.resolve({ userId }),
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.entitlements.forms).toBe(10)
    expect(body.entitlements.domains).toBe(5)
  })
})
