import { expect, test } from "@playwright/test";
import { ALL_FAQS } from "../src/lib/faq";
import { GUIDES } from "../src/lib/guides";
import { loginNextPath } from "../src/lib/login-next";
import { PUBLIC_PAGES } from "../src/lib/public-pages";
import { assertToolPagesMatchNav, connectHref, TOOL_PAGES, toolPageForHref, toolPagesForQuestion } from "../src/lib/tool-pages";

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "pure logic; one project is enough");
});

// Names against NAV are checked in the build (assertToolPagesMatchNav in
// app/tools/[slug]/page.tsx): this file cannot import lib/nav.ts.
test("assertToolPagesMatchNav refuses a renamed or missing tool", () => {
  const links = TOOL_PAGES.map((page) => ({ href: page.href, label: page.name }));
  expect(() => assertToolPagesMatchNav(links)).not.toThrow();
  expect(() => assertToolPagesMatchNav(links.slice(1))).toThrow(/is not a NAV tool/);
  expect(() =>
    assertToolPagesMatchNav(links.map((l, i) => (i === 0 ? { ...l, label: "Renamed" } : l))),
  ).toThrow(/in NAV/);
});

test("every tool page has a unique slug and a /tools/ path", () => {
  for (const page of TOOL_PAGES) {
    expect(page.path).toBe(`/tools/${page.slug}/`);
  }
  expect(new Set(TOOL_PAGES.map((p) => p.slug)).size).toBe(TOOL_PAGES.length);
});

test("tool pages carry three to five questions from lib/faq.ts", () => {
  for (const page of TOOL_PAGES) {
    expect(page.faqs.length).toBeGreaterThanOrEqual(3);
    expect(page.faqs.length).toBeLessThanOrEqual(5);
    for (const faq of page.faqs) expect(ALL_FAQS).toContain(faq);
  }
});

test("toolPageForHref takes either slash form, and misses a tool with no page", () => {
  expect(toolPageForHref("/combine")?.slug).toBe("combine-playlists");
  expect(toolPageForHref("/combine/")?.slug).toBe("combine-playlists");
  expect(toolPageForHref("/playlist-compare")).toBeUndefined();
});

test("a FAQ answer links to the tools it is about, not to every page that shows it", () => {
  expect(toolPagesForQuestion("Is Track Toolkit free to use?")).toEqual([]);
  expect(toolPagesForQuestion("Can I unlike, unfollow or remove reposts in bulk?").map((p) => p.href)).toEqual([
    "/like-manager",
    "/following-manager",
    "/repost-manager",
  ]);
});

test("connectHref asks the login page for the tool, with its trailing slash", () => {
  expect(connectHref("/combine")).toBe("/login/?next=%2Fcombine%2F");
});

const TOOL_HREFS = ["/dashboard", "/combine", "/like-manager"];

test("loginNextPath accepts only the tool paths it is given", () => {
  expect(loginNextPath("?next=%2Fcombine%2F", TOOL_HREFS)).toBe("/combine/");
  expect(loginNextPath("?next=/like-manager", TOOL_HREFS)).toBe("/like-manager/");
  for (const bad of [
    "",
    "?next=",
    "?next=https://evil.example/",
    "?next=//evil.example",
    "?next=/admin/",
    "?next=/combine/../account/",
    "?next=/combine/extra",
    "?next=%5Cevil.example",
  ]) {
    expect(loginNextPath(bad, TOOL_HREFS), bad).toBeNull();
  }
});

test("the public page registry covers every tool page and guide, in sitemap order", () => {
  const paths = PUBLIC_PAGES.map((page) => page.path);
  for (const page of TOOL_PAGES) expect(paths).toContain(page.path);
  for (const guide of GUIDES) expect(paths).toContain(`/guides/${guide.slug}/`);
  for (const page of PUBLIC_PAGES) {
    expect(page.lastmod, page.path).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(page.fingerprint, page.path).toMatch(/^[0-9a-f]{16}$/);
  }
});
