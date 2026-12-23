/**
 * Split by genre: the page's logic, kept apart from React so it is tested
 * without a browser (e2e/genre-split.unit.spec.ts).
 *
 * The rules that decide a track's genre live on the server
 * (server/lib/genre-split.js); this file only arranges the answers into
 * groups and plans the requests.
 */

export interface SplitTrack {
  id: number;
  title: string;
  artist: string;
  genre: string | null;
  tag_list: string | null;
}

export interface Classification {
  id: number;
  slug: string | null;
  family: string | null;
  via: "genre" | "tag" | null;
}

export type GroupMode = "family" | "subgenre";

export interface Group {
  /** The genre or family slug the group is for. */
  key: string;
  label: string;
  /** The family it belongs to; equal to `label` for a family's own group. */
  familyLabel: string;
  trackIds: number[];
  /** How many of them were placed by a tag, not the genre field. */
  fromTags: number;
}

export const DEFAULT_MIN_GROUP_SIZE = 5;
export const MIN_GROUP_SIZE_OPTIONS = [1, 3, 5, 10, 20, 50] as const;
/** Kept under the server's 100 so a "(12/12)" part suffix never matters. */
export const TITLE_MAX = 90;
export const PLAYLIST_MAX = 500;

/** Only the first tags are read by the server; this keeps a request small. */
const TAGS_SENT_MAX = 600;
const GENRE_SENT_MAX = 300;
/** Express parses at most 100 kB of JSON; stay well inside it. */
const CLASSIFY_MAX_BYTES = 85_000;
const CLASSIFY_MAX_ITEMS = 500;

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

/**
 * The tracks of a likes or playlist read, as this tool needs them. A like
 * may be the track itself or wrap it in `track`; a repeated id is kept once.
 */
export function toSplitTracks(items: unknown[]): SplitTrack[] {
  const seen = new Set<number>();
  const tracks: SplitTrack[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const outer = item as Record<string, unknown>;
    const raw = (outer.track && typeof outer.track === "object" ? outer.track : outer) as Record<string, unknown>;
    const id = Number(raw.id);
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    seen.add(id);
    const user = raw.user && typeof raw.user === "object" ? (raw.user as Record<string, unknown>) : null;
    tracks.push({
      id,
      title: text(raw.title) ?? "Untitled track",
      artist: text(user?.username) ?? "",
      genre: text(raw.genre),
      tag_list: text(raw.tag_list),
    });
  }
  return tracks;
}

