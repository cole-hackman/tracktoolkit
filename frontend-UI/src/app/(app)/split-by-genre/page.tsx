"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ExternalLink, Heart, ListMusic } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { apiFetch, apiFetchJson, errorMessageFromBody } from "@/lib/api";
import { asArray } from "@/lib/api-shape";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  InlineAlert,
  Input,
  LoadingSpinner,
  PageContainer,
  PageHeader,
  Panel,
  ProgressBar,
  ResultPanel,
  SegmentedControl,
  Select,
  SelectableList,
  SelectableRow,
  Skeleton,
  useAnnounce,
} from "@/components/ui";
import { PlaylistChoiceRow, PlaylistPicker } from "@/components/playlists/PlaylistPicker";
import {
  invalidatePlaylistCaches,
  useLikesQuery,
  usePlaylistDetailQuery,
  usePlaylistsQuery,
} from "@/lib/queries";
import { runField, startRun } from "@/lib/run-id";
import { cn } from "@/lib/utils";
import {
  DEFAULT_MIN_GROUP_SIZE,
  MIN_GROUP_SIZE_OPTIONS,
  TITLE_MAX,
  buildGroups,
  defaultTitle,
  planClassifyCalls,
  planParts,
  partKey,
  planSplitCalls,
  playlistCount,
  summarizeRun,
  summaryLine,
  toSplitTracks,
  type Classification,
  type Group,
  type GroupMode,
  type ResultRow,
  type RunSummary,
  type SplitTrack,
} from "@/lib/genre-split";

interface PlaylistOption {
  id: number;
  title: string;
  track_count: number;
  artwork_url?: string;
  coverUrl?: string;
}

type Source = { kind: "likes"; name: string } | { kind: "playlist"; id: number; name: string };

interface Classified {
  byId: Map<number, Classification>;
  labels: Record<string, string>;
}

interface Outcome extends RunSummary {
  id: number;
  rows: ResultRow[];
}

const MODE_OPTIONS = [
  { value: "family", label: "Genre" },
  { value: "subgenre", label: "Subgenre" },
] as const;

const TRACKS_SHOWN = 50;
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The tracks of one group, so a wrong placement shows before anything is created. */
function TrackList({
  ids,
  tracks,
  classified,
  showGenre,
}: {
  ids: number[];
  tracks: Map<number, SplitTrack>;
  classified: Classified;
  showGenre: boolean;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? ids : ids.slice(0, TRACKS_SHOWN);
  return (
    <div className="space-y-2">
      <ul className="divide-y divide-border rounded-lg border border-border">
        {shown.map((id) => {
          const track = tracks.get(id);
          const c = classified.byId.get(id);
          const genre = c?.slug ? classified.labels[c.slug] ?? c.slug : null;
          const why = !c?.slug
            ? track?.genre
              ? `Genre field says “${track.genre}”`
              : "No genre or tags"
            : `${showGenre && genre ? `${genre} · ` : ""}${c.via === "tag" ? "matched on a tag" : "matched on its genre"}`;
          return (
            <li key={id} className="min-w-0 px-3 py-2">
              <span className="block truncate text-sm font-medium text-foreground">{track?.title ?? "Untitled track"}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {track?.artist ? `${track.artist} · ` : ""}
                {why}
              </span>
            </li>
          );
        })}
      </ul>
      {ids.length > TRACKS_SHOWN ? (
        <Button variant="ghost" size="sm" className="text-primary-text" onClick={() => setAll((v) => !v)}>
          {all ? `Show the first ${TRACKS_SHOWN}` : `Show all ${ids.length.toLocaleString()}`}
        </Button>
      ) : null}
    </div>
  );
}

function DetailsButton({ open, onClick, name }: { open: boolean; onClick: () => void; name: string }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`${open ? "Hide" : "Show"} details for ${name}`}
      onClick={onClick}
      className="inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-sm font-medium text-primary-text transition hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/80"
    >
      <span className="hidden sm:inline">{open ? "Hide" : "Details"}</span>
      <ChevronDown aria-hidden="true" className={cn("h-5 w-5 transition-transform", open && "rotate-180")} />
    </button>
  );
}

