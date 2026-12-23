import { test, expect } from "@playwright/test";
import { mockApi } from "./fixtures/api";

/**
 * The dashboard header carries the title and description only. The profile
 * picture used to sit under the description on a phone, alone on its own
 * row; the account block in the sidebar and the More sheet already shows it.
 */
test("the dashboard header shows no profile picture", async ({ page }) => {
  await mockApi(page);
  await page.route(
    (url) => url.pathname === "/api/auth/me",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          userId: "u1",
          soundcloudId: 1000001,
          username: "testuser",
          displayName: "Test User",
          avatarUrl: "https://i1.sndcdn.com/avatars-test-large.jpg",
          avatar_url: "https://i1.sndcdn.com/avatars-test-large.jpg",
          isAdmin: false,
          canDownload: false,
          flags: [],
          experiments: [],
        }),
      }),
  );
  await page.goto("/dashboard/");
  await expect(page.getByLabel("Search tools")).toBeVisible();
  await expect(page.locator("main img[src*='avatars-test']")).toHaveCount(0);
});
