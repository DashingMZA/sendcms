// Decisions follow-up, Stream C — retry keys (decisions-followup-plan
// §2.7). The dashboard checkout's plans-load error branch reused
// t("changePlan") for its retry button; it now uses dedicated
// `plansLoadFailed` + `retry` keys in the billing domain.
//
// Static guard (same shape as tests/i18n-shell-domains.test.ts): the
// two keys must exist in en + ur dashboard/billing.json, the retry
// branch in checkout-manager.tsx must reference t("retry") and must
// no longer reference t("changePlan") there. validate:i18n covers key
// usage + en/ur parity independently — this test pins the branch
// wiring, which that validator cannot see.
import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const repoRoot = process.cwd()
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf-8")

function readJson(rel: string): Record<string, string> {
  return JSON.parse(read(rel)) as Record<string, string>
}

const MANAGER_PATH =
  "apps/dashboard/app/dashboard/billing/checkout/checkout-manager.tsx"

describe("retry keys — plans-load failure uses dedicated strings", () => {
  it("plansLoadFailed + retry exist in en + ur dashboard/billing.json", () => {
    for (const locale of ["en", "ur"]) {
      const keys = readJson(
        `packages/i18n/locales/${locale}/dashboard/billing.json`
      )
      expect(keys.plansLoadFailed, `${locale} plansLoadFailed`).toBe(
        locale === "en"
          ? "Plans could not be loaded."
          : "پلانز لوڈ نہیں ہو سکے۔"
      )
      expect(keys.retry, `${locale} retry`).toBe(
        locale === "en" ? "Retry" : "دوبارہ کوشش کریں"
      )
    }
  })

  it('the plansError branch retries with t("retry") and no longer reuses t("changePlan")', () => {
    const src = read(MANAGER_PATH)
    const branch = src.match(/plansError \? \(([\s\S]*?)\) : \(/)
    expect(branch, "plansError branch not found").not.toBeNull()
    const branchSrc = branch?.[1] ?? ""
    expect(branchSrc).toContain('t("retry")')
    expect(branchSrc).toContain("refetchPlans()")
    expect(branchSrc).not.toContain('t("changePlan")')
    expect(branchSrc).toContain('t("plansLoadFailed")')
    // The stale "dedicated retry string is a follow-up" comment is
    // gone — the follow-up is done.
    expect(src).not.toContain("A dedicated retry string is a follow-up")
  })

  it("the billing-overview Change-plan links are untouched (they are not a retry)", () => {
    const overview = read(
      "apps/dashboard/app/dashboard/billing/billing-overview.tsx"
    )
    expect(overview).toContain('t("changePlan")')
    // No retry button was added to the subscribe/checkout error sites.
    const manager = read(MANAGER_PATH)
    expect(manager).not.toMatch(
      /subscribeFree\.isError[\s\S]{0,200}t\("retry"\)/
    )
    expect(manager).not.toMatch(
      /createCheckout\.isError[\s\S]{0,200}t\("retry"\)/
    )
  })
})
