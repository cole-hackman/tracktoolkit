import Image from "next/image";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Panel } from "@/components/ui/Panel";
import { Breadcrumbs } from "@/components/public/Breadcrumbs";
import { ConnectButton } from "@/components/public/ConnectButton";
import { FaqList } from "@/components/public/FaqItems";
import { HealthCheckExample } from "@/components/public/HealthCheckExample";
import { PublicShell } from "@/components/public/PublicShell";
import { toolPageForHref, type ToolPage as ToolPageData } from "@/lib/tool-pages";

/**
 * The public page for one tool (`/tools/<slug>/`), built from its entry in
 * `lib/tool-pages.ts`: the search-words heading and a short answer, the
 * Connect button that lands in the tool, how it works, its limits, its
 * questions from `lib/faq.ts`, and links to the related tool pages.
 */
export function ToolPage({ page }: { page: ToolPageData }) {
  const related = page.related.map((href) => {
    const target = toolPageForHref(href);
    if (!target) throw new Error(`No tool page for ${href}`);
    return target;
  });

  return (
    <PublicShell>
      <Breadcrumbs
        items={[
          { name: "Home", path: "/" },
          { name: "Tools", path: "/tools/" },
          { name: page.name, path: page.path },
        ]}
      />

      <header>
        <p className="text-sm font-semibold text-primary-text">{page.name}</p>
        <h1 className="mt-2 text-balance font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
          {page.heading}
        </h1>
        <p className="mt-4 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
          {page.answer}
        </p>
        <div className="mt-6 flex flex-col items-start gap-2">
          <ConnectButton tool={page.href} />
          <p className="text-sm text-muted-foreground">
            Free. Opens {page.name} after you sign in with SoundCloud.
          </p>
        </div>
      </header>

      {page.screenshot && (
        <figure className="mt-10 overflow-hidden rounded-xl border border-border/70 bg-surface shadow-elevation-1">
          <Image
            src={page.screenshot.src}
            alt={page.screenshot.alt}
            width={page.screenshot.width}
            height={page.screenshot.height}
            className="h-auto w-full"
            unoptimized
            // The largest element on the page: preload it, never lazy-load.
            priority
            fetchPriority="high"
          />
        </figure>
      )}

      {page.href === "/playlist-health-check" && <HealthCheckExample />}

      <div className="mt-10 space-y-6">
        <Panel title="How it works">
          <ol className="space-y-4">
            {page.steps.map((step, index) => (
              <li key={step} className="flex gap-3">
                <span
                  aria-hidden="true"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary-text"
                >
                  {index + 1}
                </span>
                <span className="min-w-0 pt-0.5 text-sm leading-relaxed text-foreground sm:text-base">{step}</span>
              </li>
            ))}
          </ol>
        </Panel>

        <Panel title="Limits worth knowing">
          <ul className="list-disc space-y-3 pl-5 text-sm leading-relaxed text-foreground marker:text-muted-foreground sm:text-base">
            {page.limits.map((limit) => (
              <li key={limit}>{limit}</li>
            ))}
          </ul>
        </Panel>

        <Panel title="Questions">
          <div className="space-y-3">
            <FaqList faqs={page.faqs} toolPages={false} />
          </div>
          <p className="mt-4 text-sm">
            <Link
              href="/faq/"
              className="font-medium text-foreground underline underline-offset-2 transition hover:text-primary-text"
            >
              All questions about Track Toolkit
            </Link>
          </p>
        </Panel>

        <Panel title="Related tools">
          <ul className="grid gap-3 sm:grid-cols-2">
            {related.map((target) => (
              <li key={target.path} className="min-w-0">
                <Link
                  href={target.path}
                  className="group flex h-full flex-col rounded-lg border border-border/70 bg-surface/80 p-4 transition hover:border-primary/60"
                >
                  <span className="text-sm font-semibold text-foreground">{target.name}</span>
                  <span className="mt-1 text-sm text-muted-foreground">{target.heading}</span>
                  <span className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-primary-text">
                    About {target.name}
                    <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </PublicShell>
  );
}
