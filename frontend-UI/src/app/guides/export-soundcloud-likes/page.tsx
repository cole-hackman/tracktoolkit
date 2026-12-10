import type { Metadata } from "next";
import Link from "next/link";
import { GuidePage, guideMetadataInput } from "@/components/public/GuidePage";
import { guideBySlug } from "@/lib/guides";
import { pageMetadata } from "@/lib/seo";

const guide = guideBySlug("export-soundcloud-likes");

export const metadata: Metadata = pageMetadata(guideMetadataInput(guide));

// Facts from app/(app)/export/likes/page.tsx and TRACK_FORMAT_LABELS in
// lib/export.ts (the file is built in the browser), and from the
// Likes → Playlist tool page (lib/tool-pages.ts).
export default function Page() {
  return (
    <GuidePage guide={guide}>
      <h2>Download them as a file</h2>
      <ol>
        <li>Connect with SoundCloud and open Export, then Export Likes.</li>
        <li>Load your liked tracks.</li>
        <li>
          Pick a format and download. The file is built in your browser.
        </li>
      </ol>
      <p>There are four formats:</p>
      <ul>
        <li>
          <strong>Title - Artist</strong>, one track per line, for matching
          against a DJ library such as rekordbox or Lexicon, or pasting into
          an AI assistant.
        </li>
        <li>
          <strong>Title - Artist + URL</strong>, the same with each track’s
          SoundCloud link.
        </li>
        <li>
          <strong>URLs only</strong>.
        </li>
        <li>
          <strong>CSV</strong> with title, artist, URL and track id, for a
          spreadsheet.
        </li>
      </ul>
      <p>
        Export also saves your playlists, followings and reposts as text or
        CSV.
      </p>

      <h2>Keep them on SoundCloud as playlists</h2>
      <p>
        <Link href="/tools/likes-to-playlist/">Likes → Playlist</Link> saves
        your liked tracks as playlists on your own SoundCloud account, so the
        collection is kept even if you unlike tracks later. Past 500 tracks it
        splits into numbered playlists, and your likes are not changed.
      </p>

      <h2>Before a big clean-up</h2>
      <p>
        Like Manager’s review step lets you download the tracks you are about
        to unlike as a CSV file, so you keep a record of them.
      </p>
    </GuidePage>
  );
}
