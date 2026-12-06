// UX-309 / UX-310 / I18N-312 (Phase 18): horizontal-overflow probes +
// admin Coupons rendering.
//
// UX-309: the form-detail page widened to 1579px at a 1440px viewport
// (139px overflow) because the `<pre>` embed snippet's longest line
// propagated up through un-clamped flex ancestors — the binding
// constraint was the `SidebarInset` `<main>` (a row-flex item with no
// `min-w-0`). UX-310: below the `lg` breakpoint the
// `grid gap-6 lg:grid-cols-2` grids have a single implicit `auto`
// column, so a recent-submission row's longest unbroken token (worst
// the SPAM row's URL) widened the page to ~686px at 360px. The fix is
// one class per site (`min-w-0` on the shell `<main>`; `grid-cols-1`
// on the grids) — this spec asserts the BEHAVIOUR (no horizontal
// overflow), not the class spelling.
//
// I18N-312 (live half): `/admin/coupons` must render zero `[missing:`
// markers in both `en` and `ur`, with the real create-button copy.
//
// Servers via `e2e/start-servers.sh` (or E2E_START_SERVERS=1), seeded
// scratch DB (see e2e/README.md). Credentials via E2E_USER_EMAIL /
// E2E_USER_PASSWORD. The long-URL SPAM submission is seeded separately
// (its id via E2E_SPAM_SUBMISSION_ID); when unset, the spec finds it
// in the inbox by its marker row text instead.
//
// Auth: the file signs in ONCE in a top-level beforeAll and reuses the
// session cookie in every test (the auth API is rate-limited per email —
// 10/min — so signing in fresh in every test trips the bucket part-way
// through the file). `storageState` cannot be used for this: the file
// must exist before the run starts, and this file is what creates it.
import {
  expect,
  test,
  type Browser,
  type Cookie,
  type Page,
} from "@playwright/test"

const email = process.env.E2E_USER_EMAIL
const password = process.env.E2E_USER_PASSWORD
const adminUrl = process.env.E2E_ADMIN_URL ?? "http://localhost:3136"
const formId = process.env.E2E_FORM_ID ?? "demo-form-001"
const spamSubmissionId = process.env.E2E_SPAM_SUBMISSION_ID
// Marker text of the seeded long-URL SPAM row (its sender name).
const SPAM_ROW_MARKER = "LongUrlSpammer"

test.beforeAll(() => {
  if (!email || !password) {
    throw new Error(
      "E2E_USER_EMAIL and E2E_USER_PASSWORD must be set — see e2e/README.md"
    )
  }
})

async function signIn(page: Page): Promise<void> {
  await page.goto("/sign-in")
  await page.locator("#signin-email").fill(email!)
  await page.locator("#signin-password").fill(password!)
  await page.getByRole("button", { name: "Sign in with email" }).click()
  await expect(page).toHaveURL(/\/dashboard/)
}

// Session cookies captured once per run (see the header comment). If the
// sign-in is rate-limited (a previous run's sign-ins still count
// against the per-email bucket), wait out the window and retry once.
let sessionCookies: Cookie[] = []

test.beforeAll(async ({ browser }: { browser: Browser }) => {
  // The 65 s rate-limit retry below exceeds the default 60 s hook
  // timeout, so this hook gets its own budget.
  test.setTimeout(180_000)
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    await signIn(page)
  } catch {
    await page.waitForTimeout(65_000)
    await signIn(page)
  }
  sessionCookies = await context.cookies()
  await context.close()
})

// Every test starts with the shared session already installed, so it
// never needs its own sign-in round-trip.
test.beforeEach(async ({ context }) => {
  if (sessionCookies.length > 0) {
    await context.addCookies(sessionCookies)
  }
})

/** Fail when the page is wider than the viewport (UX-309 / UX-310). */
async function expectNoHorizontalOverflow(
  page: Page,
  label: string
): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(
    scrollWidth,
    `${label}: document scrollWidth ${scrollWidth} exceeds viewport ${innerWidth}`
  ).toBeLessThanOrEqual(innerWidth)
}

/** Open a page and wait until its data has rendered. */
async function openPage(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded" })
  await page.locator("main").waitFor()
  // Production builds go idle once data lands; dev servers hold the HMR
  // websocket open, so networkidle may never fire there — treat its
  // timeout as "loaded enough" rather than a failure.
  await page
    .waitForLoadState("networkidle", { timeout: 15_000 })
    .catch(() => {})
}

