import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Breadcrumbs } from "@/components/public/Breadcrumbs";
import { PublicShell } from "@/components/public/PublicShell";
import { GUIDES, guidePath } from "@/lib/guides";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: "/guides/",
  title: "SoundCloud Guides · Track Toolkit",
  description:
    "Short guides to common SoundCloud problems: the 500-track playlist limit, blocked and deleted tracks, turning a DJ set into a playlist, and backing up your likes.",
});

export default function GuidesIndex() {
  return (
    <PublicShell>
      <Breadcrumbs
        items={[
          { name: "Home", path: "/" },
          { name: "Guides", path: "/guides/" },
        ]}
      />
      <h1 className="text-balance font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
        Guides
      </h1>
      <p className="mt-4 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
        Short answers to SoundCloud problems that come up again and again,
        each ending in the tool that solves it.
      </p>

      <ul className="mt-10 space-y-3">
        {GUIDES.map((guide) => (
          <li key={guide.slug}>
            <Link
              href={guidePath(guide)}
              className="group block rounded-xl border bg-card p-4 shadow-sm transition hover:border-primary/60 sm:p-6"
            >
              <span className="block text-lg font-semibold text-foreground">{guide.heading}</span>
              <span className="mt-2 block text-sm leading-relaxed text-muted-foreground">{guide.description}</span>
              <span className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary-text">
                Read the guide
                <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </PublicShell>
  );
}
