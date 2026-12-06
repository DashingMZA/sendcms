// Auth rate limiting at the route layer (Phase 16, Wave 1:
// SEC-008 / SEC-203 / EML-003). The Better Auth handler is mocked —
// these tests pin the route's own gating decisions, with the REAL
// @sendcms/security limiter running against the same in-memory
// bucket fake as tests/admin-rate-limit.test.ts. No test hits the
// real DB.
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

type StoredBucket = {
  scope: string
  subject: string
  minuteWindowStart: Date
  minuteCount: number
  hourWindowStart: Date
  hourCount: number
}

type StoredVerification = {
  id: string
  userId: string
  action: string | null
  verifiedAt: Date
  expiresAt: Date
  consumedAt: Date | null
}

const {
  store,
  mockDb,
  mockQueryRaw,
  mockAuthPost,
  mockAuthGet,
  mockAuth,
  mockAuditPasswordChange,
} = vi.hoisted(() => {
  const store = {
    buckets: new Map<string, StoredBucket>(),
    verifications: [] as StoredVerification[],
  }
  const mockQueryRaw = vi.fn(async (first: unknown, ...rest: unknown[]) => {
    const values =
      first !== null &&
      typeof first === "object" &&
      "values" in (first as Record<string, unknown>) &&
      Array.isArray((first as { values: unknown[] }).values)
        ? (first as { values: unknown[] }).values
        : rest
    const [scope, subject, minuteStart, hourStart, carryWeight] = values as [
      string,
      string,
      Date,
      Date,
      number,
    ]
    const key = `${scope}|${subject}`
    const existing = store.buckets.get(key)
    if (!existing) {
      const row: StoredBucket = {
        scope,
        subject,
        minuteWindowStart: minuteStart,
        minuteCount: 1,
        hourWindowStart: hourStart,
        hourCount: 1,
      }
      store.buckets.set(key, row)
      return [
        {
          minuteCount: 1,
          hourCount: 1,
          minuteWindowStart: minuteStart,
          hourWindowStart: hourStart,
        },
      ]
    }
    // Mirrors the real upsert's sliding-window minute (SEC-205).
    let minuteCount: number
    if (existing.minuteWindowStart.getTime() === minuteStart.getTime()) {
      minuteCount = existing.minuteCount + 1
    } else if (
      minuteStart.getTime() - existing.minuteWindowStart.getTime() ===
      60_000
    ) {
      minuteCount = 1 + Math.floor(existing.minuteCount * (carryWeight ?? 0))
    } else {
      minuteCount = 1
    }
    const hourCount =
      existing.hourWindowStart.getTime() === hourStart.getTime()
        ? existing.hourCount + 1
        : 1
    existing.minuteWindowStart = minuteStart
    existing.minuteCount = minuteCount
    existing.hourWindowStart = hourStart
    existing.hourCount = hourCount
    return [
      {
        minuteCount,
        hourCount,
        minuteWindowStart: minuteStart,
        hourWindowStart: hourStart,
      },
    ]
  })
  const mockAuthPost = vi.fn(
    async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  )
  const mockAuthGet = vi.fn(
    async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  )
  const mockAuth = vi.fn()
  const mockAuditPasswordChange = vi.fn(async () => undefined)
  // Step-up verification store (same shape as
  // tests/auth-sensitive-actions.test.ts) — the change-password /
  // change-email rate-limit branches run after the step-up gate, so
  // the per-user burst tests need a real proof to reach them.
  const mockDb = {
    $queryRaw: mockQueryRaw,
    stepUpVerification: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: {
            userId: string
            action: string | null
            consumedAt: null
            expiresAt: { gt: Date }
          }
        }) => {
          const rows = store.verifications
            .filter(
              (v) =>
                v.userId === where.userId &&
                (v.action ?? null) === (where.action ?? null) &&
                v.consumedAt === null &&
                v.expiresAt > where.expiresAt.gt
            )
            .sort((a, b) => b.verifiedAt.getTime() - a.verifiedAt.getTime())
          return rows[0] ?? null
        }
      ),
      updateMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = store.verifications.find((v) => v.id === where.id)
        if (!row || row.consumedAt !== null) return { count: 0 }
        row.consumedAt = new Date()
        return { count: 1 }
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
  }
  return {
    store,
    mockDb,
    mockQueryRaw,
    mockAuthPost,
    mockAuthGet,
    mockAuth,
    mockAuditPasswordChange,
  }
})

vi.mock("@sendcms/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sendcms/database")>()
  return { ...actual, db: mockDb }
})

vi.mock("@/lib/auth", () => ({
  betterAuth: {
    options: {
      trustedOrigins: ["http://localhost:3002"],
      baseURL: "http://localhost:3001",
    },
  },
  auth: mockAuth,
}))

