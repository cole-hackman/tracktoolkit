import type { Metadata } from "next";
import { GuidePage, guideMetadataInput } from "@/components/public/GuidePage";
import { guideBySlug } from "@/lib/guides";
import { pageMetadata } from "@/lib/seo";

const guide = guideBySlug("1001tracklists-to-soundcloud-playlist");

export const metadata: Metadata = pageMetadata(guideMetadataInput(guide));

// Facts from app/(app)/set-to-playlist/page.tsx (MAX_SEARCHES, the reasons
// list, the field labels), lib/setlist.ts and POST /api/setlists/* in
// server/routes/api.js. 1001Tracklists is never fetched by the server.
export default function Page() {
  return (
    <GuidePage guide={guide}>
      <h2>Copy the tracklist</h2>
      <p>
        Open the set on 1001Tracklists in your browser, select the tracklist
        and copy it. Track Toolkit never fetches 1001Tracklists itself; it
        reads only the text you paste. Plain “Artist - Title” lines and
        SoundCloud track links work too, so a tracklist from anywhere else
        can be pasted the same way.
      </p>

      <h2>Paste, match and check</h2>
      <ol>
        <li>Connect with SoundCloud and open Set → Playlist.</li>
        <li>
          Paste the tracklist. You can also add the set’s 1001Tracklists link,
          which is used for the playlist name and as the source link in the
          description.
        </li>
        <li>
          Choose <strong>Find on SoundCloud</strong>. Each line is looked up on
          SoundCloud, up to 150 different tracks per set.
        </li>
        <li>
          Review the matches. Only confident, fully playable matches are
          picked for you; a preview or another version of a track waits for
          your choice, and any line can be set to Don’t add. Nothing is
          created until you have reviewed them.
        </li>
        <li>Name the playlist and create it.</li>
      </ol>

      <h2>What you get</h2>
      <p>
        One playlist on your SoundCloud account, in set order, with the
        tracklist as its description. A track that plays twice is added once,
        where it first plays. A very long tracklist is shortened in the
        description by whole lines, ending “…and N more”.
      </p>
      <p>
        Every line that isn’t added is listed with its reason: unidentified
        (ID) on the tracklist, no match found, left out at review, already
        earlier in the set, or no longer playable on SoundCloud.
      </p>
    </GuidePage>
  );
}
