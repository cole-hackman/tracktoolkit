import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Breadcrumbs } from "@/components/public/Breadcrumbs";
import { LibraryFlow } from "@/components/public/LibraryFlow";
import { PublicShell } from "@/components/public/PublicShell";
import { NAV_LINKS } from "@/lib/nav";
import { pageMetadata } from "@/lib/seo";
import { TOOL_PAGES } from "@/lib/tool-pages";

export const metadata: Metadata = pageMetadata({
  path: "/tools/",
  title: "SoundCloud Tools: Merge, Bulk Unlike, Unfollow · Track Toolkit",
  description:
    "Free SoundCloud tools: merge playlists past 500 tracks, turn likes or a DJ set into a playlist, and unlike or unfollow in bulk.",
});

// Every tool in the app except the dashboard, as the landing page counts
// them, so this number follows nav.ts.
const TOOL_COUNT = NAV_LINKS.filter((link) => link.href !== "/dashboard").length;

export default function ToolsIndex() {
  return (
    <PublicShell>
      <Breadcrumbs
        items={[
          { name: "Home", path: "/" },
          { name: "Tools", path: "/tools/" },
        ]}
      />
      <h1 className="text-balance font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
        SoundCloud tools
      </h1>
      <p className="mt-4 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
        Track Toolkit has {TOOL_COUNT} tools for your SoundCloud account, all
        free. Of those, {TOOL_PAGES.length} have a page of their own here;
        the rest are in the app once you connect.
      </p>

      <LibraryFlow className="mt-8" />

      <ul className="mt-10 space-y-3">
        {TOOL_PAGES.map((page) => (
          <li key={page.path}>
            <Link
              href={page.path}
              className="group block rounded-xl border bg-card p-4 shadow-sm transition hover:border-primary/60 sm:p-6"
            >
              <span className="block text-sm font-semibold text-primary-text">{page.name}</span>
              <span className="mt-1 block text-lg font-semibold text-foreground">{page.heading}</span>
              <span className="mt-2 block text-sm leading-relaxed text-muted-foreground">{page.answer}</span>
              <span className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary-text">
                About {page.name}
                <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </PublicShell>
  );
}
