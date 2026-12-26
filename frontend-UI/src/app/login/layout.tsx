import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = {
  ...pageMetadata({
    path: "/login/",
    title: "Log in · Track Toolkit",
    description:
      "Sign in to Track Toolkit with your SoundCloud account to manage playlists, likes, and followings.",
  }),
  robots: {
    index: false,
    follow: false,
  },
};

export default function LoginLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
