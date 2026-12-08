import { NextRequest } from "next/server"
import { requireAdminApi } from "@/lib/require-admin-api"
import { enforceAdminApiRateLimit } from "@/lib/rate-limit"
import { markForceCancelChecked } from "@sendcms/plans"
import { MarkForceCancelCheckedSchema } from "@sendcms/plans/validators"
import {
  handleApiError,
  ok,
  validationErrorResponse,
} from "@sendcms/api-client"

// Decisions follow-up (2026-12-06, Stream D — Jobs-page "needs
// provider check" list, plan §2.3 D7): mark a force-canceled
// subscription checked at the provider. MANAGE_JOBS (Jobs-page
// mutations, SUPER_ADMIN + owner), step-up gated in the service, reason
// mandatory. The flag flips only here (explicit + audited) or on a
// confirmed provider state — never silently.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ subscriptionId: string }> }
) {
  try {
    const session = await requireAdminApi("MANAGE_JOBS")
    const rateLimited = await enforceAdminApiRateLimit(req, session.user.id)
    if (rateLimited) return rateLimited
    const { subscriptionId } = await params
    const body = await req.json().catch(() => ({}))
    const parsed = MarkForceCancelCheckedSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }
    const subscription = await markForceCancelChecked(
      session,
      subscriptionId,
      parsed.data
    )
    return ok(subscription)
  } catch (err) {
    return handleApiError(err)
  }
}
