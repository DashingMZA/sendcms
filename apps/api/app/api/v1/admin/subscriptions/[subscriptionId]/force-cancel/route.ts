import { NextRequest } from "next/server"
import { requireAdminApi } from "@/lib/require-admin-api"
import { enforceAdminApiRateLimit } from "@/lib/rate-limit"
import { cancelSubscriptionAtProvider } from "@sendcms/billing"
import { forceCancelSubscription } from "@sendcms/plans"
import { ForceCancelSubscriptionSchema } from "@sendcms/plans/validators"
import {
  handleApiError,
  ok,
  validationErrorResponse,
} from "@sendcms/api-client"

// Decisions follow-up (2026-12-06, owner-approved force-cancel):
// a SEPARATE route from the normal cancel — never a force flag on
// it — so the strict default flow keeps its own capability gate
// (MANAGE_SUBSCRIPTIONS), audit shape, and 502-on-provider-refusal.
// Force-cancel is SUPER_ADMIN + owner only (MANAGE_FORCE_CANCEL),
// step-up gated in the service, reason mandatory.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ subscriptionId: string }> }
) {
  try {
    const session = await requireAdminApi("MANAGE_FORCE_CANCEL")
    const rateLimited = await enforceAdminApiRateLimit(req, session.user.id)
    if (rateLimited) return rateLimited
    const { subscriptionId } = await params
    const body = await req.json().catch(() => ({}))
    const parsed = ForceCancelSubscriptionSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }
    const subscription = await forceCancelSubscription(
      session,
      subscriptionId,
      parsed.data,
      { cancelAtProvider: cancelSubscriptionAtProvider }
    )
    return ok(subscription)
  } catch (err) {
    return handleApiError(err)
  }
}
