import { PageContainer } from "@/components/ui/PageContainer";
import { PublicHeader } from "@/components/public/PublicHeader";
import { SiteFooter } from "@/components/public/SiteFooter";

/**
 * Header, one centred column of content, footer: the frame of the tool
 * pages, the guides and their indexes. 896px (`narrow`, the `form` width):
 * these pages are mostly reading, and that keeps a line inside the measure.
 */
export function PublicShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-[calc(100dvh-var(--announcement-h))] flex-col bg-background text-foreground">
      <PublicHeader />
      <main id="main-content" tabIndex={-1} className="flex-1 focus:outline-none">
        <PageContainer maxWidth="narrow" className="pb-16 pt-8 sm:pt-12">
          {children}
        </PageContainer>
      </main>
      <SiteFooter />
    </div>
  );
}
