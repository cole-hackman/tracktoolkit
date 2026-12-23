"use client";

import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import {
  ActionBar,
  Button,
  InlineAlert,
  PageContainer,
  PageHeader,
  Panel,
  ProgressBar,
  ResultPanel,
  SegmentedControl,
  SelectableRow,
} from "@/components/ui";
import { ExportBackLink } from "@/components/export/ExportBackLink";
import { PlaylistPicker } from "@/components/playlists/PlaylistPicker";
import {
  buildDatedFilename,
  downloadFile,
  libraryToCsv,
  likesToTracks,
  normalizeLikesCollection,
  type ExportTrack,
  type LibrarySection,
} from "@/lib/export";
import {
  likesQueryOptions,
  playlistDetailQueryOptions,
  useLikedPlaylistsQuery,
  usePlaylistsQuery,
  type LikedPlaylistSummary,
} from "@/lib/queries";
import { asArray } from "@/lib/api-shape";

type Scope = "all" | "mine" | "liked";

interface LibraryPlaylist extends LikedPlaylistSummary {
  kind: "mine" | "liked";
}

const SCOPE_OPTIONS = [
  { value: "all", label: "All" },
  { value: "mine", label: "Made by me" },
  { value: "liked", label: "Liked" },
] as const;

/** Playlist bodies are up to 500 tracks each; two at a time keeps a large
 *  library moving without a burst of SoundCloud calls. */
const PLAYLIST_CONCURRENCY = 2;

type Phase = "idle" | "loading" | "ready" | "error";

interface BuiltExport {
  sections: LibrarySection[];
  /** SoundCloud cut the likes crawl short, so the file has only part of them. */
  likesPartial: boolean;
  trackRows: number;
  playlistCount: number;
  skipped: string[];
}

function ownerName(playlist: LibraryPlaylist): string {
  return playlist.user?.username?.trim() || playlist.user?.full_name?.trim() || "";
}

