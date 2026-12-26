import type { Metadata } from "next";
import { BreadcrumbStructuredData } from "@/components/StructuredData";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: "/about/",
  title: "About Track Toolkit",
  description:
    "An independent web app that merges, organizes and cleans up SoundCloud playlists beyond what the official platform offers.",
});

export default function AboutLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      <BreadcrumbStructuredData
        items={[
          { name: "Home", path: "/" },
          { name: "About", path: "/about/" },
        ]}
      />
      {children}
    </>
  );
}
