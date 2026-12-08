// Force-cancel — LIVE-DB tests (decisions-followup plan §2.3/§4).
//
// These run against a REAL Postgres — the mocked suite cannot prove
// the migration, the partial-index behaviour, or the Jobs-page list
// query. They are SKIPPED unless FORCE_CANCEL_LIVE_DB=1 and
// DATABASE_URL points at the dedicated scratch database: they create
// and then delete their own users, plans, subscriptions and audit
// rows, and assert the table counts return to baseline afterwards.
//
// Run: FORCE_CANCEL_LIVE_DB=1 DATABASE_URL='postgresql://root@localhost/sendcms_df_b_fresh?host=/var/run/postgresql' \
//   pnpm vitest run tests/force-cancel-subscription-live-db.test.ts
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { db } from "@sendcms/database"
import type { AdminSession } from "@sendcms/auth"
import { cancelSubscription, forceCancelSubscription } from "@sendcms/plans"
import { FREE_PLAN_V1_ENTITLEMENTS } from "@sendcms/plans/validators"

const enabled =
  process.env.FORCE_CANCEL_LIVE_DB === "1" &&
  (process.env.DATABASE_URL ?? "").includes("sendcms_df_b_fresh")
const run = `fc${Date.now().toString(36)}${Math.random()
  .toString(36)
  .slice(2, 6)}`

const refusingProvider = async () => ({
  canceledAtProvider: false,
  immediate: false,
})
const confirmingProvider = async () => ({
  canceledAtProvider: true,
  immediate: true,
})

function makeSession(user: {
  id: string
  name: string
  email: string
}): AdminSession {
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      image: null,
      platformRole: "PLATFORM_OWNER",
      status: "ACTIVE",
      adminRole: null,
      emailVerified: true,
    },
    session: {
      id: `sess-${run}`,
      userId: user.id,
      expiresAt: new Date(Date.now() + 3600_000),
    },
  }
}