export default function ExportLibraryPage() {
  const queryClient = useQueryClient();
  const playlistsQuery = usePlaylistsQuery();
  const likedPlaylistsQuery = useLikedPlaylistsQuery();

  const [includeLikes, setIncludeLikes] = useState(true);
  const [scope, setScope] = useState<Scope>("all");
  // Everything is included until it is unticked, so a playlist that arrives
  // late (the liked list loads separately) is in by default.
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(new Set());
  const [phase, setPhase] = useState<Phase>("idle");
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [built, setBuilt] = useState<BuiltExport | null>(null);
  // A cancelled or superseded run must not publish its result.
  const runRef = useRef(0);

  const allPlaylists = useMemo<LibraryPlaylist[]>(() => {
    const mine = asArray<LikedPlaylistSummary>(playlistsQuery.data?.collection).map(
      (p) => ({ ...p, kind: "mine" as const }),
    );
    const mineIds = new Set(mine.map((p) => Number(p.id)));
    const liked = asArray<LikedPlaylistSummary>(likedPlaylistsQuery.data?.collection)
      .filter((p) => !mineIds.has(Number(p.id)))
      .map((p) => ({ ...p, kind: "liked" as const }));
    return [...mine, ...liked];
  }, [playlistsQuery.data, likedPlaylistsQuery.data]);

  const scoped = useMemo(
    () => (scope === "all" ? allPlaylists : allPlaylists.filter((p) => p.kind === scope)),
    [allPlaylists, scope],
  );
  const chosen = useMemo(
    () => scoped.filter((p) => !excluded.has(Number(p.id))),
    [scoped, excluded],
  );

  const resetResult = () => {
    runRef.current += 1;
    setPhase("idle");
    setBuilt(null);
  };

  const handleSelection = (next: LibraryPlaylist[]) => {
    const kept = new Set(next.map((p) => Number(p.id)));
    const updated = new Set(excluded);
    for (const playlist of scoped) {
      const id = Number(playlist.id);
      if (kept.has(id)) updated.delete(id);
      else updated.add(id);
    }
    setExcluded(updated);
    resetResult();
  };

  const buildExport = async () => {
    const run = ++runRef.current;
    const targets = exportable;
    const total = targets.length + (includeLikes ? 1 : 0);
    setPhase("loading");
    setBuilt(null);
    setProgress({ done: 0, total });

    const skipped: string[] = [];
    let done = 0;
    const step = () => {
      done += 1;
      if (runRef.current === run) setProgress({ done, total });
    };

    let likes: ExportTrack[] | null = null;
    let likesPartial = false;
    if (includeLikes) {
      try {
        const data = await queryClient.ensureQueryData(likesQueryOptions());
        likes = likesToTracks(normalizeLikesCollection((data.collection || []) as never));
        likesPartial = (data as { truncated?: boolean }).truncated === true;
      } catch (err) {
        console.error("Library export: likes failed:", err);
        skipped.push("Liked tracks");
      }
      step();
    }

    const playlistTracks: Array<ExportTrack[] | null> = new Array(targets.length).fill(null);
    let cursor = 0;
    const worker = async () => {
      while (runRef.current === run && cursor < targets.length) {
        const index = cursor++;
        const playlist = targets[index];
        try {
          const data = await queryClient.ensureQueryData(
            playlistDetailQueryOptions(Number(playlist.id)),
          );
          playlistTracks[index] = asArray<ExportTrack>(data.tracks);
        } catch (err) {
          // A liked playlist can be deleted or made private by its owner.
          console.error("Library export: playlist failed:", playlist.id, err);
        }
        step();
      }
    };
    await Promise.all(Array.from({ length: PLAYLIST_CONCURRENCY }, worker));
    if (runRef.current !== run) return;

    const sections: LibrarySection[] = [];
    if (likes) sections.push({ source: "likes", tracks: likes });
    let playlistCount = 0;
    targets.forEach((playlist, index) => {
      const tracks = playlistTracks[index];
      if (!tracks) {
        skipped.push(playlist.title || "Untitled playlist");
        return;
      }
      playlistCount += 1;
      sections.push({
        source: playlist.kind === "mine" ? "my-playlist" : "liked-playlist",
        playlist: {
          title: playlist.title,
          owner: ownerName(playlist),
          permalink_url: playlist.permalink_url,
        },
        tracks,
      });
    });

    if (sections.length === 0) {
      setPhase("error");
      return;
    }
    setBuilt({
      sections,
      likesPartial,
      trackRows: sections.reduce((sum, section) => sum + section.tracks.length, 0),
      playlistCount,
      skipped,
    });
    setPhase("ready");
  };

  const handleDownload = () => {
    if (!built) return;
    downloadFile(
      libraryToCsv(built.sections),
      buildDatedFilename("soundcloud-library", "csv"),
      "text/csv;charset=utf-8",
    );
  };

  const isLoading = phase === "loading";
  // The picker lists what will be exported, so it waits for every list the
  // scope needs, and a list that failed to load is never exported unseen.
  const needsMine = scope !== "liked";
  const needsLiked = scope !== "mine";
  const listLoading =
    (needsMine && playlistsQuery.isLoading) || (needsLiked && likedPlaylistsQuery.isLoading);
  const listError = scope === "liked" ? likedPlaylistsQuery.isError : playlistsQuery.isError;
  const likedTruncated =
    (likedPlaylistsQuery.data as { truncated?: boolean } | undefined)?.truncated === true;
  const playlistsUsable = !listLoading && !listError;
  const exportable = playlistsUsable ? chosen : [];
  const nothingChosen = !includeLikes && exportable.length === 0;
  const playlistWord = (n: number) => `${n.toLocaleString()} playlist${n === 1 ? "" : "s"}`;
  const summary = [includeLikes ? "liked tracks" : null, exportable.length > 0 ? playlistWord(exportable.length) : null]
    .filter(Boolean)
    .join(" and ");

  return (
    <PageContainer kind="form">
      <ExportBackLink />
      <PageHeader
        // ExportBackLink above is the way back; the default "Back to
        // Dashboard" would stack a second back link under it on a phone.
        backHref=""
        title="Export Library"
        description="One CSV with your liked tracks and every track in the playlists you choose, a row per track per playlist."
      />

      <div className="space-y-6">
        {phase === "ready" && built ? (
          <ResultPanel
            status={built.skipped.length > 0 || built.likesPartial ? "partial" : "success"}
            title={`${built.trackRows.toLocaleString()} row${built.trackRows === 1 ? "" : "s"} ready`}
            description={
              [
                built.sections.some((s) => s.source === "likes") ? "Liked tracks" : null,
                built.playlistCount > 0 ? playlistWord(built.playlistCount) : null,
              ]
                .filter(Boolean)
                .join(" and ") + "."
            }
          >
            {built.likesPartial ? (
              <p className="mb-3 text-sm font-medium">
                SoundCloud stopped before returning every liked track, so the file has only part of them.
              </p>
            ) : null}
            {built.skipped.length > 0 ? (
              <div className="mb-3 text-sm">
                <p className="font-medium">
                  Couldn&apos;t load {built.skipped.length.toLocaleString()}, left out of the file:
                </p>
                <ul className="mt-1 max-h-32 list-disc overflow-y-auto pl-5">
                  {built.skipped.map((name, i) => (
                    <li key={`${name}-${i}`}>{name}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <Button onClick={handleDownload} className="gap-2">
              <Download aria-hidden="true" className="h-4 w-4" />
              Download CSV
            </Button>
          </ResultPanel>
        ) : null}

        {phase === "error" ? (
          <InlineAlert variant="error">
            Couldn&apos;t load your library. Check your connection and try again.
          </InlineAlert>
        ) : null}

        {/* Locked while a run is loading: a change here would cancel it. */}
        <fieldset disabled={isLoading} className="m-0 min-w-0 space-y-6 border-0 p-0">
        <Panel title="Liked tracks">
          <SelectableRow
            as="div"
            id="include-likes"
            selected={includeLikes}
            disabled={isLoading}
            onToggle={() => {
              setIncludeLikes((value) => !value);
              resetResult();
            }}
            label="Include liked tracks"
          >
            <span className="text-sm font-medium text-foreground">Include liked tracks</span>
          </SelectableRow>
        </Panel>

        <Panel title="Playlists">
          <div className="space-y-4">
            <SegmentedControl
              label="Show"
              value={scope}
              options={SCOPE_OPTIONS}
              onChange={(value) => {
                setScope(value);
                resetResult();
              }}
            />
            {likedTruncated && needsLiked ? (
              <InlineAlert variant="warning">
                SoundCloud stopped before returning every playlist you liked, so some are missing from this list.
              </InlineAlert>
            ) : null}
            {likedPlaylistsQuery.isError && scope === "all" ? (
              <InlineAlert variant="warning">
                Couldn&apos;t load the playlists you liked. Playlists you made are still listed.
              </InlineAlert>
            ) : null}
            <PlaylistPicker
              playlists={scoped}
              mode="multi"
              showBulkSelect
              selectedIds={chosen.map((p) => Number(p.id))}
              onChange={handleSelection}
              loading={listLoading}
              loadError={listError}
              onRetry={() => {
                playlistsQuery.refetch();
                likedPlaylistsQuery.refetch();
              }}
              renderMeta={(playlist) =>
                playlist.kind === "liked"
                  ? `Liked${ownerName(playlist) ? ` · by ${ownerName(playlist)}` : ""}`
                  : null
              }
              emptyTitle={scope === "liked" ? "No liked playlists" : "No playlists found"}
              emptyDescription={
                scope === "liked"
                  ? "Playlists you like on SoundCloud show up here."
                  : "Create some playlists on SoundCloud first."
              }
              listClassName="max-h-[45dvh]"
            />
          </div>
        </Panel>

        </fieldset>

        <Panel title="Export">
          <p className="text-sm text-muted-foreground">
            {nothingChosen
              ? "Choose liked tracks or at least one playlist."
              : `Exporting ${summary}.`}
          </p>
          {isLoading ? (
            <ProgressBar
              className="mt-4"
              value={progress.done}
              max={Math.max(progress.total, 1)}
              label={`Loaded ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}`}
            />
          ) : null}
          <ActionBar>
            <Button onClick={buildExport} disabled={isLoading || listLoading || nothingChosen}>
              {isLoading ? "Loading…" : phase === "ready" ? "Rebuild export" : "Build export"}
            </Button>
            {isLoading ? (
              <Button variant="secondary" onClick={resetResult}>
                Cancel
              </Button>
            ) : null}
          </ActionBar>
        </Panel>
      </div>
    </PageContainer>
  );
}
