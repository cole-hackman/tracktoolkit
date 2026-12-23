import { expect, test, type Page } from "@playwright/test";
import { mockApi } from "./fixtures/api";
import { ALL_FAQS } from "../src/lib/faq";
import { TOOL_PAGES } from "../src/lib/tool-pages";

/**
 * The public tool pages (/tools/<slug>/) and the way in from them: the
 * Connect button goes to /login/ with the tool to open, and the login page
 * hands that to /api/auth/login as `redirect_path`. The SEO facts (robots,
 * canonical, sitemap, BreadcrumbList) are in seo.spec.ts; axe and overflow
 * at every width in a11y.spec.ts and mobile.spec.ts.
 */

async function signedOut(page: Page) {
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"unauthorized"}' }),
  );
  await page.route("**/health", (route) => route.fulfill({ status: 200, body: "{}" }));
}

/** Click "Continue with SoundCloud" and return the URL the browser was sent to. */
async function continueTarget(page: Page): Promise<URL> {
  const sent = new Promise<URL>((resolve) => {
    page.route("**/api/auth/login**", (route) => {
      resolve(new URL(route.request().url()));
      return route.fulfill({ status: 200, contentType: "text/html", body: "<p>stub</p>" });
    });
  });
  await page.getByRole("button", { name: "Continue with SoundCloud" }).click();
  return sent;
}

for (const tool of TOOL_PAGES) {
  test(`${tool.path}: one h1, the Connect button opens ${tool.href}`, async ({ page }) => {
    await page.goto(tool.path);

    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(tool.heading);

    const connect = page.getByRole("link", { name: "Connect with SoundCloud" });
    await expect(connect).toHaveCount(1);
    await expect(connect).toHaveAttribute("href", `/login/?next=${encodeURIComponent(`${tool.href}/`)}`);

    // The questions are lib/faq.ts entries, word for word.
    for (const faq of tool.faqs) {
      expect(ALL_FAQS).toContainEqual(faq);
      await expect(page.getByText(faq.question, { exact: true })).toBeVisible();
    }

    const main = page.getByRole("main");
    await expect(main.getByRole("link", { name: "All questions about Track Toolkit" })).toHaveAttribute("href", "/faq/");
    for (const href of tool.related) {
      const related = TOOL_PAGES.find((candidate) => candidate.href === href)!;
      await expect(main.locator(`a[href="${related.path}"]`)).toHaveCount(1);
    }
  });
}

test("the Connect button lands in the tool after sign-in", async ({ page }) => {
  await signedOut(page);
  await page.goto("/tools/combine-playlists/");
  await page.getByRole("link", { name: "Connect with SoundCloud" }).click();
  await expect(page).toHaveURL(/\/login\/\?next=%2Fcombine%2F$/);

  const target = await continueTarget(page);
  expect(target.pathname).toBe("/api/auth/login");
  expect(target.searchParams.get("redirect_path")).toBe("/combine/");
});

for (const next of ["https://evil.example/", "//evil.example/", "/admin/", "/combine/../account/"]) {
  test(`the login page ignores next=${next}`, async ({ page }) => {
    await signedOut(page);
    await page.goto(`/login/?next=${encodeURIComponent(next)}`);
    const target = await continueTarget(page);
    expect(target.pathname).toBe("/api/auth/login");
    expect(target.search).toBe("");
  });
}

test("a signed-in visitor goes straight to the tool", async ({ page }) => {
  await mockApi(page);
  await page.goto("/login/?next=%2Fset-to-playlist%2F");
  await expect(page).toHaveURL(/\/set-to-playlist\/$/);
});

test("the home page's feature cards link to the public tool pages", async ({ page }) => {
  await page.goto("/");
  const features = page.locator("#features");
  // Export and Playlist Cloner have a public page but no feature card on
  // the home page; the footer and /tools/ link to them.
  const NO_CARD = ["/export", "/playlist-cloner"];
  for (const tool of TOOL_PAGES) {
    await expect(features.locator(`a[href="${tool.path}"]`)).toHaveCount(NO_CARD.includes(tool.href) ? 0 : 1);
    await expect(features.locator(`a[href="${tool.href}"], a[href="${tool.href}/"]`)).toHaveCount(0);
  }
  // A tool with no public page still opens the tool (Next writes the
  // trailing slash, `trailingSlash: true`).
  await expect(features.locator('a[href="/playlist-modifier/"]')).toHaveCount(1);
});

test("the footer's Tools column lists every tool page", async ({ page }) => {
  await page.goto("/");
  const footer = page.getByRole("contentinfo");
  for (const tool of TOOL_PAGES) {
    await expect(footer.getByRole("link", { name: tool.name, exact: true })).toHaveAttribute("href", tool.path);
  }
});

test("/faq/ links an answer to the tool page it is about", async ({ page }) => {
  await page.goto("/faq/");
  await page.getByText("Can I see who doesn't follow me back?", { exact: true }).click();
  await expect(page.getByRole("link", { name: "About Following Manager" }).first()).toHaveAttribute(
    "href",
    "/tools/following-manager/",
  );
});
