import { expect, test } from "@playwright/test";
import { fingerprintHtml } from "../scripts/page-fingerprint.cjs";
import { PUBLIC_PAGES as REGISTRY } from "../src/lib/public-pages";

/**
 * Search-facing invariants of the static export, read from the raw HTML a
 * crawler gets (no JavaScript). Each one was wrong on the live site after the
 * tracktoolkit.com move: every public page carried the homepage's og:url, the
 * WebSite JSON-LD advertised a search the site does not have (Google crawled
 * the literal `/?q={search_term_string}`), the 404 emitted two contradictory
 * robots tags, and robots.txt disallowed the same pages that carry noindex, so
 * crawlers could never read the noindex.
 *
 * These are per-document facts, not layout ones, so they run once.
 */
test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "per-document facts, not viewport ones");
});

const ORIGIN = "https://tracktoolkit.com";
// Written out by hand, not read from lib/public-pages.ts, so a page dropped
// from that registry (and so from the sitemap) fails here.
const TOOL_PAGES = [
  "/tools/combine-playlists/",
  "/tools/likes-to-playlist/",
  "/tools/like-manager/",
  "/tools/following-manager/",
  "/tools/set-to-playlist/",
  "/tools/playlist-health-check/",
  "/tools/playlist-keyword-search/",
  "/tools/repost-manager/",
  "/tools/export/",
  "/tools/playlist-cloner/",
];
const GUIDE_PAGES = [
  "/guides/soundcloud-500-track-playlist-limit/",
  "/guides/remove-unavailable-tracks-from-soundcloud-playlists/",
  "/guides/1001tracklists-to-soundcloud-playlist/",
  "/guides/export-soundcloud-likes/",
];
const PUBLIC_PAGES = [
  "/",
  "/about/",
  "/faq/",
  "/tools/",
  ...TOOL_PAGES,
  "/guides/",
  ...GUIDE_PAGES,
  "/privacy/",
  "/terms/",
  "/accessibility/",
];

function metaContent(html: string, attr: "name" | "property", key: string): string[] {
  const re = new RegExp(`<meta[^>]*${attr}="${key}"[^>]*content="([^"]*)"`, "g");
  return [...html.matchAll(re)].map((m) => m[1]);
}

function canonical(html: string): string[] {
  return [...html.matchAll(/<link[^>]*rel="canonical"[^>]*href="([^"]*)"/g)].map((m) => m[1]);
}

for (const path of PUBLIC_PAGES) {
  test(`${path} describes itself, not the homepage`, async ({ request }) => {
    const res = await request.get(path);
    expect(res.status()).toBe(200);
    const html = await res.text();

    expect(canonical(html)).toEqual([`${ORIGIN}${path}`]);
    expect(metaContent(html, "property", "og:url")).toEqual([`${ORIGIN}${path}`]);
    expect(metaContent(html, "name", "robots")).toEqual(["index, follow"]);

    const [title] = html.match(/<title>([^<]*)<\/title>/)?.slice(1) ?? [];
    expect(metaContent(html, "property", "og:title")).toEqual([title]);
    // Longer ones are cut in the results page (about 580px and 920px there).
    const shown = (text: string) => text.replace(/&[a-z]+;|&#\w+;/g, "&").length;
    expect(shown(title), title).toBeLessThanOrEqual(62);
    const [description] = metaContent(html, "name", "description");
    expect(shown(description), description).toBeLessThanOrEqual(132);
  });
}

test("no JSON-LD advertises a site search", async ({ request }) => {
  for (const path of PUBLIC_PAGES) {
    const html = await (await request.get(path)).text();
    expect(html, path).not.toContain("SearchAction");
    expect(html, path).not.toContain("search_term_string");
  }
});

for (const path of ["/combine/", "/dashboard/", "/login/", "/extension/connected/"]) {
  test(`${path} carries exactly one robots tag, and it is noindex`, async ({ request }) => {
    const html = await (await request.get(path)).text();
    const robots = metaContent(html, "name", "robots");
    expect(robots).toHaveLength(1);
    expect(robots[0]).toMatch(/^noindex/);
  });
}

// Next always injects its own `noindex` into the not-found page, so one tag is
// not reachable from metadata. What matters is that nothing contradicts it:
// the root layout's `index, follow` used to sit beside it.
test("the 404 says noindex in every robots tag it has", async ({ request }) => {
  const res = await request.get("/no-such-page/");
  expect(res.status()).toBe(404);
  const robots = metaContent(await res.text(), "name", "robots");
  expect(robots.length).toBeGreaterThan(0);
  for (const value of robots) expect(value).toMatch(/^noindex/);
});

test("robots.txt blocks only the API and the admin console", async ({ request }) => {
  const body = await (await request.get("/robots.txt")).text();
  const disallowed = body
    .split("\n")
    .filter((line) => line.startsWith("Disallow:"))
    .map((line) => line.replace("Disallow:", "").trim());
  expect(disallowed).toEqual(["/api/", "/admin"]);
  expect(body).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
});

test("every sitemap URL is a public page this suite checks", async ({ request }) => {
  const xml = await (await request.get("/sitemap.xml")).text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  expect(locs).toEqual(PUBLIC_PAGES.map((p) => `${ORIGIN}${p}`));
});

test("each sitemap lastmod is the registry's date", async ({ request }) => {
  const xml = await (await request.get("/sitemap.xml")).text();
  const entries = [...xml.matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g)].map(
    (m) => [m[1], m[2]],
  );
  expect(entries).toEqual(REGISTRY.map((page) => [`${ORIGIN}${page.path}`, page.lastmod]));
});

