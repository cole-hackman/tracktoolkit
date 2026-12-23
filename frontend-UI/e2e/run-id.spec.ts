import { test, expect } from "@playwright/test";
import { mockApi } from "./fixtures/api";

/**
 * A bulk action carries a run id the server can tie its requests together
 * with (src/lib/run-id.ts, server/lib/run-info.js). Checked in a real page:
 * the field is built at the moment the user confirms.
 */
test("playlist to likes sends a run with every bulk-like request", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "the request body does not depend on the viewport");
  await mockApi(page);
  await page.emulateMedia({ reducedMotion: "reduce" });

  type Body = { trackIds: number[]; run?: { id: string; total: number; index: number; chunks: number } };
  const bodies: Body[] = [];
  await page.route("**/api/likes/tracks/bulk-like", async (route) => {
    const body = route.request().postDataJSON() as Body;
    bodies.push(body);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ rateLimited: false, results: body.trackIds.map((trackId) => ({ trackId, status: "ok" })) }),
    });
  });

  await page.goto("/playlist-to-likes/");
  await page.getByRole("button", { name: "Sample Playlist 1", exact: true }).click();
  const like = page.getByRole("button", { name: /^Like \d+ Tracks?$/ });
  await expect(like).toBeEnabled();
  await like.click();
  await expect.poll(() => bodies.length).toBeGreaterThan(0);
  await page.waitForLoadState("networkidle");

  const sent = bodies.reduce((n, b) => n + b.trackIds.length, 0);
  const ids = new Set(bodies.map((b) => b.run?.id));
  expect(ids.size).toBe(1);
  expect([...ids][0]).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  bodies.forEach((body, i) => {
    expect(body.run).toMatchObject({ total: sent, index: i, chunks: bodies.length });
  });
});
