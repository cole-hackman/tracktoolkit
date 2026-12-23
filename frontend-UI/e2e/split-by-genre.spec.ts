import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mockApi } from "./fixtures/api";

/**
 * /split-by-genre/ end to end against mocked likes and the two Split by
 * Genre endpoints. What it pins:
 *  - it is admin-only: a non-admin sees "Not available" and nothing is read,
 *    and the tool is in neither the navigation nor the dashboard;
 *  - groups come from the server's answer, small ones start unticked, and
 *    ungrouped tracks are listed but never sent;
 *  - the create request carries only ticked groups, under the edited names,
 *    and nothing is sent before the confirmation;
 *  - a partly failed run says so per playlist;
 *  - no serious axe violations, no horizontal overflow, and the create bar
 *    clears the mobile tab bar.
 */

const GENRES: Array<[string, string | null, string | null]> = [
  ...Array.from({ length: 6 }, () => ["Deep House", "deep-house", "house"] as [string, string, string]),
  ...Array.from({ length: 5 }, () => ["Techno", "techno", "techno"] as [string, string, string]),
  ["Tech House", "tech-house", "house"],
  ["Pop", "pop", "pop"],
  ["Free Download", null, null],
  ["", null, null],
];

const LIKES = GENRES.map(([genre], i) => ({
  id: 700 + i,
  title: `Track ${i + 1}`,
  genre,
  tag_list: "",
  user: { username: "artist" },
  access: "playable",
}));

const LABELS = { house: "House", "deep-house": "Deep House", "tech-house": "Tech House", techno: "Techno", pop: "Pop" };
const ADMIN_USER = { userId: "u1", soundcloudId: 1000001, username: "testuser", displayName: "Test User", avatarUrl: null, isAdmin: true };

interface SplitBody {
  groups: Array<{ title: string; trackIds: number[] }>;
  source?: string;
  run?: { id: string; total: number; index: number; chunks: number };
}

async function open(page: Page, { failTechno = false } = {}): Promise<{ split: SplitBody[]; classify: number }> {
  await mockApi(page);
  await page.route((url) => url.pathname === "/api/auth/me", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ADMIN_USER) }),
  );
  const captured = { split: [] as SplitBody[], classify: 0 };
  await page.route((url) => url.pathname === "/api/likes", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ collection: LIKES, total_results: LIKES.length }) }),
  );
  await page.route((url) => url.pathname === "/api/genres/classify", async (route) => {
    captured.classify += 1;
    const { tracks } = route.request().postDataJSON() as { tracks: Array<{ id: number }> };
    const results = tracks.map(({ id }) => {
      const [, slug, family] = GENRES[id - 700];
      return { id, slug, family, via: slug ? "genre" : null };
    });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ results, labels: LABELS }) });
  });
  await page.route((url) => url.pathname === "/api/playlists/split", async (route) => {
    const body = route.request().postDataJSON() as SplitBody;
    captured.split.push(body);
    const results = body.groups.map((group, i) =>
      failTechno && group.title.includes("Techno")
        ? { title: group.title, status: "failed", playlists: [], added: 0, missing: 0, error: "SoundCloud refused this playlist" }
        : {
            title: group.title,
            status: "created",
            playlists: [{ id: 900 + i, title: group.title, permalink_url: `https://soundcloud.com/testuser/sets/${900 + i}`, trackCount: group.trackIds.length }],
            added: group.trackIds.length,
            missing: 0,
          },
    );
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ results, rateLimited: false, stopped: false }) });
  });
  await page.goto("/split-by-genre/");
  await expect(page.getByRole("heading", { level: 1, name: "Split by Genre" })).toBeVisible();
  return captured;
}

async function chooseLikes(page: Page) {
  await page.getByRole("button", { name: "Liked Tracks" }).click();
  await expect(page.locator("#split-groups").getByText("15 tracks: 13 in 3 groups, 2 ungrouped")).toBeVisible();
}

async function checkPage(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag22aa"]).analyze();
  const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking, JSON.stringify(blocking, null, 2)).toEqual([]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test("admin only: a non-admin gets 'Not available', and nothing is fetched", async ({ page }) => {
  await mockApi(page); // FAKE_USER is not an admin
  const calls: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path === "/api/likes" || path === "/api/genres/classify" || path === "/api/playlists/split") calls.push(path);
  });
  await page.goto("/split-by-genre/");
  await expect(page.getByRole("heading", { level: 1, name: "Not available" })).toBeVisible();
  expect(calls).toEqual([]);
});

test("not linked from the navigation or the dashboard, even for an admin", async ({ page }) => {
  await open(page);
  await page.goto("/dashboard/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator('a[href^="/split-by-genre"]')).toHaveCount(0);
});

test("the source step passes axe and does not overflow", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("button", { name: "Liked Tracks" })).toBeVisible();
  await checkPage(page);
});

