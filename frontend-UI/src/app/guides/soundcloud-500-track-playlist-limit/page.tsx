import type { Metadata } from "next";
import Link from "next/link";
import { GuidePage, guideMetadataInput } from "@/components/public/GuidePage";
import { PlaylistSplitExample } from "@/components/public/PlaylistSplitExample";
import { guideBySlug } from "@/lib/guides";
import { pageMetadata } from "@/lib/seo";

const guide = guideBySlug("soundcloud-500-track-playlist-limit");

export const metadata: Metadata = pageMetadata(guideMetadataInput(guide));

// Facts from server/routes/api.js: POST /playlists/merge (the "(1/3)" and
// "(Part 2)" titles, assertAppendable) and POST /playlists/from-likes (the
// "(overflow 1)" titles). Check them there before changing a sentence.
export default function Page() {
  return (
    <GuidePage guide={guide}>
      <h2>The limit</h2>
      <p>
        SoundCloud caps a playlist at 500 tracks. A collection bigger than
        that, whether it is a merge of several playlists or years of likes,
        has to live in more than one playlist.
      </p>

      <h2>Split it into numbered playlists</h2>
      <p>
        The practical answer is to split the collection into parts of up to
        500 tracks with names that keep them together. Track Toolkit does
        that for you when a result is too big:
      </p>
      <ul>
        <li>
          <strong>Combine Playlists</strong> merges two or more playlists,
          each track once. Past 500 tracks it creates “Your title (1/3)”,
          “(2/3)” and so on, and no track is dropped. Blocked and unplayable
          tracks in the sources are left out of a merge.
        </li>
        <li>
          <strong>Likes → Playlist</strong> saves your liked tracks as a
          playlist and splits the same way.
        </li>
      </ul>
      <PlaylistSplitExample />

      <h2>Adding to a playlist you already have</h2>
      <p>
        When you merge into an existing playlist, Combine fills it up to 500
        tracks and puts the rest into new playlists named “(Part 2)”, “(Part
        3)”. Likes → Playlist does the same, naming the extra playlists
        “(overflow 1)”, “(overflow 2)”. A track already in the playlist is not
        added again.
      </p>
      <p>
        A playlist that already holds more than 500 tracks can’t be the
        target. Every save rewrites a playlist’s whole track list, and writing
        it back at 500 would drop the rest, so Track Toolkit refuses before
        changing anything.
      </p>

      <h2>What stays as it was</h2>
      <p>
        Both tools make new playlists by default; your source playlists and
        your likes are not changed. See{" "}
        <Link href="/faq/#tools">what happens to your original playlists</Link> for
        the cases where one does change.
      </p>
    </GuidePage>
  );
}
