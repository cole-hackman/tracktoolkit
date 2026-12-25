import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Panel } from "@/components/ui/Panel";
import { Breadcrumbs } from "@/components/public/Breadcrumbs";
import { ConnectButton } from "@/components/public/ConnectButton";
import { PublicShell } from "@/components/public/PublicShell";
import { ArticleStructuredData } from "@/components/StructuredData";
import { guidePath, type Guide } from "@/lib/guides";
import { NAV_LINKS } from "@/lib/nav";
import { PUBLIC_PAGES } from "@/lib/public-pages";
import { toolPageForHref } from "@/lib/tool-pages";

/** Body copy: paragraphs, `h2` sections and lists, spaced for reading. */
const prose = [
  "text-base leading-relaxed text-muted-foreground",
  "[&_h2]:mt-10 [&_h2]:font-display [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-foreground sm:[&_h2]:text-2xl",
  "[&_p]:mt-4",
  "[&_ol]:mt-4 [&_ol]:list-decimal [&_ol]:space-y-2 [&_ol]:pl-6",
  "[&_ul]:mt-4 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-6",
  "[&_li]:pl-1 [&_strong]:font-semibold [&_strong]:text-foreground",
  "[&_a]:font-medium [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-2 hover:[&_a]:text-primary-text",
].join(" ");

/**
 * A guide under /guides/: the heading and summary from `lib/guides.ts`, the
 * guide's own body, then the tool that solves the problem. A tool with a
 * public page is linked to it; any other goes straight to Connect.
 */
export function GuidePage({ guide, children }: { guide: Guide; children: React.ReactNode }) {
  const tool = NAV_LINKS.find((link) => link.href === guide.tool);
  if (!tool) throw new Error(`No NAV link for ${guide.tool}`);
  const toolPage = toolPageForHref(guide.tool);
  // The sitemap's date, so the two cannot disagree.
  const page = PUBLIC_PAGES.find((candidate) => candidate.path === guidePath(guide));
  if (!page) throw new Error(`No public page for ${guide.slug}`);

  return (
    <PublicShell>
      <ArticleStructuredData
        path={page.path}
        headline={guide.heading}
        description={guide.description}
        datePublished={guide.published}
        dateModified={page.lastmod}
      />
      <Breadcrumbs
        items={[
          { name: "Home", path: "/" },
          { name: "Guides", path: "/guides/" },
          { name: guide.heading, path: guidePath(guide) },
        ]}
      />
      <article>
        <h1 className="text-balance font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
          {guide.heading}
        </h1>
        <p className="mt-4 text-base leading-relaxed text-foreground sm:text-lg">{guide.description}</p>
        <div className={prose}>{children}</div>
      </article>

      <Panel title={`The tool for this: ${tool.label}`} className="mt-12">
        <div className="flex flex-col items-start gap-3">
          <ConnectButton tool={tool.href} />
          <p className="text-sm text-muted-foreground">
            Free. Opens {tool.label} after you sign in with SoundCloud.
          </p>
          {toolPage && (
            <Link
              href={toolPage.path}
              className="inline-flex items-center gap-1 text-sm font-medium text-foreground underline underline-offset-2 transition hover:text-primary-text"
            >
              More about {toolPage.name}
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
            </Link>
          )}
        </div>
      </Panel>
    </PublicShell>
  );
}

export function guideMetadataInput(guide: Guide) {
  return { path: guidePath(guide), title: guide.title, description: guide.description };
}