test("groups, ticks, an edited name and the create request", async ({ page }) => {
  const captured = await open(page);
  await chooseLikes(page);

  // Genre view: House (7), Techno (5), Pop (1). Pop is under 5, so unticked.
  const groups = page.getByRole("list", { name: "Genre groups" });
  await expect(groups.getByRole("checkbox")).toHaveCount(3);
  await expect(page.getByRole("checkbox", { name: "House, 7 tracks" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Techno, 5 tracks" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Pop, 1 track" })).not.toBeChecked();
  await expect(page.getByText("12 tracks into 2 new private playlists · 3 not included")).toBeVisible();

  // Ungrouped tracks are listed, with the text that failed to match.
  await page.getByRole("button", { name: "Show details for ungrouped tracks" }).click();
  await expect(page.getByText("Genre field says “Free Download”")).toBeVisible();
  await expect(page.getByText("No genre or tags")).toBeVisible();

  // Subgenre view folds Tech House (1) into House and keeps Deep House (6).
  await page.getByRole("button", { name: "Subgenre", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Deep House, 6 tracks" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "House (other), 1 track" })).not.toBeChecked();
  await page.getByRole("button", { name: "Genre", exact: true }).click();

  // Rename House, and see its tracks.
  await page.getByRole("button", { name: "Show details for House" }).click();
  const name = page.getByLabel("Playlist name");
  await expect(name).toHaveValue("Likes · House");
  await name.fill("House & friends");
  await expect(page.getByText("Deep House · matched on its genre").first()).toBeVisible();

  await checkPage(page);

  // The create bar sits above the tab bar, not under it.
  const create = page.getByRole("button", { name: "Create 2 playlists" });
  const box = await create.boundingBox();
  const nav = await page.locator("nav.fixed.bottom-0").first().boundingBox().catch(() => null);
  if (box && nav && nav.height > 0) expect(box.y + box.height).toBeLessThanOrEqual(nav.y + 1);

  await create.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("2 new private playlists");
  await expect(dialog).toContainText("Your likes are not changed");
  expect(captured.split).toEqual([]);
  await dialog.getByRole("button", { name: "Create 2 playlists" }).click();

  await expect(page.getByRole("heading", { name: "Playlists created" })).toBeVisible();
  expect(captured.split).toHaveLength(1);
  const body = captured.split[0];
  expect(body.source).toBe("likes");
  expect(body.groups.map((g) => [g.title, g.trackIds.length])).toEqual([
    ["House & friends", 7],
    ["Likes · Techno", 5],
  ]);
  const sent = body.groups.flatMap((g) => g.trackIds);
  expect(new Set(sent).size).toBe(sent.length);
  for (const id of [712, 713, 714]) expect(sent).not.toContain(id); // Pop (unticked) and the two ungrouped
  expect(body.run).toMatchObject({ total: 12, index: 0, chunks: 1 });
  await expect(page.getByRole("link", { name: /House & friends on SoundCloud/ })).toHaveAttribute("href", "https://soundcloud.com/testuser/sets/900");

  // Created groups are unticked afterwards, so a second click cannot copy them again.
  await expect(page.getByRole("checkbox", { name: "House, 7 tracks" })).not.toBeChecked();
  await expect(page.getByText("Tick at least one group.")).toBeVisible();
  await checkPage(page);
});

test("a failed playlist is reported and stays ticked", async ({ page }) => {
  await open(page, { failTechno: true });
  await chooseLikes(page);
  await page.getByRole("button", { name: "Create 2 playlists" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Create 2 playlists" }).click();
  await expect(page.getByRole("heading", { name: "1 of 2 playlists created" })).toBeVisible();
  await expect(page.getByText("SoundCloud refused this playlist")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Techno, 5 tracks" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "House, 7 tracks" })).not.toBeChecked();
  await expect(page.locator("#main-content").getByText("Those are still ticked below")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create 1 playlist" })).toBeEnabled();
});

test("a retry sends only what failed, never a second copy", async ({ page }) => {
  const captured = await open(page, { failTechno: true });
  await chooseLikes(page);
  await page.getByRole("button", { name: "Create 2 playlists" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Create 2 playlists" }).click();
  await expect(page.getByRole("heading", { name: "1 of 2 playlists created" })).toBeVisible();
  await page.getByRole("button", { name: "Create 1 playlist" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Create 1 playlist" }).click();
  await expect.poll(() => captured.split.length).toBe(2);
  expect(captured.split[1].groups.map((g) => g.title)).toEqual(["Likes · Techno"]);
});

test("a lost answer is reported as unknown and is not sent again", async ({ page }) => {
  const captured = await open(page);
  await page.route((url) => url.pathname === "/api/playlists/split", (route) => {
    captured.split.push(route.request().postDataJSON() as SplitBody);
    return route.abort("connectionreset");
  });
  await chooseLikes(page);
  await page.getByRole("button", { name: "Create 2 playlists" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Create 2 playlists" }).click();
  await expect(page.getByRole("heading", { name: "Couldn't confirm the playlists" })).toBeVisible();
  await expect(page.locator("#main-content").getByText("may or may not exist. Check SoundCloud")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "House, 7 tracks" })).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Techno, 5 tracks" })).not.toBeChecked();
  await expect(page.getByText("Tick at least one group.")).toBeVisible();
  expect(captured.split).toHaveLength(1);
});

test("tick all and untick all", async ({ page }) => {
  await open(page);
  await chooseLikes(page);
  await page.getByRole("button", { name: "Tick all" }).click();
  await expect(page.getByRole("checkbox", { name: "Pop, 1 track" })).toBeChecked();
  await page.getByRole("button", { name: "Untick all" }).click();
  await expect(page.locator("#split-groups").getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(page.getByText("Tick at least one group.")).toBeVisible();
});

test("change source returns to the picker", async ({ page }) => {
  await open(page);
  await chooseLikes(page);
  await page.getByRole("button", { name: "Change source" }).click();
  await expect(page.getByRole("heading", { name: "Choose what to split" })).toBeVisible();
});
