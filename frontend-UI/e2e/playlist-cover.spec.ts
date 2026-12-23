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
          failed: [],
          rateLimited: false,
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
  const refused = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/playlists/covers");
  await page.goto("/combine/");
  expect((await refused).status()).toBe(500);

  await expect(cover(page, "Four Tracks").locator("img")).toHaveAttribute("src", AVATAR);
  await expect(cover(page, "Four Tracks")).toHaveAttribute("data-cover", "placeholder");
  await page.getByRole("checkbox", { name: "Four Tracks", exact: true }).check();
  await expect(page.getByText("Something went wrong")).toHaveCount(0);
});

test("a playlist the server could not read keeps its placeholder while the others get covers", async ({ page }) => {
  await mockApi(page);
  await servePlaylists(page);
  await page.route(
    (url) => url.pathname === "/api/playlists/covers",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ covers: { 3: [art("e")], 4: [] }, failed: [2], rateLimited: true }),
      }),
  );
  await page.goto("/combine/");

  await expect(cover(page, "Two Tracks")).toHaveAttribute("data-cover", "single");
  await expect(cover(page, "Four Tracks")).toHaveAttribute("data-cover", "placeholder");
  await expect(cover(page, "Four Tracks").locator("img")).toHaveAttribute("src", AVATAR);
});

test("rows inside the picker's scroller are asked for in batches, not one request each", async ({ page }) => {
  await mockApi(page);
  const many = Array.from({ length: 60 }, (_, i) => ({
    id: 500 + i,
    title: `Playlist ${i + 1}`,
    track_count: 10,
    artwork_url: null,
    coverUrl: AVATAR,
  }));
  await page.route(
    (url) => url.hostname === "i1.sndcdn.com",
    (route) => route.fulfill({ status: 200, contentType: "image/png", body: PIXEL }),
  );
  await page.route(
    (url) => url.pathname === "/api/playlists",
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ collection: many, total: many.length }) })
        : route.fallback(),
  );
  const asked: number[] = [];
  await page.route(
    (url) => url.pathname === "/api/playlists/covers",
    (route) => {
      const ids = (new URL(route.request().url()).searchParams.get("ids") ?? "").split(",").map(Number);
      asked.push(ids.length);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ covers: Object.fromEntries(ids.map((id) => [id, [art("a"), art("b"), art("c"), art("d")]])), failed: [], rateLimited: false }),
      });
    },
  );
  await page.goto("/combine/");
  await expect(cover(page, "Playlist 1")).toHaveAttribute("data-cover", "grid");
  // Not the whole library up front.
  expect(asked.reduce((a, b) => a + b, 0)).toBeLessThan(60);

  // Scroll the list to its end in small steps, as a wheel does.
  const last = page.getByRole("checkbox", { name: "Playlist 60", exact: true });
  for (let i = 0; i < 20; i++) {
    await page.getByRole("checkbox", { name: "Playlist 1", exact: true }).evaluate((el) => {
      let node: HTMLElement | null = el.parentElement;
      while (node && !["auto", "scroll"].includes(getComputedStyle(node).overflowY)) node = node.parentElement;
      (node ?? document.scrollingElement!).scrollBy(0, 220);
    });
    await page.waitForTimeout(30);
  }
  await last.scrollIntoViewIfNeeded();
  await expect(cover(page, "Playlist 60")).toHaveAttribute("data-cover", "grid");

  // Every playlist asked for once, in far fewer requests than rows.
  expect(asked.reduce((a, b) => a + b, 0)).toBe(60);
  expect(asked.length).toBeLessThanOrEqual(12);
  expect(Math.max(...asked)).toBeLessThanOrEqual(20);
});

test("while covers are on their way the tile is plain grey, not the owner's avatar", async ({ page }) => {
  await mockApi(page);
  await servePlaylists(page);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname === "/api/playlists/covers",
    async (route) => {
      await held;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ covers: { 2: [art("a"), art("b"), art("c"), art("d")], 3: [art("e")], 4: [] }, failed: [], rateLimited: false }),
      });
    },
  );
  await page.goto("/combine/");

  for (const title of ["Four Tracks", "Two Tracks", "Empty One"]) {
    await expect(cover(page, title)).toHaveAttribute("data-cover", "loading");
    await expect(cover(page, title).locator("img")).toHaveCount(0);
  }
  // Same box, so nothing moves when the cover arrives.
  const box = await cover(page, "Four Tracks").boundingBox();
  expect(Math.round(box!.width)).toBe(48);
  expect(Math.round(box!.height)).toBe(48);
  // A playlist with its own artwork never waits.
  await expect(cover(page, "Has Own Art")).toHaveAttribute("data-cover", "own");

  release();
  await expect(cover(page, "Four Tracks")).toHaveAttribute("data-cover", "grid");
  await expect(cover(page, "Two Tracks")).toHaveAttribute("data-cover", "single");
  // The avatar is only for a playlist with nothing to show.
  await expect(cover(page, "Empty One")).toHaveAttribute("data-cover", "placeholder");
  await expect(cover(page, "Empty One").locator("img")).toHaveAttribute("src", AVATAR);
});
