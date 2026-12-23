import type { Metadata } from "next";
import Link from "next/link";
import { GuidePage, guideMetadataInput } from "@/components/public/GuidePage";
import { guideBySlug } from "@/lib/guides";
import { pageMetadata } from "@/lib/seo";

const guide = guideBySlug("remove-unavailable-tracks-from-soundcloud-playlists");

export const metadata: Metadata = pageMetadata(guideMetadataInput(guide));

// Facts from app/(app)/playlist-health-check/page.tsx (getTrackStatus,
// isHealthy, the shortfall warning, "Cannot remove all tracks") and
// PUT /api/playlists/:id in server/routes/api.js (the guarded read).
export default function Page() {
  return (
    <GuidePage guide={guide}>
      <h2>Why tracks stop playing</h2>
      <p>
        A playlist keeps a track after it stops being playable for you. On
        SoundCloud such a track is one of three things:
      </p>
      <ul>
        <li>
          <strong>Blocked:</strong> SoundCloud won’t play it where you are.
        </li>
        <li>
          <strong>Preview only:</strong> only a short preview plays.
        </li>
        <li>
          <strong>Not streamable:</strong> SoundCloud marks it as not
          available to stream.
        </li>
      </ul>
      <p>
        Others are gone altogether: SoundCloud still counts them in the
        playlist but no longer returns them, for example a track that was
        deleted or made private.
      </p>

      <h2>Find and remove them with Health Check</h2>
      <ol>
        <li>Connect with SoundCloud and open Health Check.</li>
        <li>
          Pick a playlist to scan. Each track is labelled Playable, Preview
          Only or Blocked, and the playlist gets a verdict: Healthy, Needs
          attention or Unhealthy.
        </li>
        <li>
          Choose <strong>Remove N Dead Tracks</strong> (N is how many) and confirm. The playlist
          is saved on SoundCloud without the tracks marked blocked,
          preview-only or not streamable.
        </li>
      </ol>
      <p>
        Health Check won’t empty a playlist. If every track is unavailable,
        delete the playlist on SoundCloud instead.
      </p>

      <h2>Tracks SoundCloud no longer returns</h2>
      <p>
        Health Check compares the tracks it read with SoundCloud’s own count
        for the playlist. When some can’t be read, it says how many and
        doesn’t save: a save replaces the whole track list, so it would drop
        tracks Track Toolkit never saw. Remove those few on SoundCloud.
      </p>

      <h2>One track, every playlist</h2>
      <p>
        To take a particular track or artist out of all your playlists at
        once, use Keyword Search instead.{" "}
        <Link href="/faq/#tools">The FAQ</Link> explains how it matches.
      </p>
    </GuidePage>
  );
}
