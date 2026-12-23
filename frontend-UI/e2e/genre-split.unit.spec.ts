import { test, expect } from "@playwright/test";
import {
  TITLE_MAX,
  buildGroups,
  defaultTitle,
  planClassifyCalls,
  planParts,
  planSplitCalls,
  playlistCount,
  summarizeRun,
  summaryLine,
  toSplitTracks,
  type Classification,
  type ResultRow,
  type SplitTrack,
} from "../src/lib/genre-split";

/**
 * Split by Genre page logic (src/lib/genre-split.ts): arranging the server's
 * answers into groups, naming the playlists and planning the requests. The
 * rule that matters: every grouped track ends up in exactly one playlist and
 * an ungrouped one in none.
 */

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "viewport-independent unit tests");
});

const LABELS = { house: "House", "deep-house": "Deep House", "tech-house": "Tech House", techno: "Techno", pop: "Pop" };
const c = (id: number, slug: string | null, family: string | null, via: "genre" | "tag" | null = "genre"): Classification => ({ id, slug, family, via });
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

const SAMPLE: Classification[] = [
  ...range(1, 6).map((id) => c(id, "deep-house", "house")),
  ...range(10, 2).map((id) => c(id, "tech-house", "house", "tag")),
  c(20, "house", "house"),
  ...range(30, 3).map((id) => c(id, "techno", "techno")),
  c(40, null, null, null),
  c(41, null, null, null),
];

test("toSplitTracks reads a bare track or a wrapped like, once per id", () => {
  const tracks = toSplitTracks([
    { id: 1, title: "A", user: { username: "x" }, genre: "House", tag_list: "deep" },
    { track: { id: 2, title: "B", genre: "", tag_list: null } },
    { id: 1, title: "A again" },
    { id: "nope" },
    null,
  ]);
  expect(tracks).toEqual([
    { id: 1, title: "A", artist: "x", genre: "House", tag_list: "deep" },
    { id: 2, title: "B", artist: "", genre: null, tag_list: null },
  ]);
});

test("family mode: one group per family, largest first, tag placements counted", () => {
  const { groups, ungrouped } = buildGroups(SAMPLE, LABELS, "family", 5);
  expect(groups.map((g) => [g.key, g.label, g.trackIds.length, g.fromTags])).toEqual([
    ["house", "House", 9, 2],
    ["techno", "Techno", 3, 0],
  ]);
  expect(ungrouped).toEqual([40, 41]);
});

test("subgenre mode: a small subgenre joins its family's group", () => {
  const { groups } = buildGroups(SAMPLE, LABELS, "subgenre", 5);
  expect(groups.map((g) => [g.key, g.trackIds.length])).toEqual([
    ["deep-house", 6],
    ["house", 3], // the one plain House track plus the two Tech House ones
    ["techno", 3],
  ]);
  expect(groups[0].familyLabel).toBe("House");
  // The family's own group holds what the named subgenres did not take.
  expect(groups.map((g) => g.label)).toEqual(["Deep House", "House (other)", "Techno"]);
});

test("subgenre mode with a minimum of 1 folds nothing", () => {
  const { groups } = buildGroups(SAMPLE, LABELS, "subgenre", 1);
  expect(groups.map((g) => g.key).sort()).toEqual(["deep-house", "house", "tech-house", "techno"]);
});

for (const mode of ["family", "subgenre"] as const) {
  test(`${mode}: every grouped track is in exactly one group`, () => {
    const { groups, ungrouped } = buildGroups(SAMPLE, LABELS, mode, 5);
    const all = groups.flatMap((g) => g.trackIds);
    expect(new Set(all).size).toBe(all.length);
    expect([...all, ...ungrouped].sort((a, b) => a - b)).toEqual(SAMPLE.map((x) => x.id).sort((a, b) => a - b));
  });
}

test("an unknown slug falls back to the slug as its label", () => {
  const { groups } = buildGroups([c(1, "mystery", "mystery")], {}, "family", 1);
  expect(groups[0].label).toBe("mystery");
});

test("default titles", () => {
  expect(defaultTitle("Likes", "House")).toBe("Likes · House");
  expect(defaultTitle("  ", "House")).toBe("House");
  const long = defaultTitle("x".repeat(200), "Drum & Bass");
  expect(long.length).toBeLessThanOrEqual(TITLE_MAX);
  expect(long.endsWith(" · Drum & Bass")).toBe(true);
});

