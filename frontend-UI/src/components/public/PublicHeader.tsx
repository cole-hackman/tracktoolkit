import Link from "next/link";
import { BrandWordmark } from "@/components/brand/Logo";

const LINKS = [
  { href: "/tools/", label: "Tools" },
  { href: "/guides/", label: "Guides" },
  { href: "/faq/", label: "FAQ" },
];

/**
 * The top bar of the tool pages and guides. In normal flow, not fixed, so it
 * needs nothing from `--announcement-h`. "Get started" is the nav's word for
 * sign-in (the funnel's naming: nav "Get started", page "Connect with
 * SoundCloud", login "Continue with SoundCloud").
 */
export function PublicHeader() {
  return (
    <header className="border-b border-border/60 bg-background/90">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <Link href="/" aria-label="Track Toolkit home" className="-ml-1 shrink-0 rounded-lg">
          <BrandWordmark title="" className="h-8 w-auto text-foreground" />
        </Link>
        <nav aria-label="Site" className="flex items-center gap-1 sm:gap-4">
          <ul className="hidden items-center gap-4 text-sm text-muted-foreground sm:flex">
            {LINKS.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="inline-flex min-h-11 items-center px-1 transition hover:text-foreground"
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
          <Link
            href="/login/"
            className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground shadow-elevation-1 transition-all hover:-translate-y-0.5 hover:shadow-glow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/80 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Get started
          </Link>
        </nav>
      </div>
    </header>
  );
}
