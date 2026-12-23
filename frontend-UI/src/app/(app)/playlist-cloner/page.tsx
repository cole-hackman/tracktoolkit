"use client";

import { useEffect, useRef, useState, FormEvent } from "react";
import { CopyPlus, ArrowRight, Music, Link as LinkIcon, Loader2, Link2, Heart } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { apiFetch, errorMessageFromBody } from "@/lib/api";
import { invalidatePlaylistCaches } from "@/lib/queries";
import posthog from "@/lib/analytics";
import { runField, startRun } from "@/lib/run-id";
import {
  ActionBar,
  Button,
  Card,
  Field,
  InlineAlert,
  Input,
  PageContainer,
  PageHeader,
  Panel,
  ResultPanel,
} from "@/components/ui";

interface ClonedPlaylist {
  id?: number | string;
  title?: string;
  permalink_url?: string;
  trackCount?: number;
  // Created, then the copy stopped before it was filled (CLONE_PARTIAL).
  incomplete?: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "12 of 15 copied; …" when the copy holds fewer tracks than the source, in
 * words: how many landed (read back from SoundCloud), and why the rest did
 * not. Null when nothing is missing or the counts are absent.
 */
function copyGapMessage(stats: Record<string, unknown> | null): string | null {
  const source = Number(stats?.sourceTracks);
  const copied = Number(stats?.copiedTracks);
  if (!Number.isFinite(source) || !Number.isFinite(copied) || copied >= source) return null;
  const skipped = Number(stats?.skippedPrivate) || 0;
  const rest = Math.max(0, source - copied - skipped);
  const parts = [`${copied} of ${source} copied`];
  if (skipped > 0) {
    parts.push(`${plural(skipped, "private track")} by other accounts can't be added to your playlist`);
  }
  if (rest > 0) {
    parts.push(
      skipped > 0
        ? `SoundCloud left out ${rest} more (blocked, removed or not streamable)`
        : `SoundCloud left out the other ${rest} (blocked, removed, private or not streamable)`,
    );
  }
  let message = `${parts.join("; ")}.`;
  if (stats?.verified === false) message += " SoundCloud didn't confirm the count, so open the copy to check.";
  return message;
}

export default function PlaylistClonerPage() {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState("");
  const [customTitle, setCustomTitle] = useState("");
  const [isCloning, setIsCloning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Our own required-field message, rendered under the input by `Field`. The
  // browser's bubble is not in the accessibility tree and disappears on the
  // next keystroke.
  const [urlError, setUrlError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);

  // "Clone someone's likes" — a second form on this page that shares the
  // error and result areas below, so only one outcome is ever on screen.
  const [likesUrl, setLikesUrl] = useState("");
  const [likesTitle, setLikesTitle] = useState("");
  const [likesUrlError, setLikesUrlError] = useState<string | null>(null);
  const [isCloningLikes, setIsCloningLikes] = useState(false);
  const likesUrlRef = useRef<HTMLInputElement>(null);

  // Results
  const [resultPlaylists, setResultPlaylists] = useState<ClonedPlaylist[]>([]);
  const [stats, setStats] = useState<Record<string, unknown> | null>(null);
  // What the result panel says first (the sentence that used to be announced);
  // `runCount` is the panel's key so every run mounts a fresh one.
  const [resultNote, setResultNote] = useState<{ description: string; announcement?: string } | null>(null);
  const runCount = useRef(0);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const initialUrl = params.get("url");
    if (initialUrl) setUrl(initialUrl);
  }, []);

  // The copy stopped after some playlists were made. List them, so the user
  // can see what exists before running it again (which starts a new copy).
  const showPartial = (
    data: { code?: string; playlists?: ClonedPlaylist[]; stats?: Record<string, unknown> } | null,
    fallback: string,
  ) => {
    if (data?.code !== "CLONE_PARTIAL" || !Array.isArray(data.playlists) || data.playlists.length === 0) return false;
    // The partial result replaces the error, so dismissing it must not
    // reveal a "Could not clone" for a copy that did make playlists.
    setError(null);
    setResultPlaylists(data.playlists);
    setStats(data.stats ?? { partial: true });
    // The reason the copy stopped is the panel's description.
    setResultNote({ description: errorMessageFromBody(data, fallback) });
    void invalidatePlaylistCaches(queryClient);
    return true;
  };

