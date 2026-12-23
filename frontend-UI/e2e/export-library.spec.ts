import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mockApi } from "./fixtures/api";

test("export/library: filters playlists by who made them and downloads one CSV", async ({ page }) => {
  await mockApi(page);
  await page.goto("/export/library/");

  // Everything is included to start with: likes, three own, two liked.
  await expect(page.getByText("Exporting liked tracks and 5 playlists.")).toBeVisible();
  await expect(page.getByText("Liked · by otherdj").first()).toBeVisible();

  await page.getByRole("button", { name: "Made by me", exact: true }).click();
  await expect(page.getByText("Exporting liked tracks and 3 playlists.")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Liked Playlist 1" })).toHaveCount(0);

  await page.getByRole("button", { name: "Liked", exact: true }).click();
  await page.getByRole("checkbox", { name: "Liked Playlist 2" }).uncheck();
  await expect(page.getByText("Exporting liked tracks and 1 playlist.")).toBeVisible();

  await page.getByRole("checkbox", { name: "Include liked tracks" }).uncheck();
  await page.getByRole("button", { name: "Build export" }).click();
  await expect(page.getByRole("heading", { name: "6 rows ready" })).toBeVisible();

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^soundcloud-library-\d{4}-\d{2}-\d{2}\.csv$/);
  const lines = (await readFile(await download.path(), "utf8")).split("\n");
  expect(lines).toHaveLength(7);
  expect(lines[1].startsWith('"Liked playlist","Liked Playlist 1","otherdj",')).toBe(true);

  // Changing the choice drops the built file rather than leaving a stale one.
  await page.getByRole("button", { name: "All", exact: true }).click();
  await expect(page.getByRole("button", { name: "Download CSV" })).toHaveCount(0);

  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag22aa"]).analyze();
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
});

test("export/library: a playlist that fails to load is named and left out", async ({ page }) => {
  await mockApi(page);
  await page.route("**/api/playlists/12", (route) =>
    route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "gone" }) }),
  );
  await page.goto("/export/library/");
  await page.getByRole("button", { name: "Build export" }).click();
  // 5 likes + 4 playlists of 6.
  await expect(page.getByRole("heading", { name: "29 rows ready" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /^Liked Playlist 2$/ })).toBeVisible();
});
