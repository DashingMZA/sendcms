// Phase 18 — DSH-411 (P1, checkout dead).
//
// The dashboard/admin apps proxy the api app for client-side fetches
// (same-origin, no CORS — see route-creation.md). The billing pages
// fetch the PUBLIC endpoints `/api/public/v1/plans` and
// `/api/public/v1/billing/countries` through `apiFetch` (relative
// paths), so both configs must rewrite `/api/public/:path*` to the api
// app — the same shape as the existing `/api/v1/:path*` rule.
//
// Config-as-text pattern from `tests/wave11-stream-b1.test.ts`: the
// rewrite rules only take effect in a running server, so the tests pin
// the config text and the live probes (scratch DB, §7.3 of the fix
// plan) verify the proxied responses.
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"

const repoRoot = path.resolve(import.meta.dirname, "..")
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8")

describe("DSH-411 — /api/public/:path* rewrite (dashboard + admin)", () => {
  for (const app of ["dashboard", "admin"] as const) {
    describe(`${app} next.config.mjs`, () => {
      const config = read(`apps/${app}/next.config.mjs`)

      it("rewrites /api/public/:path* to the api app", () => {
        expect(config).toContain('source: "/api/public/:path*"')
        expect(config).toContain("destination: `${apiUrl}/api/public/:path*`")
      })

      it("keeps the existing /api/v1/:path* rule", () => {
        expect(config).toContain('source: "/api/v1/:path*"')
        expect(config).toContain("destination: `${apiUrl}/api/v1/:path*`")
      })
    })
  }
})
