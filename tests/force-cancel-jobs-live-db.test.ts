// Force-cancel reconciliation list — LIVE-DB tests (decisions-followup
// plan §2.3 D7, Stream D).
//
// These run against a REAL Postgres — the mocked suite cannot prove the
// Jobs-page list query, the index use, the mark-checked flag flip, or
// the audit rows. They are SKIPPED unless FORCE_CANCEL_JOBS_LIVE_DB=1
// and DATABASE_URL points at the dedicated scratch database:
// sendcms_df_d. The tests create their own owner, plan, subscription
// and audit rows, and then delete them, and assert the table counts
// return to baseline afterwards.
//
// Run: FORCE_CANCEL_JOBS_LIVE_DB=1 DATABASE_URL='postgresql://root@localhost/sendcms_df_d?host=/var/run/postgresql' \
//   pnpm vitest run tests/force-cancel-jobs-live-db.test.ts
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { db } from "@sendcms/database"
import type { AdminSession } from "@sendcms/auth"
import {
  forceCancelSubscription,
  listUnconfirmedForceCancels,
  markForceCancelChecked,
} from "@sendcms/plans"
import { FREE_PLAN_V1_ENTITLEMENTS } from "@sendcms/plans/validators"

const enabled =
  process.env.FORCE_CANCEL_JOBS_LIVE_DB === "1" &&
  (process.env.DATABASE_URL ?? "").includes("sendcms_df_d")
const run = `fcj${Date.now().toString(36)}${Math.random()
  .toString(36)
  .slice(2, 6)}`

const refusingProvider = async () => ({
  canceledAtProvider: false,
  immediate: false,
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
  "force-cancel Jobs list — live DB (Postgres, scratch database)",
  () => {
    let owner: { id: string; name: string; email: string }
    let actor: AdminSession
    let planId: string
    let versionId: string
    let subId: string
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
          name: "Force Cancel Jobs Owner",
          email: `force-cancel-jobs-${run}@example.com`,
          emailVerified: true,
          platformRole: "PLATFORM_OWNER",
          status: "ACTIVE",
        },
      })
      actor = makeSession(owner)
      const plan = await db.plan.create({
        data: {
          name: `Force Cancel Jobs Plan ${run}`,
          slug: `force-cancel-jobs-${run}`,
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
      if (subId) {
        await db.auditLog.deleteMany({ where: { resourceId: subId } })
        await db.subscription.deleteMany({ where: { id: subId } })
      }
      await db.auditLog.deleteMany({ where: { userId: owner.id } })
      await db.user.delete({ where: { id: owner.id } })
      await db.plan.delete({ where: { id: planId } })
      expect(await db.user.count()).toBe(baseline.user)
      expect(await db.plan.count()).toBe(baseline.plan)
      expect(await db.subscription.count()).toBe(baseline.subscription)
      expect(await db.auditLog.count()).toBe(baseline.auditLog)
    }, 30_000)

    it("the list starts empty", { timeout: 30_000 }, async () => {
      expect(await listUnconfirmedForceCancels(actor)).toEqual([])
    })

    it(
      "force-cancel after refusal: the row lists with reason, error, link, forced-at",
      { timeout: 30_000 },
      async () => {
        const sub = await makeSubscription()
        subId = sub.id
        await makeStepUp()
        const before = Date.now()
        await forceCancelSubscription(
          actor,
          sub.id,
          { reason: "Provider stuck, customer charged twice" },
          { cancelAtProvider: refusingProvider }
        )

        const rows = await listUnconfirmedForceCancels(actor)
        expect(rows.map((r) => r.id)).toContain(sub.id)
        const row = rows.find((r) => r.id === sub.id)!
        expect(row.provider).toBe("STRIPE")
        expect(row.providerSubscriptionId).toBe(sub.providerSubscriptionId)
        expect(row.reason).toBe("Provider stuck, customer charged twice")
        expect(row.providerLastError).toMatch(/did not confirm/)
        expect(row.providerDashboardUrl).toBe(
          `https://dashboard.stripe.com/subscriptions/${sub.providerSubscriptionId}`
        )
        // Forced-at is the subscription's updatedAt — fresh, and the
        // row's updatedAt matches the DB row (TZ-safe epoch compare).
        const dbRow = await db.subscription.findUniqueOrThrow({
          where: { id: sub.id },
        })
        expect(row.forcedAt.getTime()).toBe(dbRow.updatedAt.getTime())
        expect(Date.now() - row.forcedAt.getTime()).toBeLessThan(5 * 60_000)
        expect(row.forcedAt.getTime()).toBeGreaterThanOrEqual(before)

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
      "mark-checked without step-up → 403 and the row stays listed",
      { timeout: 30_000 },
      async () => {
        await expect(
          markForceCancelChecked(actor, subId, {
            reason: "Checked at Stripe",
          })
        ).rejects.toMatchObject({ status: 403 })
        const rows = await listUnconfirmedForceCancels(actor)
        expect(rows.map((r) => r.id)).toContain(subId)
      }
    )

    it(
      "mark-checked with step-up → flag true, list empty, audited UPDATE",
      { timeout: 30_000 },
      async () => {
        await makeStepUp()
        const result = await markForceCancelChecked(actor, subId, {
          reason: "Checked at Stripe — canceled there",
        })
        expect(result.status).toBe("CANCELED")
        expect(result.providerCancelConfirmed).toBe(true)

        const dbRow = await db.subscription.findUniqueOrThrow({
          where: { id: subId },
        })
        expect(dbRow.providerCancelConfirmed).toBe(true)
        expect(await listUnconfirmedForceCancels(actor)).toEqual([])

        const audit = await db.auditLog.findFirst({
          where: { resourceType: "SUBSCRIPTION", resourceId: subId },
          orderBy: { createdAt: "desc" },
        })
        expect(audit).not.toBeNull()
        expect(audit!.userId).toBe(owner.id)
        expect(audit!.action).toBe("UPDATE")
        expect(audit!.reason).toBe("Checked at Stripe — canceled there")
        const detail = audit!.detail as Record<string, unknown>
        expect(detail.event).toBe("subscription-force-cancel-checked")
        expect(detail.provider).toBe("STRIPE")
        expect(detail.providerSubscriptionId).toBe(dbRow.providerSubscriptionId)
        expect(detail.reason).toBe("Checked at Stripe — canceled there")
      }
    )

    it(
      "mark-checked again → 409 (already confirmed)",
      { timeout: 30_000 },
      async () => {
        await makeStepUp()
        await expect(
          markForceCancelChecked(actor, subId, {
            reason: "Checked again",
          })
        ).rejects.toMatchObject({ status: 409 })
      }
    )
  }
)
