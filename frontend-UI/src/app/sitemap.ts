import type { MetadataRoute } from "next";
import { PUBLIC_PAGES } from "@/lib/public-pages";
import { SITE_ORIGIN } from "@/lib/seo";

// Written once into out/sitemap.xml by the static export.
export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  return PUBLIC_PAGES.map((page) => ({
    url: `${SITE_ORIGIN}${page.path}`,
    lastModified: page.lastmod,
  }));
}
