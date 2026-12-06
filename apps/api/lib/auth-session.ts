import { NextRequest } from "next/server"

// SEC-306 (Option B): a password change must revoke the caller's
// other sessions server-side. The dashboard form already sends
// `revokeOtherSessions: true`, but the raw API path is client opt-in
// — a caller that omits the flag changes the password and keeps every
// other session alive. Force the flag into the JSON body for the
// /change-password path only, before the request reaches Better Auth.
// With the flag, Better Auth deletes all of the user's sessions
// (including the current one), updates the password, and mints a
// brand-new session in one transaction, setting a rotated cookie —
// the dashboard path is behaviour-identical (it already sends the
// flag), and the raw path now matches it.
//
// Only rewrites when the body parses as a JSON object; an unparsable
// or non-object body passes through untouched so Better Auth itself
// reports the malformed input. The rebuilt request preserves the
// method and headers (cookie, origin) — only the body changes.
export async function forceRevokeOtherSessions(
  req: NextRequest
): Promise<NextRequest> {
  let body: unknown
  try {
    body = await req.clone().json()
  } catch {
    return req
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return req
  }
  return new NextRequest(req.url, {
    method: req.method,
    headers: req.headers,
    body: JSON.stringify({ ...body, revokeOtherSessions: true }),
  })
}