/** Resolve the seeded SPAM submission's detail URL (env or inbox row). */
async function spamSubmissionUrl(page: Page): Promise<string> {
  if (spamSubmissionId) return `/dashboard/inbox/${spamSubmissionId}`
  await openPage(page, "/dashboard/inbox")
  const row = page.getByRole("link", { name: SPAM_ROW_MARKER }).first()
  await expect(row).toBeVisible()
  return (await row.getAttribute("href")) ?? "/dashboard/inbox"
}

test.describe("overflow at 1440x900 (UX-309)", () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test("dashboard overview does not overflow", async ({ page }) => {
    await openPage(page, "/dashboard")
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible()
    await expectNoHorizontalOverflow(page, "/dashboard @1440")
  })

  test("form detail does not overflow", async ({ page }) => {
    await openPage(page, `/dashboard/forms/${formId}`)
    await expectNoHorizontalOverflow(page, `/dashboard/forms/${formId} @1440`)
  })

  test("inbox detail (long-URL SPAM row) does not overflow", async ({
    page,
  }) => {
    const url = await spamSubmissionUrl(page)
    await openPage(page, url)
    await expectNoHorizontalOverflow(page, `${url} @1440`)
  })

  test("analytics does not overflow", async ({ page }) => {
    await openPage(page, "/dashboard/analytics")
    await expectNoHorizontalOverflow(page, "/dashboard/analytics @1440")
  })
})

test.describe("overflow at 360x800 (UX-310)", () => {
  test.use({ viewport: { width: 360, height: 800 } })

  test("dashboard overview does not overflow", async ({ page }) => {
    await openPage(page, "/dashboard")
    await expectNoHorizontalOverflow(page, "/dashboard @360")
  })

  test("form detail does not overflow", async ({ page }) => {
    await openPage(page, `/dashboard/forms/${formId}`)
    await expectNoHorizontalOverflow(page, `/dashboard/forms/${formId} @360`)
  })

  test("inbox detail (long-URL SPAM row) does not overflow", async ({
    page,
  }) => {
    const url = await spamSubmissionUrl(page)
    await openPage(page, url)
    await expectNoHorizontalOverflow(page, `${url} @360`)
  })

  test("analytics does not overflow", async ({ page }) => {
    await openPage(page, "/dashboard/analytics")
    await expectNoHorizontalOverflow(page, "/dashboard/analytics @360")
  })

  test("forms list does not overflow", async ({ page }) => {
    await openPage(page, "/dashboard/forms")
    await expectNoHorizontalOverflow(page, "/dashboard/forms @360")
  })

  test("billing (plans) does not overflow", async ({ page }) => {
    await openPage(page, "/dashboard/billing")
    await expectNoHorizontalOverflow(page, "/dashboard/billing @360")
  })

  test("admin overview does not overflow", async ({ page }) => {
    await openPage(page, `${adminUrl}/admin`)
    await expectNoHorizontalOverflow(page, "/admin @360")
  })

  test("admin user detail does not overflow", async ({ page }) => {
    await openPage(page, `${adminUrl}/admin/all-users`)
    // The row's "View" link carries the detail URL; the email itself
    // is plain text inside the row's name cell.
    const row = page.getByRole("row", { name: "demo@example.com" })
    await expect(row).toBeVisible()
    const link = row.getByRole("link", { name: "View" })
    const href = await link.getAttribute("href")
    expect(href, "user-detail link expected").toBeTruthy()
    await openPage(page, `${adminUrl}${href}`)
    await expectNoHorizontalOverflow(page, `${href} @360`)
  })

  test("admin submissions (dl grid) does not overflow", async ({ page }) => {
    await openPage(page, `${adminUrl}/admin/submissions`)
    await expectNoHorizontalOverflow(page, "/admin/submissions @360")
  })
})

test.describe("admin coupons renders without [missing:] markers (I18N-312)", () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  for (const [locale, createLabel] of [
    ["en", "Create coupon"],
    // `create` in packages/i18n/locales/ur/admin/coupons.json.
    ["ur", "کوپن بنائیں"],
  ] as const) {
    test(`/${locale} coupons page has no missing markers`, async ({ page }) => {
      await page.context().addCookies([
        {
          name: "sendcms-locale",
          value: locale,
          domain: "localhost",
          path: "/",
        },
      ])
      await openPage(page, `${adminUrl}/admin/coupons`)
      const html = await page.content()
      expect(html, `[missing: marker in ${locale} coupons HTML`).not.toContain(
        "[missing:"
      )
      await expect(
        page.getByRole("button", { name: createLabel })
      ).toBeVisible()
    })
  }
})