  const handleClone = async (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) {
      setUrlError("Paste the link to the playlist you want to clone.");
      urlRef.current?.focus();
      return;
    }

    setUrlError(null);
    setIsCloning(true);
    setError(null);
    setResultPlaylists([]);
    setStats(null);
    setResultNote(null);
    runCount.current += 1;

    try {
      const body: Record<string, string> = { url: url.trim() };
      if (customTitle.trim()) {
        body.title = customTitle.trim();
      }

      const res = await apiFetch("/api/playlists/clone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, ...runField(startRun(1)) }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        // Show the reason first: it must not wait on a list refetch.
        setError(errorMessageFromBody(data, "Failed to clone playlist"));
        if (showPartial(data, "Failed to clone playlist")) return;
        if (res.status === 502 && data?.code === "SOUNDCLOUD_UNAVAILABLE") {
          // A write may have landed before SoundCloud stopped answering; the
          // user is told to check their playlists, so make that list fresh.
          void invalidatePlaylistCaches(queryClient);
        }
        return;
      }
      if (!data) throw new Error("Failed to clone playlist");

      const created: ClonedPlaylist[] = data.playlists ? data.playlists : [data.playlist];
      setResultPlaylists(created);
      setStats(data.stats);
      setUrl("");
      setCustomTitle("");
      const gap = copyGapMessage(data.stats);
      setResultNote(
        gap
          ? { description: `Cloned into ${plural(created.length, "playlist")}.`, announcement: `Cloned into ${plural(created.length, "playlist")}. ${gap}` }
          : { description: `Cloned ${data.stats?.copiedTracks ?? data.stats?.totalTracks ?? 0} tracks into ${plural(created.length, "playlist")}.` },
      );
      posthog.capture("playlist_cloned", {
        playlist_count: created.length,
        track_count: Number(
          data.stats?.copiedTracks ?? data.stats?.totalTracks ?? 0,
        ),
        has_gap: gap !== null,
      });
    } catch (err: unknown) {
      // The error result panel speaks this itself.
      setError(err instanceof Error ? err.message : "An unexpected error occurred");
    } finally {
      setIsCloning(false);
    }
  };

  const handleCloneLikes = async (e: FormEvent) => {
    e.preventDefault();
    if (!likesUrl.trim()) {
      setLikesUrlError("Paste the link to the profile whose likes you want to clone.");
      likesUrlRef.current?.focus();
      return;
    }

    setLikesUrlError(null);
    setIsCloningLikes(true);
    setError(null);
    setResultPlaylists([]);
    setStats(null);
    setResultNote(null);
    runCount.current += 1;

    try {
      const body: Record<string, string> = { url: likesUrl.trim() };
      if (likesTitle.trim()) body.title = likesTitle.trim();

      const res = await apiFetch("/api/users/likes/clone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorMessageFromBody(data, "Failed to clone liked tracks"));
        if (showPartial(data, "Failed to clone liked tracks")) return;
        if (res.status === 502 && data?.code === "SOUNDCLOUD_UNAVAILABLE") {
          void invalidatePlaylistCaches(queryClient);
        }
        return;
      }
      if (!data) throw new Error("Failed to clone liked tracks");

      const created: ClonedPlaylist[] = data.playlists ? data.playlists : [data.playlist];
      setResultPlaylists(created);
      setStats(data.stats);
      setLikesUrl("");
      setLikesTitle("");
      void invalidatePlaylistCaches(queryClient);
      setResultNote({
        description: `Cloned ${data.stats?.totalTracks ?? 0} liked tracks into ${created.length} playlist${created.length === 1 ? "" : "s"}.`,
      });
      posthog.capture("liked_tracks_cloned", {
        playlist_count: created.length,
        track_count: Number(data.stats?.totalTracks ?? 0),
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "An unexpected error occurred");
    } finally {
      setIsCloningLikes(false);
    }
  };

  return (
    <PageContainer kind="form">
      <PageHeader
        title="Playlist Cloner"
        description="Clone a playlist, or all of someone's likes, into your own account."
      />

      <div className="space-y-6">
      {resultPlaylists.length > 0 ? (
        <ResultPanel
          key={runCount.current}
          status={
            stats?.partial === true || stats?.truncated === true || copyGapMessage(stats) ? "partial" : "success"
          }
          title={stats?.partial === true || stats?.truncated === true || copyGapMessage(stats) ? "Partly cloned" : "Cloning Complete"}
          description={resultNote?.description}
          announcement={resultNote?.announcement}
          onDismiss={() => {
            setResultPlaylists([]);
            setStats(null);
            setResultNote(null);
          }}
        >
          <ResultBody stats={stats} resultPlaylists={resultPlaylists} />
        </ResultPanel>
      ) : error ? (
        <ResultPanel
          key={runCount.current}
          status="error"
          title="Could not clone"
          description={error}
          onDismiss={() => setError(null)}
        />
      ) : null}

      <Panel
        title={
          <span className="flex items-center gap-2">
            <Link2 aria-hidden="true" className="h-4 w-4 text-primary" />
            Clone a playlist
          </span>
        }
      >
        {/* `noValidate` so the required check is ours: see `urlError`. */}
        <form onSubmit={handleClone} noValidate>
          <div className="space-y-4">
            <Field
              label="Original playlist URL"
              hint="A public playlist, one of your own private playlists, or a private playlist's secret link (ends in /s-…). Copies of private playlists stay private."
              error={urlError ?? undefined}
              required
            >
              {(field) => (
                <div className="relative">
                  <LinkIcon
                    aria-hidden="true"
                    className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
                  />
                  <Input
                    {...field}
                    ref={urlRef}
                    type="url"
                    inputMode="url"
                    placeholder="https://soundcloud.com/username/sets/playlist-name"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      if (urlError) setUrlError(null);
                    }}
                    className="pl-9"
                  />
                </div>
              )}
            </Field>

            <Field label="Name for the copy (optional)">
              {(field) => (
                <Input
                  {...field}
                  type="text"
                  placeholder="Leave blank to use 'Clone of [Original Name]'"
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                />
              )}
            </Field>
          </div>

          <ActionBar>
            <Button type="submit" disabled={isCloning || isCloningLikes} className="w-full sm:w-auto">
              {isCloning ? (
                <>
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                  Cloning...
                </>
              ) : (
                <>
                  <CopyPlus aria-hidden="true" className="w-4 h-4" />
                  Clone Playlist
                </>
              )}
            </Button>
          </ActionBar>
        </form>
      </Panel>

      <Panel
        title={
          <span className="flex items-center gap-2">
            <Heart aria-hidden="true" className="h-4 w-4 text-primary" />
            Clone someone&apos;s likes
          </span>
        }
      >
          <form onSubmit={handleCloneLikes} noValidate>
            <div className="space-y-4">
              <Field
                label="Profile URL"
                hint="Someone you follow, or your own profile. Copies every public like into playlists on your account; over 500 tracks, it splits into parts."
                error={likesUrlError ?? undefined}
                required
              >
                {(field) => (
                  <div className="relative">
                    <LinkIcon
                      aria-hidden="true"
                      className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
                    />
                    <Input
                      {...field}
                      ref={likesUrlRef}
                      type="url"
                      inputMode="url"
                      placeholder="https://soundcloud.com/username"
                      value={likesUrl}
                      onChange={(e) => {
                        setLikesUrl(e.target.value);
                        if (likesUrlError) setLikesUrlError(null);
                      }}
                      className="pl-9"
                    />
                  </div>
                )}
              </Field>

              <Field label="Name for the likes playlist (optional)">
                {(field) => (
                  <Input
                    {...field}
                    type="text"
                    placeholder="Leave blank to use '[Username] Likes'"
                    value={likesTitle}
                    onChange={(e) => setLikesTitle(e.target.value)}
                  />
                )}
              </Field>
            </div>

            <ActionBar>
              <Button type="submit" disabled={isCloningLikes || isCloning} className="w-full sm:w-auto">
                {isCloningLikes ? (
                  <>
                    <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                    Cloning likes...
                  </>
                ) : (
                  <>
                    <Heart aria-hidden="true" className="w-4 h-4" />
                    Clone Likes
                  </>
                )}
              </Button>
            </ActionBar>
          </form>
      </Panel>
      </div>
    </PageContainer>
  );
}

