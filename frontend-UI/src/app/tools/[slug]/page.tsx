import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ToolPage } from "@/components/public/ToolPage";
import { NAV_LINKS } from "@/lib/nav";
import { pageMetadata } from "@/lib/seo";
import { assertToolPagesMatchNav, TOOL_PAGES, toolPageBySlug } from "@/lib/tool-pages";

// One page per entry in lib/tool-pages.ts, written out at build time.
export const dynamicParams = false;

export function generateStaticParams() {
  assertToolPagesMatchNav(NAV_LINKS);
  return TOOL_PAGES.map((page) => ({ slug: page.slug }));
}

type Params = Promise<{ slug: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const page = toolPageBySlug((await params).slug);
  if (!page) return {};
  return pageMetadata({ path: page.path, title: page.title, description: page.description });
}

export default async function ToolRoute({ params }: { params: Params }) {
  const page = toolPageBySlug((await params).slug);
  if (!page) notFound();
  return <ToolPage page={page} />;
}
