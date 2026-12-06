// I18N-312 (Phase 18): the admin shell must load every domain a client
// component renders, or the UI shows literal `[missing: key]` markers.
//
// The defect: `apps/admin/lib/i18n.ts` kept a hand-written
// `SHELL_TRANSLATION_DOMAINS` list that omitted `"coupons"`, so all 77
// `t("…")` calls across the three coupons client components rendered
// `[missing: …]` (the keys exist in both locale files — the domain was
// simply never loaded into the shell dictionaries). The fix derives the
// shell list from `ADMIN_DOMAINS` (minus the signed-out `"landing"` page)
// so the next domain added cannot re-open the same drift.
//
// This test is static (no DB/auth): it parses the shell list out of
// `apps/admin/lib/i18n.ts` and greps every `useTranslation("…")` call
// under `apps/admin`, mirroring how `check-code-usage.mjs` scans code.
// It fails on the pre-fix tree (missing `"coupons"`) and passes after.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { ADMIN_DOMAINS } from "@sendcms/i18n"

const repoRoot = process.cwd()
const adminLibPath = join(repoRoot, "apps/admin/lib/i18n.ts")
const adminAppDir = join(repoRoot, "apps/admin")

/** String literals inside a source slice (single or double quoted). */
function stringLiterals(source: string): string[] {
  const found: string[] = []
  const re = /["']([^"']+)["']/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source)) !== null) {
    found.push(match[1])
  }
  return found
}

/**
 * Effective shell domains from `apps/admin/lib/i18n.ts`.
 *
 * The list is derived (`...ADMIN_DOMAINS.filter((d) => d !== "landing")`
 * plus the shared extras), so a literal-only parse would miss it: when
 * the spread is present, the effective set is ADMIN_DOMAINS minus the
 * filtered-out domain plus the literals written alongside it.
 */
function shellTranslationDomains(): Set<string> {
  const source = readFileSync(adminLibPath, "utf8")
  const block = source.match(
    /export const SHELL_TRANSLATION_DOMAINS = \[([\s\S]*?)\] as const/
  )
  if (!block) {
    throw new Error(
      "SHELL_TRANSLATION_DOMAINS not found in apps/admin/lib/i18n.ts"
    )
  }
  const body = block[1]
  const domains = new Set(stringLiterals(body))
  const derived = body.match(
    /\.\.\.ADMIN_DOMAINS\.filter\(\(domain\) => domain !== ["']([^"']+)["']\)/
  )
  if (derived) {
    for (const domain of ADMIN_DOMAINS) {
      if (domain !== derived[1]) domains.add(domain)
    }
    // The filter predicate itself contributes the excluded domain as a
    // string literal above — it is not loaded, so drop it again.
    domains.delete(derived[1])
  }
  return domains
}

/** Every literal domain passed to `useTranslation("…")` under apps/admin. */
function clientUsedDomains(): Map<string, string[]> {
  const used = new Map<string, string[]>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) {
        if (entry !== "node_modules") walk(path)
        continue
      }
      if (!/\.tsx?$/.test(entry) || entry.includes(".test.")) continue
      const source = readFileSync(path, "utf8")
      const re = /useTranslation\(\s*["']([^"']+)["']\s*\)/g
      let match: RegExpExecArray | null
      while ((match = re.exec(source)) !== null) {
        const domain = match[1]
        const files = used.get(domain) ?? []
        if (!files.includes(path)) files.push(path)
        used.set(domain, files)
      }
    }
  }
  walk(adminAppDir)
  return used
}

describe("I18N-312: admin shell translation-domain coverage", () => {
  it(
    "shell list covers every domain a client component renders",
    { timeout: 30_000 },
    () => {
      const shell = shellTranslationDomains()
      const used = clientUsedDomains()
      expect(used.size).toBeGreaterThan(0)
      const missing = [...used.keys()].filter((domain) => !shell.has(domain))
      expect(missing).toEqual([])
      // The exact defect: the coupons components render through the
      // shell, so "coupons" must be among the loaded domains.
      expect(shell.has("coupons")).toBe(true)
      expect(used.has("coupons")).toBe(true)
    }
  )

  it(
    "shell list covers every admin domain except the signed-out landing page",
    { timeout: 30_000 },
    () => {
      const shell = shellTranslationDomains()
      const expected = ADMIN_DOMAINS.filter((domain) => domain !== "landing")
      const missing = expected.filter((domain) => !shell.has(domain))
      expect(missing).toEqual([])
      expect(shell.has("landing")).toBe(false)
    }
  )
})