function ResultBody({
  stats,
  resultPlaylists,
}: {
  stats: Record<string, unknown> | null;
  resultPlaylists: ClonedPlaylist[];
}) {
  return (
    <>

            {stats?.truncated === true && (
              <InlineAlert variant="warning">
                SoundCloud stopped listing likes before the end, so only {String(stats?.totalTracks ?? 0)} were copied. Running it again makes a new full copy, not just the rest.
              </InlineAlert>
            )}
            {copyGapMessage(stats) && (
              <InlineAlert variant="warning">{copyGapMessage(stats)}</InlineAlert>
            )}
            {stats?.private === true && (
              <InlineAlert variant="info">
                The original is private, so the copy was created as a private playlist.
              </InlineAlert>
            )}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Card className="flex items-center gap-4 p-4">
                <div aria-hidden="true" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-orange-500/10 text-orange-500">
                  <Music className="w-6 h-6" />
                </div>
                {/* Label first in the DOM, number above it visually — a lone
                    "37" read before "Tracks Cloned" counts nothing yet. */}
                <div className="flex flex-col-reverse">
                  <p className="text-sm font-medium text-muted-foreground">Tracks Cloned</p>
                  <p className="text-2xl font-bold text-foreground">{String(stats?.copiedTracks ?? stats?.totalTracks ?? 0)}</p>
                </div>
              </Card>
              {Number(stats?.numPlaylistsCreated) > 1 && (
                <Card className="flex items-center gap-4 p-4">
                  <div aria-hidden="true" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-orange-500/10 text-orange-500">
                    <CopyPlus className="w-6 h-6" />
                  </div>
                  <div className="flex flex-col-reverse">
                    <p className="text-sm font-medium text-muted-foreground">Parts Created</p>
                    <p className="text-2xl font-bold text-foreground">{stats?.numPlaylistsCreated?.toString() || "0"}</p>
                  </div>
                </Card>
              )}
            </div>

            <div className="space-y-3">
              {resultPlaylists.map((pl, i) => (
                <Card key={pl.id ?? i} className="p-4">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="font-semibold text-foreground">
                        {pl.title}
                      </div>
                      <div className="text-sm text-muted-foreground">
                        {pl.incomplete
                          ? `Unfinished: ${pl.trackCount ?? 0} tracks so far`
                          : `ID: ${pl.id}`}
                      </div>
                    </div>
                    {pl.permalink_url && (
                      <a
                        href={pl.permalink_url}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`Open ${pl.title ?? "the cloned playlist"} on SoundCloud`}
                        className="inline-flex h-11 shrink-0 items-center gap-2 rounded-lg border border-border/70 bg-surface px-4 text-sm font-semibold text-foreground transition hover:border-primary/40 hover:bg-surface-hover"
                      >
                        Open
                        <ArrowRight aria-hidden="true" className="h-4 w-4" />
                      </a>
                    )}
                  </div>
                </Card>
              ))}
            </div>
    </>
  );
}