vi.mock("@sendcms/auth", () => ({
  toNextJsHandler: () => ({ GET: mockAuthGet, POST: mockAuthPost }),
}))

// The route audits a successful password change through the users
// service (same mock as tests/auth-sensitive-actions.test.ts).
vi.mock("@sendcms/users", () => ({
  auditPasswordChange: mockAuditPasswordChange,
}))

import { GET, POST } from "../apps/api/app/api/auth/[...all]/route"

const API = "http://localhost:3001"

const SESSION = {
  user: {
    id: "user-1",
    name: "User",
    email: "user@example.com",
    image: null,
    platformRole: "PLATFORM_USER",
    status: "ACTIVE",
    adminRole: null,
    emailVerified: true,
  },
  session: {
    id: "sess-1",
    userId: "user-1",
    expiresAt: new Date("2027-01-01T00:00:00.000Z"),
  },
}

function authPost(path: string, body: unknown): NextRequest {
  return new NextRequest(`${API}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: API,
    },
    body: JSON.stringify(body),
  })
}

// Same as authPost, but with a peer IP (and optionally an
// X-Forwarded-For header) so the per-IP bucket applies —
// NextRequest carries no peer IP by itself, so the tests set it the
// way getClientIp reads it (`req.ip`).
function authPostWithIp(
  path: string,
  body: unknown,
  ip?: string | null,
  xff?: string
): NextRequest {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Origin: API,
  }
  if (xff) headers["X-Forwarded-For"] = xff
  const req = new NextRequest(`${API}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  if (ip) {
    Object.defineProperty(req, "ip", { value: ip, configurable: true })
  }
  return req
}

function mintProof(action: string): string {
  const now = new Date()
  const id = `proof-${store.verifications.length + 1}`
  store.verifications.push({
    id,
    userId: "user-1",
    action,
    verifiedAt: now,
    expiresAt: new Date(now.getTime() + 10 * 60_000),
    consumedAt: null,
  })
  return id
}

// The app's 429 shape (never Better Auth's `{"message": ...}` +
// `X-Retry-After`): `{"error": ...}` + `Retry-After`.
async function expectAppTooManyRequests(res: Response): Promise<void> {
  expect(res.status).toBe(429)
  expect(res.headers.get("Retry-After")).toBeTruthy()
  expect(res.headers.get("X-Retry-After")).toBeNull()
  const body = (await res.json()) as Record<string, unknown>
  expect(typeof body.error).toBe("string")
  expect(body).not.toHaveProperty("message")
}

beforeEach(() => {
  store.buckets.clear()
  store.verifications.length = 0
  mockQueryRaw.mockClear()
  mockAuthPost.mockClear()
  mockAuthGet.mockClear()
  mockAuth.mockResolvedValue(undefined)
  mockAuditPasswordChange.mockClear()
  mockDb.stepUpVerification.findFirst.mockClear()
  mockDb.stepUpVerification.updateMany.mockClear()
  mockDb.stepUpVerification.deleteMany.mockClear()
  // SRC-418: the XFF tests run with no proxy trusted (the default) —
  // make it explicit so a leaked env var cannot change the outcome.
  delete process.env.TRUSTED_PROXY_IPS
})

describe("POST /api/auth/* rate limiting (SEC-008 / SEC-203 / EML-003)", () => {
  it("429s the 11th sign-up for one email", async () => {
    const body = {
      email: "w1-signup@example.com",
      name: "Probe",
      password: "ProbePass123!",
    }
    for (let i = 0; i < 10; i++) {
      const res = await POST(authPost("/api/auth/sign-up/email", body))
      expect(res.status).toBe(200)
    }
    const denied = await POST(authPost("/api/auth/sign-up/email", body))
    expect(denied.status).toBe(429)
    expect(denied.headers.get("Retry-After")).toBeTruthy()
    expect(mockAuthPost).toHaveBeenCalledTimes(10)
  })

  it("429s the 11th forgot-password for one email", async () => {
    const body = {
      email: "w1-reset@example.com",
      redirectTo: "/reset-password",
    }
    for (let i = 0; i < 10; i++) {
      const res = await POST(authPost("/api/auth/forget-password", body))
      expect(res.status).toBe(200)
    }
    const denied = await POST(authPost("/api/auth/forget-password", body))
    expect(denied.status).toBe(429)
    expect(mockAuthPost).toHaveBeenCalledTimes(10)
  })

  it("429s the 21st reset-password from one IP (no email in body)", async () => {
    const body = { newPassword: "ProbePass123!", token: "tok" }
    for (let i = 0; i < 20; i++) {
      const res = await POST(authPost("/api/auth/reset-password", body))
      expect(res.status).toBe(200)
    }
    const denied = await POST(authPost("/api/auth/reset-password", body))
    expect(denied.status).toBe(429)
  })

  it("429s the 11th send-verification-email, without touching the reset budget", async () => {
    const email = "w1-verify@example.com"
    for (let i = 0; i < 10; i++) {
      const res = await POST(
        authPost("/api/auth/forget-password", {
          email,
          redirectTo: "/reset-password",
        })
      )
      expect(res.status).toBe(200)
    }
    // Reset budget is spent, but verification mail has its own kind.
    const verify = await POST(
      authPost("/api/auth/send-verification-email", { email })
    )
    expect(verify.status).toBe(200)
    for (let i = 0; i < 9; i++) {
      const res = await POST(
        authPost("/api/auth/send-verification-email", { email })
      )
      expect(res.status).toBe(200)
    }
    const denied = await POST(
      authPost("/api/auth/send-verification-email", { email })
    )
    expect(denied.status).toBe(429)
  })

  it("429s the 21st OAuth initiation from one IP", async () => {
    const body = { provider: "google", callbackURL: "/dashboard" }
    for (let i = 0; i < 20; i++) {
      const res = await POST(authPost("/api/auth/sign-in/social", body))
      expect(res.status).toBe(200)
    }
    const denied = await POST(authPost("/api/auth/sign-in/social", body))
    expect(denied.status).toBe(429)
  })

  it("still 429s the 11th sign-in for one email", async () => {
    const body = { email: "w1-signin@example.com", password: "ProbePass123!" }
    for (let i = 0; i < 10; i++) {
      const res = await POST(authPost("/api/auth/sign-in/email", body))
      expect(res.status).toBe(200)
    }
    const denied = await POST(authPost("/api/auth/sign-in/email", body))
    expect(denied.status).toBe(429)
  })

  it("does not rate-limit GETs", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await GET(
        new NextRequest(`${API}/api/auth/session`, { headers: { Origin: API } })
      )
      expect(res.status).toBe(200)
    }
    expect(mockAuthGet).toHaveBeenCalledTimes(5)
  })

  it("two unknown-IP sign-in bursts do not share one bucket (SRC-327)", async () => {
    // These requests carry no resolvable IP (NextRequest has no peer
    // IP), so the old shared `ip:unknown` bucket would 429 the second
    // burst after the first burst spent it. With the fix, an
    // unknown-IP caller is keyed by email instead: burst A exhausts
    // its own email budget, burst B (a different email) still gets
    // its first requests through.
    const burstA = {
      email: "w1-burst-a@example.com",
      password: "ProbePass123!",
    }
    for (let i = 0; i < 25; i++) {
      await POST(authPost("/api/auth/sign-in/email", burstA))
    }
    const burstB = {
      email: "w1-burst-b@example.com",
      password: "ProbePass123!",
    }
    for (let i = 0; i < 10; i++) {
      const res = await POST(authPost("/api/auth/sign-in/email", burstB))
      expect(res.status).toBe(200)
    }
    const denied = await POST(authPost("/api/auth/sign-in/email", burstB))
    expect(denied.status).toBe(429)
  })

  it("4 sign-ins in 10 s from one IP with distinct emails → 4th allowed, 21st in a minute → 429, app shape (SRC-418)", async () => {
    // The per-IP budget is 20/min; distinct emails keep the
    // per-email buckets (10/min each) out of the way, so the IP
    // bucket is the binding constraint. This pins that the app
    // limiter — not Better Auth's 3/10 s special rule — is the only
    // limiter left after Option 1.
    const ip = "203.0.113.1"
    for (let i = 0; i < 4; i++) {
      const res = await POST(
        authPostWithIp(
          "/api/auth/sign-in/email",
          {
            email: `w1-ip-${i}@example.com`,
            password: "ProbePass123!",
          },
          ip
        )
      )
      expect(res.status).toBe(200)
    }
    for (let i = 4; i < 20; i++) {
      const res = await POST(
        authPostWithIp(
          "/api/auth/sign-in/email",
          {
            email: `w1-ip-${i}@example.com`,
            password: "ProbePass123!",
          },
          ip
        )
      )
      expect(res.status).toBe(200)
    }
    const denied = await POST(
      authPostWithIp(
        "/api/auth/sign-in/email",
        {
          email: "w1-ip-20@example.com",
          password: "ProbePass123!",
        },
        ip
      )
    )
    await expectAppTooManyRequests(denied)
    expect(mockAuthPost).toHaveBeenCalledTimes(20)
  })

  it("same burst with a multi-value XFF behaves identically to the single-IP case (SRC-418)", async () => {
    // TRUSTED_PROXY_IPS is unset, so the multi-value X-Forwarded-For
    // is ignored and the peer IP keys the bucket — the same 20
    // allowed / 21st denied as the no-XFF case above.
    const ip = "203.0.113.2"
    const xff = "198.51.100.9, 203.0.113.2"
    for (let i = 0; i < 20; i++) {
      const res = await POST(
        authPostWithIp(
          "/api/auth/sign-in/email",
          {
            email: `w1-xff-${i}@example.com`,
            password: "ProbePass123!",
          },
          ip,
          xff
        )
      )
      expect(res.status).toBe(200)
    }
    const denied = await POST(
      authPostWithIp(
        "/api/auth/sign-in/email",
        { email: "w1-xff-20@example.com", password: "ProbePass123!" },
        ip,
        xff
      )
    )
    await expectAppTooManyRequests(denied)
  })

  it("with TRUSTED_PROXY_IPS unset, a multi-value XFF must not poison another client's bucket (SRC-418)", async () => {
    // Client A floods from its peer IP while spoofing a multi-value
    // XFF; client B (different peer IP, different email) must be
    // unaffected — the XFF is untrusted, so it keys nothing.
    const burstA = {
      email: "w1-poison-a@example.com",
      password: "ProbePass123!",
    }
    for (let i = 0; i < 25; i++) {
      await POST(
        authPostWithIp(
          "/api/auth/sign-in/email",
          burstA,
          "203.0.113.3",
          "198.51.100.9, 203.0.113.3"
        )
      )
    }
    const resB = await POST(
      authPostWithIp(
        "/api/auth/sign-in/email",
        { email: "w1-poison-b@example.com", password: "ProbePass123!" },
        "198.51.100.4"
      )
    )
    expect(resB.status).toBe(200)
  })

  it("a second client is unaffected by the first client's failed attempts (SRC-418)", async () => {
    const burstA = {
      email: "w1-second-a@example.com",
      password: "ProbePass123!",
    }
    for (let i = 0; i < 25; i++) {
      await POST(
        authPostWithIp("/api/auth/sign-in/email", burstA, "203.0.113.5")
      )
    }
    const resB = await POST(
      authPostWithIp(
        "/api/auth/sign-in/email",
        { email: "w1-second-b@example.com", password: "ProbePass123!" },
        "198.51.100.6"
      )
    )
    expect(resB.status).toBe(200)
  })

  it("change-password burst from one user → 11th 429, app shape (SRC-418, Option 1)", async () => {
    // Per-user budget is 10/min. Each request mints a fresh step-up
    // proof (proofs are single-use); the 11th request is denied by
    // the limiter BEFORE the handler runs, so its proof is not
    // consumed and no audit row is written for it.
    mockAuth.mockResolvedValue(SESSION)
    const body = {
      currentPassword: "old-password",
      newPassword: "NewPassword123!",
    }
    let eleventhProofId = ""
    for (let i = 0; i < 11; i++) {
      const proofId = mintProof("change-password")
      if (i === 10) eleventhProofId = proofId
      const res = await POST(authPost("/api/auth/change-password", body))
      if (i < 10) {
        expect(res.status).toBe(200)
      } else {
        await expectAppTooManyRequests(res)
      }
    }
    expect(mockAuthPost).toHaveBeenCalledTimes(10)
    expect(mockAuditPasswordChange).toHaveBeenCalledTimes(10)
    const eleventh = store.verifications.find((v) => v.id === eleventhProofId)
    expect(eleventh?.consumedAt).toBeNull()
  })

  it("change-email burst from one user → 11th 429, app shape (SRC-418, Option 1)", async () => {
    mockAuth.mockResolvedValue(SESSION)
    const body = { newEmail: "new@example.com" }
    for (let i = 0; i < 11; i++) {
      mintProof("change-email")
      const res = await POST(authPost("/api/auth/change-email", body))
      if (i < 10) {
        expect(res.status).toBe(200)
      } else {
        await expectAppTooManyRequests(res)
      }
    }
    expect(mockAuthPost).toHaveBeenCalledTimes(10)
  })

  it("change-password burst from one IP without a session → 21st 429 (SRC-418, Option 1)", async () => {
    // No session, so no per-user bucket — the per-IP budget (20/min)
    // is the only key. The step-up gate is skipped without a session
    // (Better Auth itself would 401), but the limiter still caps the
    // flood before the handler runs.
    const ip = "203.0.113.7"
    const body = {
      currentPassword: "old-password",
      newPassword: "NewPassword123!",
    }
    for (let i = 0; i < 20; i++) {
      const res = await POST(
        authPostWithIp("/api/auth/change-password", body, ip)
      )
      expect(res.status).toBe(200)
    }
    const denied = await POST(
      authPostWithIp("/api/auth/change-password", body, ip)
    )
    await expectAppTooManyRequests(denied)
    expect(mockAuthPost).toHaveBeenCalledTimes(20)
  })
})
