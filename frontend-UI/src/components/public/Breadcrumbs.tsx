import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { BreadcrumbStructuredData, type BreadcrumbItem } from "@/components/StructuredData";

/**
 * The visible trail and its BreadcrumbList JSON-LD, from one list, so the
 * two cannot disagree. The last item is the current page.
 */
export function Breadcrumbs({ items }: { items: BreadcrumbItem[] }) {
  return (
    <>
      <BreadcrumbStructuredData items={items} />
      <nav aria-label="Breadcrumb" className="mb-6">
        <ol className="flex flex-wrap items-center gap-x-1 gap-y-1 text-sm text-muted-foreground">
          {items.map((item, index) => {
            const current = index === items.length - 1;
            return (
              <li key={item.path} className="flex min-w-0 items-center gap-1">
                {index > 0 && (
                  <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground-subtle" />
                )}
                {current ? (
                  <span aria-current="page" className="min-w-0 font-medium text-foreground">
                    {item.name}
                  </span>
                ) : (
                  <Link
                    href={item.path}
                    className="inline-flex min-h-6 items-center rounded transition hover:text-primary-text"
                  >
                    {item.name}
                  </Link>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
    </>
  );
}
