import { test, expect, type Page } from "@playwright/test";
import { mockApi } from "./fixtures/api";

/**
 * A playlist with no artwork of its own shows a 2x2 grid of its first four
 * tracks, not its owner's avatar. The tiles come from one batched request
 * for the playlists on screen that need them, and a failure leaves the old
 * placeholder in place.
 */

// A 1x1 PNG, so no cover image request leaves the test.
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const art = (name: string) => `https://i1.sndcdn.com/artworks-${name}-large.jpg`;
const AVATAR = "https://i1.sndcdn.com/avatars-owner-large.jpg";

const PLAYLISTS = [
  { id: 1, title: "Has Own Art", track_count: 12, artwork_url: art("own"), coverUrl: art("own") },
  { id: 2, title: "Four Tracks", track_count: 40, artwork_url: null, coverUrl: AVATAR },
  { id: 3, title: "Two Tracks", track_count: 2, artwork_url: null, coverUrl: AVATAR },
  { id: 4, title: "Empty One", track_count: 0, artwork_url: null, coverUrl: AVATAR },
];

async function servePlaylists(page: Page) {
  await page.route(
    (url) => url.hostname === "i1.sndcdn.com",
    (route) => route.fulfill({ status: 200, contentType: "image/png", body: PIXEL }),
  );
  await page.route(
    (url) => url.pathname === "/api/playlists",
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ collection: PLAYLISTS, total: PLAYLISTS.length }),
          })
        : route.fallback(),
  );
}

const cover = (page: Page, title: string) =>
  page.getByRole("checkbox", { name: title, exact: true }).locator("xpath=ancestor::label").locator("[data-cover]");

test("artwork-less playlists get a grid of their first four tracks, from one request", async ({ page }) => {
  await mockApi(page);
  await servePlaylists(page);
  const asked: string[] = [];
  await page.route(
    (url) => url.pathname === "/api/playlists/covers",
    (route) => {
      asked.push(new URL(route.request().url()).searchParams.get("ids") ?? "");
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          covers: { 2: [art("a"), art("b"), art("c"), art("d")], 3: [art("e"), art("f")], 4: [] },
        }),
      });
    },
  );
  await page.goto("/combine/");

  const grid = cover(page, "Four Tracks");
  await expect(grid).toHaveAttribute("data-cover", "grid");
  await expect(grid.locator("img")).toHaveCount(4);
  await expect(grid.locator("img").first()).toHaveAttribute("src", art("a"));
  await expect(grid.locator("img").last()).toHaveAttribute("src", art("d"));
  // The grid fills the same 48px box the single image did.
  const box = await grid.boundingBox();
  expect(Math.round(box!.width)).toBe(48);
  expect(Math.round(box!.height)).toBe(48);

  // Fewer than four tracks: the first track alone.
  const single = cover(page, "Two Tracks");
  await expect(single).toHaveAttribute("data-cover", "single");
  await expect(single.locator("img")).toHaveAttribute("src", art("e"));

  // Its own artwork is used as it is, and an empty playlist keeps the avatar.
  await expect(cover(page, "Has Own Art")).toHaveAttribute("data-cover", "own");
  await expect(cover(page, "Has Own Art").locator("img")).toHaveAttribute("src", art("own"));
  await expect(cover(page, "Empty One")).toHaveAttribute("data-cover", "placeholder");
  await expect(cover(page, "Empty One").locator("img")).toHaveAttribute("src", AVATAR);

  // One request, for the three without artwork and not the one with it.
  expect(asked).toHaveLength(1);
  expect(asked[0].split(",").sort()).toEqual(["2", "3", "4"]);

  // Ticking one carries its grid into the Merge Settings list.
  await page.getByRole("checkbox", { name: "Four Tracks", exact: true }).check();
  const picked = page
    .locator("li")
    .filter({ has: page.getByRole("button", { name: "Remove Four Tracks" }) })
    .locator('[data-cover="grid"] img');
  await expect(picked).toHaveCount(4);
  expect(asked).toHaveLength(1);
});

test("a failed covers request leaves the placeholder and the page working", async ({ page }) => {
  await mockApi(page);
  await servePlaylists(page);
  await page.route(
    (url) => url.pathname === "/api/playlists/covers",
    (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Failed to load playlist covers"}' }),
  );
  await page.goto("/combine/");

  await expect(cover(page, "Four Tracks").locator("img")).toHaveAttribute("src", AVATAR);
  await expect(cover(page, "Four Tracks")).toHaveAttribute("data-cover", "placeholder");
  await page.getByRole("checkbox", { name: "Four Tracks", exact: true }).check();
  await expect(page.getByText("Something went wrong")).toHaveCount(0);
});
