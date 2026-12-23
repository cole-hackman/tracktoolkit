import { test, expect, type Page } from "@playwright/test";
import { PUBLIC_STATS_SNAPSHOT, tracksLabel, usersLabel } from "../src/lib/public-stats";
import { ALL_FAQS } from "../src/lib/faq";

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "content facts, not layout ones");
});

const SNAPSHOT_USERS = `Trusted by ${usersLabel(PUBLIC_STATS_SNAPSHOT.lifetimeUsers)} SoundCloud users`;
const SNAPSHOT_TRACKS = `${tracksLabel(PUBLIC_STATS_SNAPSHOT.tracksProcessed)} tracks processed`;

async function stubStats(page: Page, status: number, body: unknown) {
  await page.route("**/api/stats/public", (route) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }),
  );
}

test("the static HTML carries the snapshot figures, for crawlers and no-JS visitors", async ({ request }) => {
  const html = await (await request.get("/")).text();
  expect(html).toContain(usersLabel(PUBLIC_STATS_SNAPSHOT.lifetimeUsers));
  expect(html).toContain(tracksLabel(PUBLIC_STATS_SNAPSHOT.tracksProcessed));
  expect(html).not.toContain("3,500+");
});

test("the landing page shows today's figures from /api/stats/public", async ({ page }) => {
  await stubStats(page, 200, {
    lifetimeUsers: 6_234,
    tracksProcessed: 4_120_000,
    updatedAt: "2027-01-01T00:00:00.000Z",
    formatted: { lifetimeUsers: "6,234", tracksProcessed: "4,120,000" },
  });
  await page.goto("/");
  await expect(page.getByText("Trusted by 6,200+ SoundCloud users")).toBeVisible();
  await expect(page.getByText("4.1 million+ tracks processed")).toBeVisible();
});

test("a counter the endpoint reports as null keeps the snapshot", async ({ page }) => {
  await stubStats(page, 200, { lifetimeUsers: null, tracksProcessed: 4_120_000 });
  await page.goto("/");
  await expect(page.getByText("4.1 million+ tracks processed")).toBeVisible();
  await expect(page.getByText(SNAPSHOT_USERS)).toBeVisible();
});

test("a failed request keeps the snapshot", async ({ page }) => {
  await stubStats(page, 503, { error: "unavailable" });
  await page.goto("/");
  await expect(page.getByText(SNAPSHOT_USERS)).toBeVisible();
  await expect(page.getByText(SNAPSHOT_TRACKS)).toBeVisible();
});

test("every question on /faq is in its FAQPage JSON-LD, and nothing else is", async ({ page }) => {
  await page.goto("/faq/");
  const onPage = await page
    .locator("article h3, article summary > span:first-child")
    .allTextContents();

  const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
  const faqPage = blocks.map((text) => JSON.parse(text)).find((data) => data["@type"] === "FAQPage");
  expect(faqPage, "FAQPage JSON-LD").toBeTruthy();
  const inJsonLd = faqPage.mainEntity.map((q: { name: string }) => q.name);

  expect(onPage.map((q) => q.trim())).toEqual(inJsonLd);
  expect(inJsonLd).toEqual(ALL_FAQS.map((faq) => faq.question));
  for (const q of faqPage.mainEntity) {
    expect(q.acceptedAnswer.text.length, q.name).toBeGreaterThan(20);
  }
});

test("the landing page's FAQ teaser emits no FAQPage JSON-LD", async ({ request }) => {
  const html = await (await request.get("/")).text();
  expect(html).not.toContain('"FAQPage"');
});