// sitemap.xml is generated from lib/public-pages.ts, whose dates are kept by
// hand. A page whose text changed without its entry changing fails here, so
// a stale lastmod cannot ship. The fix is in the failure message.
for (const { path, lastmod, fingerprint } of REGISTRY) {
  test(`${path} changed only with its lastmod`, async ({ request }) => {
    const current = fingerprintHtml(await (await request.get(path)).text());
    expect(
      current,
      `The text of ${path} changed. In src/lib/public-pages.ts set its lastmod (now ${lastmod}) ` +
        `to the day this ships and its fingerprint to "${current}".`,
    ).toBe(fingerprint);
  });
}

function jsonLd(html: string): Array<Record<string, unknown>> {
  return [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map((m) =>
    JSON.parse(m[1]),
  );
}

for (const path of [...TOOL_PAGES, ...GUIDE_PAGES]) {
  test(`${path} has a BreadcrumbList that ends at itself`, async ({ request }) => {
    const html = await (await request.get(path)).text();
    const lists = jsonLd(html).filter((data) => data["@type"] === "BreadcrumbList");
    expect(lists).toHaveLength(1);
    const items = lists[0].itemListElement as Array<{ position: number; name: string; item: string }>;
    const section = path.startsWith("/tools/") ? "/tools/" : "/guides/";
    expect(items.map((i) => i.item)).toEqual([`${ORIGIN}/`, `${ORIGIN}${section}`, `${ORIGIN}${path}`]);
    expect(items.map((i) => i.position)).toEqual([1, 2, 3]);
    // No FAQPage outside /faq/, and no ratings anywhere.
    expect(html).not.toContain('"FAQPage"');
    expect(html).not.toContain("aggregateRating");
  });
}

for (const path of ["/about/", "/faq/", "/privacy/", "/terms/", "/accessibility/"]) {
  test(`${path} has a BreadcrumbList from Home to itself`, async ({ request }) => {
    const lists = jsonLd(await (await request.get(path)).text()).filter(
      (data) => data["@type"] === "BreadcrumbList",
    );
    expect(lists).toHaveLength(1);
    const items = lists[0].itemListElement as Array<{ item: string }>;
    expect(items.map((i) => i.item)).toEqual([`${ORIGIN}/`, `${ORIGIN}${path}`]);
  });
}

test("/faq/ keeps its FAQPage and the free SoftwareApplication", async ({ request }) => {
  const data = jsonLd(await (await request.get("/faq/")).text());
  expect(data.some((d) => d["@type"] === "FAQPage")).toBe(true);
  const app = data.find((d) => d["@type"] === "SoftwareApplication");
  expect(app?.offers).toEqual({ "@type": "Offer", price: "0", priceCurrency: "USD" });
});