function SplitByGenreTool() {
  const queryClient = useQueryClient();
  const announce = useAnnounce();
  const [source, setSource] = useState<Source | null>(null);
  const [mode, setMode] = useState<GroupMode>("family");
  const [minSize, setMinSize] = useState<number>(DEFAULT_MIN_GROUP_SIZE);
  /** Ticks the user changed, by group key. Everything else follows the default. */
  const [ticks, setTicks] = useState<Map<string, boolean>>(new Map());
  const [titles, setTitles] = useState<Map<string, string>>(new Map());
  /** Playlists a run already created or may have created; a retry skips them. */
  const [doneParts, setDoneParts] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [creating, setCreating] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);

  const playlistsQuery = usePlaylistsQuery();
  const playlists = useMemo(
    () => asArray<PlaylistOption>(playlistsQuery.data?.collection),
    [playlistsQuery.data?.collection],
  );

  const likesQuery = useLikesQuery({ enabled: source?.kind === "likes" });
  const playlistId = source?.kind === "playlist" ? source.id : 0;
  const detailQuery = usePlaylistDetailQuery(playlistId, { enabled: playlistId > 0 });
  const sourceQuery = source?.kind === "likes" ? likesQuery : detailQuery;

  const tracks = useMemo(() => {
    if (!source) return [];
    return toSplitTracks(
      source.kind === "likes" ? asArray<unknown>(likesQuery.data?.collection) : asArray<unknown>(detailQuery.data?.tracks),
    );
  }, [source, likesQuery.data?.collection, detailQuery.data?.tracks]);
  const trackById = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);
  const likesTruncated = source?.kind === "likes" && Boolean((likesQuery.data as { truncated?: boolean } | undefined)?.truncated);

  // Every id counts toward the key, so a swapped track is classified afresh.
  const tracksDigest = useMemo(() => tracks.reduce((hash, t) => (Math.imul(hash, 31) + t.id) | 0, 7), [tracks]);
  const sourceKey = source ? (source.kind === "likes" ? "likes" : `playlist-${source.id}`) : "none";
  const classifyQuery = useQuery({
    queryKey: ["genre-classify", sourceKey, tracks.length, tracksDigest],
    enabled: tracks.length > 0,
    staleTime: Infinity,
    queryFn: async (): Promise<Classified> => {
      const byId = new Map<number, Classification>();
      const labels: Record<string, string> = {};
      for (const call of planClassifyCalls(tracks)) {
        const data = await apiFetchJson<{ results: Classification[]; labels: Record<string, string> }>(
          "/api/genres/classify",
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tracks: call }) },
        );
        for (const row of asArray<Classification>(data.results)) byId.set(row.id, row);
        Object.assign(labels, data.labels);
      }
      return { byId, labels };
    },
  });
  const classified = classifyQuery.data ?? null;

  const grouping = useMemo(() => {
    if (!classified) return null;
    const rows = tracks.map((t) => classified.byId.get(t.id) ?? { id: t.id, slug: null, family: null, via: null });
    return buildGroups(rows, classified.labels, mode, minSize);
  }, [classified, tracks, mode, minSize]);

  const isTicked = useCallback(
    (group: Group) => ticks.get(group.key) ?? group.trackIds.length >= minSize,
    [ticks, minSize],
  );
  const titleOf = useCallback(
    (group: Group) => titles.get(group.key) ?? defaultTitle(source?.name ?? "", group.label),
    [titles, source?.name],
  );

  const chosen = useMemo(() => (grouping ? grouping.groups.filter(isTicked) : []), [grouping, isTicked]);
  // What a click on Create would make: the ticked groups' playlists, minus
  // any a previous run already made.
  const pendingParts = useMemo(
    () =>
      planParts(chosen.map((g) => ({ key: g.key, title: titleOf(g).trim(), trackIds: g.trackIds }))).filter(
        (part) => !doneParts.has(partKey(part)),
      ),
    [chosen, titleOf, doneParts],
  );
  const chosenTracks = pendingParts.reduce((sum, p) => sum + p.trackIds.length, 0);
  const chosenPlaylists = pendingParts.length;
  const emptyTitle = chosen.some((g) => !titleOf(g).trim());

  // The groups arriving is only a visual change; say what was found.
  useEffect(() => {
    if (grouping) announce(summaryLine(tracks.length, grouping));
  }, [grouping, tracks.length, announce]);

  const focusPanel = (id: string) =>
    requestAnimationFrame(() => document.getElementById(id)?.focus({ preventScroll: false }));

  const resetChoices = () => {
    setTicks(new Map());
    setTitles(new Map());
    setDoneParts(new Set());
    setOpen(new Set());
  };

  const chooseSource = (next: Source) => {
    setSource(next);
    resetChoices();
    setOutcome(null);
    focusPanel("split-groups");
  };

  const toggleOpen = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const handleCreate = async () => {
    if (!source || pendingParts.length === 0) return;
    setConfirming(false);
    setCreating(true);
    setOutcome(null);
    const parts = pendingParts;
    const calls = planSplitCalls(parts);
    const started = startRun(chosenTracks);
    const run = started ? { ...started, chunks: Math.min(calls.length, chosenTracks) } : null;
    const rows: ResultRow[] = [];
    let rateLimited = false;
    let failure: string | null = null;
    let sent = false;
    let inFlight: typeof parts = [];
    setProgress({ done: 0, total: parts.length });

    try {
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        sent = true;
        inFlight = call;
        const response = await apiFetch("/api/playlists/split", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            groups: call.map((p) => ({ title: p.title, trackIds: p.trackIds })),
            source: source.kind,
            ...runField(run, i),
          }),
        });
        const data = await response.json().catch(() => null);
        const answered = asArray<ResultRow>(data?.results);
        // A gateway error, or a body that is not ours: the server may have
        // created some of this call's playlists before the answer was lost.
        if (response.status >= 502 || (response.ok && answered.length !== call.length)) {
          for (const part of call) rows.push({ title: part.title, status: "unknown", playlists: [], added: 0, missing: 0 });
          inFlight = [];
          break;
        }
        if (!response.ok) {
          failure = errorMessageFromBody(data, "The playlists could not be created.");
          inFlight = [];
          break;
        }
        rows.push(...answered);
        inFlight = [];
        setProgress({ done: rows.length, total: parts.length });
        if (data.stopped === true) {
          rateLimited = data.rateLimited === true;
          break;
        }
      }
    } catch {
      // The request left and no answer came back.
      for (const part of inFlight) rows.push({ title: part.title, status: "unknown", playlists: [], added: 0, missing: 0 });
    }

    // Whatever was never sent is reported, not left out.
    for (const part of parts.slice(rows.length)) {
      rows.push({ title: part.title, status: "not_started", playlists: [], added: 0, missing: 0 });
    }

    if (sent) await invalidatePlaylistCaches(queryClient, null);
    const summary = summarizeRun(rows, { rateLimited });
    setOutcome({
      id: Date.now(),
      rows,
      ...summary,
      description: failure && !rateLimited ? `${failure} ${summary.description}` : summary.description,
    });
    // rows[i] answers parts[i]. A created playlist is done, and one whose
    // answer was lost may exist: neither is sent again, and a group with
    // nothing left to send is unticked so a second click cannot copy it.
    const nowDone = new Set(doneParts);
    parts.forEach((part, i) => {
      const row = rows[i];
      if (row.status === "created" || row.status === "unknown" || row.playlists.length > 0) nowDone.add(partKey(part));
    });
    setDoneParts(nowDone);
    const finished = new Set(
      chosen
        .filter((g) =>
          Array.from({ length: playlistCount(g.trackIds.length) }, (_, index) => partKey({ groupKey: g.key, index })).every(
            (key) => nowDone.has(key),
          ),
        )
        .map((g) => g.key),
    );
    setTicks((current) => {
      const next = new Map(current);
      for (const key of finished) next.set(key, false);
      return next;
    });
    setCreating(false);
    setProgress(null);
  };

  const loadingSource = Boolean(source) && sourceQuery.isLoading;
  const loadFailed = Boolean(source) && sourceQuery.isError;
  const createLabel = `Create ${count(chosenPlaylists, "playlist")}`;

  return (
    <PageContainer kind="list">
      <PageHeader
        title="Split by Genre"
        description="Sort your likes or one playlist into new private playlists, one per genre. Your likes and the playlist you pick are never changed."
      />

      <div className="space-y-6">
        {outcome ? (
          <ResultPanel
            key={outcome.id}
            status={outcome.status}
            title={outcome.title}
            description={outcome.description}
            onDismiss={() => setOutcome(null)}
          >
            <ul className="space-y-2">
              {outcome.rows.map((row, index) => (
                <li key={`${row.title}-${index}`} className="flex min-w-0 items-start justify-between gap-3 text-sm">
                  <span className="min-w-0">
                  <span className="font-semibold text-foreground">{row.title}</span>{" "}
                  {row.status !== "created" ? (
                    <span className="font-semibold text-destructive-text">
                      {row.status === "failed" ? "Not created. " : row.status === "unknown" ? "No answer. " : "Not started. "}
                    </span>
                  ) : null}
                  <span className="text-muted-foreground">
                    {row.status === "created"
                      ? `created with ${count(row.added, "track")}`
                      : row.status === "failed"
                        ? `${row.error ?? "SoundCloud refused this playlist"}`
                        : row.status === "unknown"
                          ? "It may or may not exist: check SoundCloud"
                          : ""}
                    {row.missing > 0 ? `, ${count(row.missing, "track")} unavailable` : ""}
                    {row.playlists.some((p) => p.incomplete)
                      ? `. A playlist with the first ${count(row.added, "track")} exists; check it before trying again`
                      : ""}
                  </span>
                  </span>
                  {row.playlists.map((p) =>
                    p.permalink_url ? (
                      <a
                        key={p.id}
                        href={p.permalink_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-6 shrink-0 items-center gap-1 font-medium text-primary-text underline underline-offset-2"
                      >
                        Open
                        <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
                        <span className="sr-only">
                          {p.title} on SoundCloud (opens in a new tab)
                        </span>
                      </a>
                    ) : null,
                  )}
                </li>
              ))}
            </ul>
          </ResultPanel>
        ) : null}

        {!source ? (
          <Panel
            title="Choose what to split"
            id="split-source"
            tabIndex={-1}
            className="focus:outline-none"
          >
            <div className="space-y-3">
              <SelectableList>
                <PlaylistChoiceRow
                  label="Liked Tracks"
                  title="Liked Tracks"
                  subtitle="All your likes"
                  artwork={
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#FF5500] to-[#E64A00] text-primary-foreground">
                      <Heart className="h-6 w-6" fill="currentColor" aria-hidden="true" />
                    </span>
                  }
                  selected={false}
                  onChoose={() => chooseSource({ kind: "likes", name: "Likes" })}
                />
              </SelectableList>
              <PlaylistPicker
                playlists={playlists}
                mode="single"
                selectedIds={[]}
                onChange={(next) => next[0] && chooseSource({ kind: "playlist", id: next[0].id, name: next[0].title })}
                loading={playlistsQuery.isLoading}
                loadError={playlistsQuery.isError}
                onRetry={() => playlistsQuery.refetch()}
              />
            </div>
          </Panel>
        ) : (
          <>
            <Panel
              id="split-groups"
              tabIndex={-1}
              className="focus:outline-none"
              title={source.kind === "likes" ? "Liked Tracks" : source.name}
              description={grouping ? summaryLine(tracks.length, grouping) : undefined}
              actions={
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-primary-text"
                  disabled={creating}
                  nowrap
                  onClick={() => {
                    setSource(null);
                    setOutcome(null);
                    focusPanel("split-source");
                  }}
                >
                  Change source
                </Button>
              }
            >
              {loadingSource || (tracks.length > 0 && classifyQuery.isLoading) ? (
                <div className="space-y-2" aria-busy="true">
                  <p className="text-sm text-muted-foreground">
                    {loadingSource ? "Loading tracks…" : `Grouping ${count(tracks.length, "track")}…`}
                  </p>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <Skeleton key={i} className="h-16 rounded-xl" />
                  ))}
                </div>
              ) : loadFailed ? (
                <EmptyState
                  title="Couldn't load the tracks"
                  description="SoundCloud did not answer. Nothing was changed."
                  action={<Button onClick={() => sourceQuery.refetch()}>Try again</Button>}
                />
              ) : classifyQuery.isError ? (
                <EmptyState
                  title="Couldn't group the tracks"
                  description="The grouping request failed. Nothing was changed."
                  action={<Button onClick={() => classifyQuery.refetch()}>Try again</Button>}
                />
              ) : tracks.length === 0 || !grouping || !classified ? (
                <EmptyState
                  icon={<ListMusic className="h-12 w-12" />}
                  title="No tracks here"
                  description="Pick a source that has tracks in it."
                />
              ) : (
                <div className="space-y-4">
                  {likesTruncated ? (
                    <InlineAlert variant="warning">
                      SoundCloud returned only part of your likes, so these groups cover the {count(tracks.length, "track")} that loaded.
                    </InlineAlert>
                  ) : null}

                  <div className="grid items-start gap-4 sm:grid-cols-2">
                    <SegmentedControl
                      label="Group by"
                      value={mode}
                      options={MODE_OPTIONS}
                      onChange={(next) => {
                        if (creating) return;
                        setMode(next);
                        resetChoices();
                      }}
                    />
                    <Field
                      label="Smallest group"
                      hint={
                        mode === "subgenre"
                          ? "Subgenres with fewer tracks are added to their main genre. Groups that are still smaller are left unticked."
                          : "Groups with fewer tracks are left unticked."
                      }
                    >
                      {(field) => (
                        <Select
                          {...field}
                          value={String(minSize)}
                          disabled={creating}
                          onChange={(event) => {
                            setMinSize(Number(event.target.value));
                            resetChoices();
                          }}
                        >
                          {MIN_GROUP_SIZE_OPTIONS.map((n) => (
                            <option key={n} value={n}>
                              {count(n, "track")}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>

                  {grouping.groups.length === 0 ? (
                    <EmptyState
                      as="p"
                      className="min-h-[160px] py-8"
                      title="No genres found"
                      description="None of these tracks has a genre or tag that names one."
                    />
                  ) : (
                    <>
                    <div className="flex justify-end">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-primary-text"
                        disabled={creating}
                        onClick={() => {
                          const all = chosen.length === grouping.groups.length;
                          if (!all) setDoneParts(new Set());
                          setTicks(new Map(grouping.groups.map((g) => [g.key, !all])));
                        }}
                      >
                        {chosen.length === grouping.groups.length ? "Untick all" : "Tick all"}
                      </Button>
                    </div>
                    <SelectableList label="Genre groups">
                      {grouping.groups.map((group) => {
                        const size = group.trackIds.length;
                        const title = titleOf(group);
                        const parts = playlistCount(size);
                        const expanded = open.has(group.key);
                        const showFamily = mode === "subgenre" && group.familyLabel !== group.label;
                        return (
                          <li key={group.key} className="min-w-0">
                            <SelectableRow
                              as="div"
                              id={group.key}
                              selected={isTicked(group)}
                              disabled={creating}
                              label={`${group.label}, ${count(size, "track")}`}
                              onToggle={() => {
                                const next = !isTicked(group);
                                // Ticking a finished group again is a deliberate second copy.
                                if (next) {
                                  setDoneParts((current) => {
                                    const kept = new Set(current);
                                    for (const key of current) if (key.startsWith(`${group.key}#`)) kept.delete(key);
                                    return kept;
                                  });
                                }
                                setTicks((current) => new Map(current).set(group.key, next));
                              }}
                              rightSlot={
                                <DetailsButton open={expanded} name={group.label} onClick={() => toggleOpen(group.key)} />
                              }
                            >
                              <span className="block truncate text-sm font-semibold text-foreground">
                                {group.label}
                                {showFamily ? (
                                  <span className="font-normal text-muted-foreground"> · {group.familyLabel}</span>
                                ) : null}
                              </span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {count(size, "track")}
                                {group.fromTags > 0 ? ` · ${group.fromTags.toLocaleString()} matched on a tag` : ""}
                              </span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {parts > 1
                                  ? `${parts} playlists (500 each): ${title.trim() || "no name yet"} (1/${parts})…`
                                  : `New playlist: ${title.trim() || "no name yet"}`}
                              </span>
                            </SelectableRow>
                            {expanded ? (
                              <div className="mt-2 space-y-4 rounded-xl border border-border p-3 sm:p-4">
                                <Field
                                  label="Playlist name"
                                  error={!title.trim() ? "Give the playlist a name." : undefined}
                                  hint={parts > 1 ? `Over 500 tracks, so it becomes ${parts} playlists numbered (1/${parts}) and so on.` : undefined}
                                >
                                  {(field) => (
                                    <Input
                                      {...field}
                                      value={title}
                                      maxLength={TITLE_MAX}
                                      disabled={creating}
                                      onChange={(event) =>
                                        setTitles((current) => new Map(current).set(group.key, event.target.value))
                                      }
                                    />
                                  )}
                                </Field>
                                <TrackList
                                  ids={group.trackIds}
                                  tracks={trackById}
                                  classified={classified}
                                  showGenre
                                />
                              </div>
                            ) : null}
                          </li>
                        );
                      })}
                    </SelectableList>
                    </>
                  )}

                  {grouping.ungrouped.length > 0 ? (
                    <div className="min-w-0">
                      <div className="flex min-h-16 items-center gap-3 rounded-xl border border-dashed border-border px-3">
                        <div className="min-w-0 flex-1 py-2">
                          <span className="block truncate text-sm font-semibold text-foreground">Ungrouped</span>
                          <span className="block text-xs text-muted-foreground">
                            {count(grouping.ungrouped.length, "track")} whose genre and tags name no genre we recognise. They are left out of every playlist.
                          </span>
                        </div>
                        <DetailsButton
                          open={open.has("__ungrouped")}
                          name="ungrouped tracks"
                          onClick={() => toggleOpen("__ungrouped")}
                        />
                      </div>
                      {open.has("__ungrouped") ? (
                        <div className="mt-2 rounded-xl border border-border p-3 sm:p-4">
                          <TrackList ids={grouping.ungrouped} tracks={trackById} classified={classified} showGenre={false} />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}
            </Panel>

            {grouping && grouping.groups.length > 0 ? (
              <div className="sticky bottom-[var(--mobile-nav-h)] z-30 -mx-1 bg-background px-1 pb-3 pt-1 lg:bottom-0">
              <div className="rounded-xl border border-border bg-card p-3 shadow-lg">
                {creating && progress ? (
                  <ProgressBar
                    className="mb-3"
                    label="Creating playlists"
                    value={progress.done}
                    max={progress.total}
                    detail={`${progress.done} of ${progress.total}`}
                  />
                ) : null}
                <div className="flex flex-wrap items-center gap-3">
                  <p className="min-w-0 flex-1 text-sm text-muted-foreground">
                    {chosen.length === 0
                      ? "Tick at least one group."
                      : `${count(chosenTracks, "track")} into ${count(chosenPlaylists, "new private playlist")}${
                          tracks.length > chosenTracks ? ` · ${(tracks.length - chosenTracks).toLocaleString()} not included` : ""
                        }`}
                  </p>
                  <Button
                    ref={createButtonRef}
                    onClick={() => setConfirming(true)}
                    disabled={pendingParts.length === 0 || creating || emptyTitle}
                    nowrap
                  >
                    {creating ? (
                      <>
                        <LoadingSpinner size="sm" />
                        Creating…
                      </>
                    ) : (
                      createLabel
                    )}
                  </Button>
                </div>
                {emptyTitle ? (
                  <p className="mt-2 text-xs text-destructive-text">A ticked group has no playlist name. Open its details to add one.</p>
                ) : null}
              </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirming}
        title={`${createLabel}?`}
        description={
          <>
            This creates {count(chosenPlaylists, "new private playlist")} on your SoundCloud account holding{" "}
            {count(chosenTracks, "track")}. {source?.kind === "likes" ? "Your likes are" : "The playlist you picked is"} not
            changed, and nothing is unliked or removed.
          </>
        }
        confirmLabel={createLabel}
        onConfirm={handleCreate}
        onCancel={() => setConfirming(false)}
        returnFocusRef={createButtonRef}
      />
    </PageContainer>
  );
}

/**
 * Split by Genre is admin-only for now (Cole, 2026-12-23): reachable by URL
 * only, with no sidebar, tab bar, dashboard or recent-tools entry. The tool,
 * and every request it makes, mounts only after `/api/auth/me` says
 * `isAdmin`. The server's `adminAuth` on /api/genres/classify and
 * /api/playlists/split is the real boundary.
 */
export default function SplitByGenrePage() {
  const { user, loading } = useAuth();
  if (loading || !user) {
    return (
      <PageContainer kind="list">
        <Skeleton className="h-64 rounded-xl" />
      </PageContainer>
    );
  }
  if (!user.isAdmin) {
    return (
      <PageContainer kind="form">
        <PageHeader title="Not available" description="This tool isn't available on your account." />
        <Link
          href="/dashboard"
          className="inline-flex min-h-11 items-center rounded-lg bg-primary/10 px-4 font-semibold text-primary-text transition hover:bg-primary/15"
        >
          Go to the dashboard
        </Link>
      </PageContainer>
    );
  }
  return <SplitByGenreTool />;
}