describe.skipIf(!enabled)(
  "force-cancel — live DB (Postgres, scratch database)",
  () => {
    let owner: { id: string; name: string; email: string }
    let actor: AdminSession
    let planId: string
    let versionId: string
    let baseline: Record<string, number>

    async function makeStepUp() {
      await db.stepUpVerification.create({
        data: {
          userId: owner.id,
          action: null,
          expiresAt: new Date(Date.now() + 10 * 60_000),
        },
      })
    }

    async function makeSubscription(overrides: Record<string, unknown> = {}) {
      return db.subscription.create({
        data: {
          userId: owner.id,
          planId,
          planVersionId: versionId,
          status: "ACTIVE",
          provider: "STRIPE",
          providerSubscriptionId: `sub_${run}_${Math.random()
            .toString(36)
            .slice(2, 8)}`,
          ...overrides,
        },
      })
    }

    beforeAll(async () => {
      baseline = {
        user: await db.user.count(),
        plan: await db.plan.count(),
        subscription: await db.subscription.count(),
        auditLog: await db.auditLog.count(),
      }
      owner = await db.user.create({
        data: {
          name: "Force Cancel Owner",
          email: `force-cancel-${run}@example.com`,
          emailVerified: true,
          platformRole: "PLATFORM_OWNER",
          status: "ACTIVE",
        },
      })
      actor = makeSession(owner)
      const plan = await db.plan.create({
        data: {
          name: `Force Cancel Plan ${run}`,
          slug: `force-cancel-${run}`,
          kind: "PAID",
          status: "PUBLISHED",
        },
      })
      planId = plan.id
      const version = await db.planVersion.create({
        data: {
          planId,
          version: 1,
          status: "PUBLISHED",
          priceAmount: 1000,
          priceCurrency: "USD",
          billingInterval: "MONTHLY",
          entitlements: FREE_PLAN_V1_ENTITLEMENTS,
        },
      })
      versionId = version.id
    }, 30_000)

    afterAll(async () => {
      await db.auditLog.deleteMany({ where: { userId: owner.id } })
      await db.user.delete({ where: { id: owner.id } })
      await db.plan.delete({ where: { id: planId } })
      expect(await db.user.count()).toBe(baseline.user)
      expect(await db.plan.count()).toBe(baseline.plan)
      expect(await db.subscription.count()).toBe(baseline.subscription)
      expect(await db.auditLog.count()).toBe(baseline.auditLog)
    }, 30_000)

    it(
      "normal cancel still 502s after a provider refusal (unchanged)",
      { timeout: 30_000 },
      async () => {
        const sub = await makeSubscription()
        await expect(
          cancelSubscription(
            actor,
            sub.id,
            { reason: "stuck" },
            {
              cancelAtProvider: refusingProvider,
            }
          )
        ).rejects.toMatchObject({ status: 502 })
        const row = await db.subscription.findUniqueOrThrow({
          where: { id: sub.id },
        })
        expect(row.status).toBe("ACTIVE")
        expect(row.providerCancelConfirmed).toBe(true)
        await db.subscription.delete({ where: { id: sub.id } })
      }
    )

    it(
      "force-cancel after refusal: CANCELED + flag false + forced audit, listable",
      { timeout: 30_000 },
      async () => {
        const sub = await makeSubscription()
        await makeStepUp()
        const result = await forceCancelSubscription(
          actor,
          sub.id,
          { reason: "Provider stuck, customer charged twice" },
          { cancelAtProvider: refusingProvider }
        )
        expect(result.status).toBe("CANCELED")
        expect(result.providerCancelConfirmed).toBe(false)

        const row = await db.subscription.findUniqueOrThrow({
          where: { id: sub.id },
        })
        expect(row.status).toBe("CANCELED")
        expect(row.providerCancelConfirmed).toBe(false)

        // The audit row is the source of truth for "forced": actor,
        // reason, provider error, and a fresh timestamp.
        const audit = await db.auditLog.findFirst({
          where: { resourceType: "SUBSCRIPTION", resourceId: sub.id },
          orderBy: { createdAt: "desc" },
        })
        expect(audit).not.toBeNull()
        expect(audit!.userId).toBe(owner.id)
        expect(audit!.action).toBe("CANCEL")
        expect(audit!.reason).toBe("Provider stuck, customer charged twice")
        expect(Date.now() - audit!.createdAt.getTime()).toBeLessThan(5 * 60_000)
        const detail = audit!.detail as Record<string, unknown>
        expect(detail.event).toBe("subscription-force-canceled")
        expect(detail.forced).toBe(true)
        expect(detail.providerCancelConfirmed).toBe(false)
        expect(detail.provider).toBe("STRIPE")
        expect(detail.providerSubscriptionId).toBe(row.providerSubscriptionId)
        expect(detail.providerLastError).toMatch(/did not confirm/)
        expect(detail.reason).toBe("Provider stuck, customer charged twice")

        // The Jobs-page reconciliation list query finds the row.
        const needsCheck = await db.subscription.findMany({
          where: { status: "CANCELED", providerCancelConfirmed: false },
        })
        expect(needsCheck.map((r) => r.id)).toContain(sub.id)

        // The list query uses the new composite index (not a scan).
        const explained = (await db.$queryRaw`
        EXPLAIN SELECT "id" FROM "Subscription"
        WHERE "status" = 'CANCELED' AND "providerCancelConfirmed" = false
      `) as { "QUERY PLAN": string }[]
        const plan = explained.map((r) => r["QUERY PLAN"]).join("\n")
        expect(plan).toContain("Index Scan")
        expect(plan).toContain(
          "Subscription_status_providerCancelConfirmed_idx"
        )
      }
    )

    it(
      "provider confirms → behaves as a normal cancel (flag stays true)",
      { timeout: 30_000 },
      async () => {
        const sub = await makeSubscription()
        await makeStepUp()
        const result = await forceCancelSubscription(
          actor,
          sub.id,
          { reason: "Provider confirmed on retry" },
          { cancelAtProvider: confirmingProvider }
        )
        expect(result.status).toBe("CANCELED")
        expect(result.providerCancelConfirmed).toBe(true)
        const audit = await db.auditLog.findFirst({
          where: { resourceType: "SUBSCRIPTION", resourceId: sub.id },
          orderBy: { createdAt: "desc" },
        })
        expect((audit!.detail as Record<string, unknown>).event).toBe(
          "subscription-canceled"
        )
      }
    )

    it(
      "partial unique index Subscription_single_active_idx is unaffected",
      { timeout: 30_000 },
      async () => {
        // The index definition still carries its predicate.
        const indexes = (await db.$queryRaw`
        SELECT indexdef FROM pg_indexes
        WHERE indexname = 'Subscription_single_active_idx'
      `) as { indexdef: string }[]
        expect(indexes).toHaveLength(1)
        expect(indexes[0].indexdef).toContain("status")
        expect(indexes[0].indexdef).toContain("ACTIVE")
        expect(indexes[0].indexdef).toContain("TRIALING")
        expect(indexes[0].indexdef).toContain("PAST_DUE")

        // A force-cancelled (CANCELED) row does not block a new ACTIVE
        // row for the same user; a second ACTIVE row still violates it.
        const active = await makeSubscription()
        expect(active.status).toBe("ACTIVE")
        await expect(makeSubscription()).rejects.toMatchObject({
          code: "P2002",
        })
        await db.subscription.delete({ where: { id: active.id } })
      }
    )

    it(
      "force-cancel without step-up is refused with 403 and writes nothing",
      { timeout: 30_000 },
      async () => {
        const sub = await makeSubscription()
        await expect(
          forceCancelSubscription(
            actor,
            sub.id,
            { reason: "no step-up row" },
            { cancelAtProvider: refusingProvider }
          )
        ).rejects.toMatchObject({ status: 403 })
        const row = await db.subscription.findUniqueOrThrow({
          where: { id: sub.id },
        })
        expect(row.status).toBe("ACTIVE")
        await db.subscription.delete({ where: { id: sub.id } })
      }
    )
  }
)
