import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";

// The landing page is "use client", so its canonical and share card live here. It is a
// route group rather than the root layout because a canonical set at the root
// would be inherited by every segment that does not set its own — the noindex
// app routes and the 404 included — pointing all of them at the homepage.
export const metadata: Metadata = pageMetadata({
  path: "/",
  title: "Track Toolkit – Organize, Merge & Clean SoundCloud Playlists",
  description:
    "Merge SoundCloud playlists past 500 tracks, remove duplicates, bulk unlike tracks and see who doesn’t follow you back. Free.",
});

export default function HomeLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
