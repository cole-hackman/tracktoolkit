// JSON-LD Structured Data for SEO
// This component injects schema.org structured data into the page

import { SHARE_IMAGE, SITE_ORIGIN } from "@/lib/seo";

export interface FAQ {
  question: string;
  answer: string;
}

interface StructuredDataProps {
  faqs?: FAQ[];
}

/** One node wherever it appears, so other structured data can point at it. */
const ORGANIZATION = {
  "@type": "Organization",
  "@id": `${SITE_ORIGIN}/#organization`,
  name: "Track Toolkit",
  // Keeps the rebrand legible to search engines: the site has years of
  // links and queries pointing at the old names.
  alternateName: ["SoundCloud Toolkit", "SC Toolkit"],
  url: SITE_ORIGIN,
  logo: "https://tracktoolkit.com/brand/icon-512.png",
  description:
    "Track Toolkit helps SoundCloud power users organize, merge, and clean playlists.",
};

export function StructuredData({ faqs = [] }: StructuredDataProps) {
  const organizationSchema = {
    "@context": "https://schema.org",
    ...ORGANIZATION,
  };

  const softwareApplicationSchema = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "@id": `${SITE_ORIGIN}/#app`,
    publisher: { "@id": ORGANIZATION["@id"] },
    name: "Track Toolkit",
    alternateName: ["SoundCloud Toolkit", "SC Toolkit"],
    applicationCategory: "MusicApplication",
    operatingSystem: "Web",
    description:
      "Powerful playlist management tools for SoundCloud. Merge playlists, remove duplicates, organize tracks, and more.",
    url: "https://tracktoolkit.com",
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  };

  const faqSchema =
    faqs.length > 0
      ? {
          "@context": "https://schema.org",
          "@type": "FAQPage",
          mainEntity: faqs.map((faq) => ({
            "@type": "Question",
            name: faq.question,
            acceptedAnswer: {
              "@type": "Answer",
              text: faq.answer,
            },
          })),
        }
      : null;

  const webSiteSchema = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    "@id": `${SITE_ORIGIN}/#website`,
    publisher: { "@id": ORGANIZATION["@id"] },
    name: "Track Toolkit",
    alternateName: ["SoundCloud Toolkit", "SC Toolkit"],
    url: "https://tracktoolkit.com",
    description:
      "Track Toolkit helps SoundCloud power users organize, merge, and clean playlists. Remove duplicates, manage tracks, and build better playlists faster.",
    // No SearchAction: the site has no search, and Google crawled the
    // literal `/?q={search_term_string}` template as a page.
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(organizationSchema),
        }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(softwareApplicationSchema),
        }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(webSiteSchema),
        }}
      />
      {faqSchema && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(faqSchema),
          }}
        />
      )}
    </>
  );
}

export interface BreadcrumbItem {
  name: string;
  /** Path with its trailing slash ("/tools/"). */
  path: string;
}

/**
 * BreadcrumbList for a tool page or a guide (Home › Tools › Combine
 * Playlists). Every item, the current page included, carries its URL.
 */
export function BreadcrumbStructuredData({ items }: { items: BreadcrumbItem[] }) {
  const schema = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: `${SITE_ORIGIN}${item.path}`,
    })),
  };
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
    />
  );
}

/**
 * Article for a guide. The author is the Organization, carried in full
 * because a guide page has no other copy of it; the publisher points at
 * that same node by `@id`.
 */
export function ArticleStructuredData({
  path,
  headline,
  description,
  datePublished,
  dateModified,
}: {
  /** Canonical path, with its trailing slash. */
  path: string;
  headline: string;
  description: string;
  /** YYYY-MM-DD. */
  datePublished: string;
  /** YYYY-MM-DD. */
  dateModified: string;
}) {
  const schema = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline,
    description,
    datePublished,
    dateModified,
    // A typed node, not a bare URL: the audit read that as an undeclared @id.
    mainEntityOfPage: { "@type": "WebPage", "@id": `${SITE_ORIGIN}${path}` },
    image: `${SITE_ORIGIN}${SHARE_IMAGE.url}`,
    author: ORGANIZATION,
    publisher: { "@id": ORGANIZATION["@id"] },
  };
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
    />
  );
}

export default StructuredData;

