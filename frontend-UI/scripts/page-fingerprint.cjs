#!/usr/bin/env node
/**
 * The fingerprint of a public page: a short hash of the visible text of its
 * `<main>`, as a crawler gets it (no JavaScript). `src/lib/public-pages.ts`
 * stores one per page beside its `lastmod`, and `e2e/seo.spec.ts` fails when
 * a page's text changed but its stored fingerprint (and so its date) did not.
 *
 * Run after `npm run build` to print every page's current fingerprint:
 *
 *   node scripts/page-fingerprint.cjs
 *
 * CommonJS so the Playwright specs (compiled to CommonJS) can require it.
 */

const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

/** The text of the first `<main>`, scripts and styles dropped, whitespace collapsed. */
function mainText(html) {
  const match = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/);
  if (!match) throw new Error("no <main> in page");
  return match[1]
    .replace(/<script\b[\s\S]*?<\/script>/g, " ")
    .replace(/<style\b[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** @param {string} html */
function fingerprintHtml(html) {
  return createHash("sha256").update(mainText(html)).digest("hex").slice(0, 16);
}

module.exports = { fingerprintHtml, mainText };

if (require.main === module) {
  const root = join(__dirname, "..");
  const sitemap = readFileSync(join(root, "out", "sitemap.xml"), "utf8");
  const paths = [...sitemap.matchAll(/<loc>https?:\/\/[^/]+([^<]*)<\/loc>/g)].map((m) => m[1]);
  for (const path of paths) {
    const html = readFileSync(join(root, "out", path, "index.html"), "utf8");
    console.log(`${JSON.stringify(path)}: ${JSON.stringify(fingerprintHtml(html))}`);
  }
}
