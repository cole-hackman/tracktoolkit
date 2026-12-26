import type { Metadata } from "next";
import { BreadcrumbStructuredData } from "@/components/StructuredData";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: "/faq/",
  title: "FAQ · Track Toolkit (formerly SC Toolkit)",
  description:
    "How merging past 500 tracks, bulk unliking and your data work in Track Toolkit, the web app that was called SoundCloud Toolkit.",
});

export default function FaqLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      <BreadcrumbStructuredData
        items={[
          { name: "Home", path: "/" },
          { name: "FAQ", path: "/faq/" },
        ]}
      />
      {children}
    </>
  );
}