/** Cut at a space so the last tag sent is never half a word. */
function clip(value: string | null, max: number): string | null {
  if (value === null || value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return space > 0 ? cut.slice(0, space) : cut;
}

export interface ClassifyItem {
  id: number;
  genre: string | null;
  tag_list: string | null;
}

const encoder = new TextEncoder();

/** The request bodies for classifying `tracks`, each small enough to send. */
export function planClassifyCalls(tracks: SplitTrack[]): ClassifyItem[][] {
  const calls: ClassifyItem[][] = [];
  let current: ClassifyItem[] = [];
  let bytes = 0;
  for (const track of tracks) {
    const item = { id: track.id, genre: clip(track.genre, GENRE_SENT_MAX), tag_list: clip(track.tag_list, TAGS_SENT_MAX) };
    // The real size as sent, plus the comma that joins it to the next.
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    if (current.length > 0 && (current.length >= CLASSIFY_MAX_ITEMS || bytes + size > CLASSIFY_MAX_BYTES)) {
      calls.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) calls.push(current);
  return calls;
}

export interface Grouping {
  /** Largest first. */
  groups: Group[];
  /** Tracks whose genre and tags name no genre. They are never written. */
  ungrouped: number[];
}

/**
 * Arrange classified tracks into groups.
 *
 * `family`: one group per family. `subgenre`: one group per genre, except
 * that a genre with fewer than `minSize` tracks joins its family's group, so
 * a library does not become forty playlists of two tracks each.
 */
export function buildGroups(
  classifications: Classification[],
  labels: Record<string, string>,
  mode: GroupMode,
  minSize: number,
): Grouping {
  const ungrouped: number[] = [];
  const bySlug = new Map<string, { family: string; items: Classification[] }>();
  for (const c of classifications) {
    if (!c.slug || !c.family) {
      ungrouped.push(c.id);
      continue;
    }
    const key = mode === "family" ? c.family : c.slug;
    const bucket = bySlug.get(key) ?? { family: c.family, items: [] };
    bucket.items.push(c);
    bySlug.set(key, bucket);
  }

  if (mode === "subgenre") {
    for (const [key, bucket] of [...bySlug]) {
      if (key === bucket.family || bucket.items.length >= minSize) continue;
      const family = bySlug.get(bucket.family) ?? { family: bucket.family, items: [] };
      family.items.push(...bucket.items);
      bySlug.set(bucket.family, family);
      bySlug.delete(key);
    }
  }

  const label = (slug: string) => labels[slug] ?? slug;
  // In subgenre view a family's own group holds what its named subgenres did
  // not take, so it says so: "House (other)" beside "Deep House".
  const familiesWithSubgenres = new Set(
    mode === "subgenre" ? [...bySlug].filter(([key, b]) => key !== b.family).map(([, b]) => b.family) : [],
  );
  const groups = [...bySlug].map(([key, bucket]) => ({
    key,
    label: familiesWithSubgenres.has(key) ? `${label(key)} (other)` : label(key),
    familyLabel: label(bucket.family),
    trackIds: bucket.items.map((c) => c.id),
    fromTags: bucket.items.filter((c) => c.via === "tag").length,
  }));
  groups.sort((a, b) => b.trackIds.length - a.trackIds.length || a.label.localeCompare(b.label));
  return { groups, ungrouped };
}

/** "Likes · House", cut to what a playlist name may hold. */
export function defaultTitle(sourceName: string, label: string): string {
  const suffix = ` · ${label}`;
  const room = Math.max(0, TITLE_MAX - suffix.length);
  const source = sourceName.trim().slice(0, room).trim();
  return (source ? `${source}${suffix}` : label).slice(0, TITLE_MAX);
}

/** How many playlists a group of `count` tracks becomes. */
export function playlistCount(count: number): number {
  return Math.max(1, Math.ceil(count / PLAYLIST_MAX));
}

export interface SplitPart {
  /** The group this playlist belongs to. */
  groupKey: string;
  /** Which of the group's playlists this is, from 0. With `groupKey` it names the part. */
  index: number;
  title: string;
  trackIds: number[];
}

/**
 * One entry per playlist to create: a group past 500 tracks becomes
 * "<title> (i/n)" parts here, so no single request carries a whole large
 * group and the result rows line up with the playlists.
 */
export function planParts(groups: Array<{ key: string; title: string; trackIds: number[] }>): SplitPart[] {
  const parts: SplitPart[] = [];
  for (const group of groups) {
    const total = playlistCount(group.trackIds.length);
    for (let i = 0; i < total; i++) {
      parts.push({
        groupKey: group.key,
        index: i,
        title: total > 1 ? `${group.title} (${i + 1}/${total})` : group.title,
        trackIds: group.trackIds.slice(i * PLAYLIST_MAX, (i + 1) * PLAYLIST_MAX),
      });
    }
  }
  return parts;
}

const CALL_MAX_PLAYLISTS = 4;
const CALL_MAX_TRACKS = 1200;

/**
 * The requests that create `parts`, in order. Each is small enough to finish
 * well inside one request (a 500-track playlist is five writes), which also
 * lets the page show progress between them.
 */
export function planSplitCalls(parts: SplitPart[]): SplitPart[][] {
  const calls: SplitPart[][] = [];
  let current: SplitPart[] = [];
  let tracks = 0;
  for (const part of parts) {
    if (current.length > 0 && (current.length >= CALL_MAX_PLAYLISTS || tracks + part.trackIds.length > CALL_MAX_TRACKS)) {
      calls.push(current);
      current = [];
      tracks = 0;
    }
    current.push(part);
    tracks += part.trackIds.length;
  }
  if (current.length > 0) calls.push(current);
  return calls;
}

/**
 * `unknown` is the page's own: the request was sent and no answer came back,
 * so the playlist may or may not exist.
 */
export type RowStatus = "created" | "failed" | "not_started" | "unknown";

/** The name of one playlist of one group, for remembering which are done. */
export const partKey = (part: Pick<SplitPart, "groupKey" | "index">) => `${part.groupKey}#${part.index}`;

export interface ResultRow {
  title: string;
  status: RowStatus;
  playlists: Array<{ id: number; title: string; permalink_url: string | null; trackCount: number; incomplete?: boolean }>;
  added: number;
  missing: number;
  error?: string;
}

export interface RunSummary {
  status: "success" | "partial" | "error";
  title: string;
  description: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The result panel's heading and sentence for a finished run. */
export function summarizeRun(rows: ResultRow[], { rateLimited }: { rateLimited: boolean }): RunSummary {
  const created = rows.filter((r) => r.status === "created");
  const failed = rows.filter((r) => r.status === "failed");
  const notStarted = rows.filter((r) => r.status === "not_started");
  const unknown = rows.filter((r) => r.status === "unknown");
  const made = rows.reduce((sum, r) => sum + r.playlists.length, 0);
  const added = rows.reduce((sum, r) => sum + r.added, 0);
  const missing = rows.reduce((sum, r) => sum + r.missing, 0);

  const sentences: string[] = [];
  if (made > 0) sentences.push(`Created ${plural(made, "private playlist")} holding ${plural(added, "track")}.`);
  if (failed.length > 0) sentences.push(`${plural(failed.length, "playlist")} could not be created.`);
  if (notStarted.length > 0) {
    sentences.push(
      rateLimited
        ? `SoundCloud's rate limit stopped the run; ${plural(notStarted.length, "playlist")} ${notStarted.length === 1 ? "was" : "were"} not started. Try those again later.`
        : `SoundCloud stopped responding; ${plural(notStarted.length, "playlist")} ${notStarted.length === 1 ? "was" : "were"} not started.`,
    );
  }
  if (unknown.length > 0) {
    sentences.push(
      `The connection dropped while ${plural(unknown.length, "playlist")} ${unknown.length === 1 ? "was" : "were"} being created, so ${unknown.length === 1 ? "it" : "they"} may or may not exist. Check SoundCloud before creating ${unknown.length === 1 ? "it" : "them"} again; ${unknown.length === 1 ? "it has" : "they have"} been unticked.`,
    );
  }
  if (made > 0 && failed.length + notStarted.length > 0) {
    sentences.push("Those are still ticked below, so creating again makes only them and no second copy of the rest.");
  }
  if (missing > 0) {
    sentences.push(`${plural(missing, "track")} could not be added because SoundCloud no longer plays ${missing === 1 ? "it" : "them"}.`);
  }
  sentences.push("Your source was not changed.");

  const allDone = created.length === rows.length && missing === 0;
  if (made === 0) {
    return {
      status: "error",
      title: unknown.length > 0 ? "Couldn't confirm the playlists" : "No playlists were created",
      description: sentences.join(" "),
    };
  }
  return {
    status: allDone ? "success" : "partial",
    title:
      created.length === rows.length
        ? "Playlists created"
        : `${created.length} of ${rows.length} playlists created`,
    description: sentences.join(" "),
  };
}

/** "1,240 tracks: 1,102 in 14 groups, 138 ungrouped". */
export function summaryLine(total: number, grouping: Grouping): string {
  const grouped = total - grouping.ungrouped.length;
  return `${plural(total, "track")}: ${grouped.toLocaleString()} in ${plural(grouping.groups.length, "group")}, ${grouping.ungrouped.length.toLocaleString()} ungrouped`;
}