test("a group past 500 tracks becomes numbered parts holding every id once", () => {
  expect(playlistCount(500)).toBe(1);
  expect(playlistCount(501)).toBe(2);
  const parts = planParts([
    { key: "house", title: "Likes · House", trackIds: range(1, 1001) },
    { key: "pop", title: "Likes · Pop", trackIds: [5000] },
  ]);
  expect(parts.map((p) => p.index)).toEqual([0, 1, 2, 0]);
  expect(parts.map((p) => [p.groupKey, p.title, p.trackIds.length])).toEqual([
    ["house", "Likes · House (1/3)", 500],
    ["house", "Likes · House (2/3)", 500],
    ["house", "Likes · House (3/3)", 1],
    ["pop", "Likes · Pop", 1],
  ]);
  expect(parts.flatMap((p) => p.trackIds)).toEqual([...range(1, 1001), 5000]);
});

test("split calls keep order, stay small and lose nothing", () => {
  const parts = planParts([
    { key: "a", title: "A", trackIds: range(1, 1300) },
    ...range(0, 9).map((i) => ({ key: `s${i}`, title: `S${i}`, trackIds: [9000 + i] })),
  ]);
  const calls = planSplitCalls(parts);
  expect(calls.flat()).toEqual(parts);
  for (const call of calls) {
    expect(call.length).toBeLessThanOrEqual(4);
    expect(call.length).toBeGreaterThan(0);
    // Server limits: 10 groups and 5,000 ids a request.
    expect(call.reduce((sum, p) => sum + p.trackIds.length, 0)).toBeLessThanOrEqual(1500);
  }
});

test("classify calls stay under the body limit and cut tags at a space", () => {
  const tracks: SplitTrack[] = range(1, 1200).map((id) => ({
    id,
    title: "t",
    artist: "a",
    genre: "House",
    tag_list: `${"tag ".repeat(400)}`,
  }));
  const calls = planClassifyCalls(tracks);
  expect(calls.flat().map((t) => t.id)).toEqual(tracks.map((t) => t.id));
  for (const call of calls) {
    expect(call.length).toBeLessThanOrEqual(500);
    expect(new TextEncoder().encode(JSON.stringify({ tracks: call })).length).toBeLessThan(100_000);
  }
  expect(calls[0][0].tag_list?.endsWith("tag")).toBe(true);
  expect(planClassifyCalls([])).toEqual([]);
});

const row = (title: string, status: ResultRow["status"], added = 0, missing = 0): ResultRow => ({
  title,
  status,
  added,
  missing,
  playlists: status === "created" ? [{ id: 1, title, permalink_url: null, trackCount: added }] : [],
});

test("run summaries", () => {
  const all = summarizeRun([row("A", "created", 3), row("B", "created", 2)], { rateLimited: false });
  expect(all.status).toBe("success");
  expect(all.description).toBe("Created 2 private playlists holding 5 tracks. Your source was not changed.");

  const some = summarizeRun([row("A", "created", 3, 1), row("B", "failed"), row("C", "not_started")], { rateLimited: true });
  expect(some.status).toBe("partial");
  expect(some.title).toBe("1 of 3 playlists created");
  expect(some.description).toContain("no second copy");
  expect(some.description).toContain("1 playlist could not be created.");
  expect(some.description).toContain("rate limit");
  expect(some.description).toContain("1 track could not be added");

  const lost = summarizeRun([{ ...row("A", "not_started"), status: "unknown" }], { rateLimited: false });
  expect(lost.status).toBe("error");
  expect(lost.title).toBe("Couldn't confirm the playlists");
  expect(lost.description).toContain("may or may not exist");

  const none = summarizeRun([row("A", "failed"), row("B", "not_started")], { rateLimited: false });
  expect(none.status).toBe("error");
  expect(none.title).toBe("No playlists were created");
});

test("summary line", () => {
  expect(summaryLine(12, buildGroups(SAMPLE, LABELS, "family", 5))).toBe("12 tracks: 10 in 2 groups, 2 ungrouped");
});
