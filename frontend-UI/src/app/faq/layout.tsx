import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: "/faq/",
  title: "FAQ · Track Toolkit (formerly SC Toolkit)",
  description:
    "How Track Toolkit's SoundCloud tools work: merging playlists past 500 tracks, bulk unliking and unfollowing, Set → Playlist. Plus your account, your data and the rename from SoundCloud Toolkit.",
});

export default function FaqLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
