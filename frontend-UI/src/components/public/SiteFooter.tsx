import Link from "next/link";
import { SupportLink } from "@/components/SupportLink";
import { GUIDES, guidePath } from "@/lib/guides";
import { TOOL_PAGES } from "@/lib/tool-pages";

const linkClass = "inline-flex min-h-6 items-center transition-colors hover:text-foreground";

const SITE_LINKS = [
  { href: "/about/", label: "About" },
  { href: "/faq/", label: "FAQ" },
  { href: "/terms/", label: "Terms" },
  { href: "/privacy/", label: "Privacy" },
  { href: "/accessibility/", label: "Accessibility" },
];

function Column({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">{title}</h2>
      <ul className="mt-3 space-y-2">{children}</ul>
    </div>
  );
}

/**
 * The public pages' footer: the tool pages, the guides and the site pages.
 * Lists only pages that exist publicly — the tools themselves are behind
 * sign-in and `noindex`, so a crawler is sent to their public pages instead.
 */
export function SiteFooter() {
  return (
    <footer className="border-t border-border/60 bg-background/90 px-4 py-10 sm:px-6">
      <div className="mx-auto max-w-6xl">
        <div className="grid grid-cols-1 gap-8 text-sm text-muted-foreground min-[400px]:grid-cols-2 md:grid-cols-3">
          <Column title="Tools">
            {TOOL_PAGES.map((page) => (
              <li key={page.path}>
                <Link href={page.path} className={linkClass}>
                  {page.name}
                </Link>
              </li>
            ))}
            <li>
              <Link href="/tools/" className={linkClass}>
                All tools
              </Link>
            </li>
          </Column>
          <Column title="Guides">
            {GUIDES.map((guide) => (
              <li key={guide.slug}>
                <Link href={guidePath(guide)} className={linkClass}>
                  {guide.heading}
                </Link>
              </li>
            ))}
          </Column>
          <Column title="Track Toolkit">
            {SITE_LINKS.map((link) => (
              <li key={link.href}>
                <Link href={link.href} className={linkClass}>
                  {link.label}
                </Link>
              </li>
            ))}
            <li>
              <SupportLink className={`${linkClass} underline underline-offset-2`}>Contact</SupportLink>
            </li>
          </Column>
        </div>
        <div className="mt-10 border-t border-border/60 pt-6 text-xs text-muted-foreground sm:text-sm">
          <p>Track Toolkit is not affiliated with SoundCloud.</p>
          <p className="mt-1">© {new Date().getFullYear()} Track Toolkit. All rights reserved.</p>
        </div>
      </div>
    </footer>
  );
}
