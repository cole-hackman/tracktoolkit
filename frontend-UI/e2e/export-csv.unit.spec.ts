import { test, expect } from "@playwright/test";
import { csvEscape } from "../src/lib/csv";
import {
  buildDatedFilename,
  buildExportContent,
  escapeCsvCell,
  followingsToCsv,
  formatTitleArtistLine,
  getArtistName,
  libraryToCsv,
  repostsToCsv,
  tracksToCsv,
} from "../src/lib/export";

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "viewport-independent unit tests");
});

/**
 * Spreadsheet formula injection in the Export tool's CSVs. Titles, artist
 * names and usernames are written by other SoundCloud users, and Excel /
 * Sheets / LibreOffice execute a cell that opens with =, +, -, @, tab or CR.
 * Every writer must prefix such a cell with an apostrophe so it opens as text.
 */
const PREFIXES: Array<[string, string]> = [
  ["=", '=HYPERLINK("http://evil.example.com","click")'],
  ["+", "+cmd"],
  ["-", "-2+3"],
  ["@", "@SUM(A1)"],
  ["tab", "\t=1+1"],
  ["CR", "\r=1+1"],
];

for (const [label, value] of PREFIXES) {
  test(`csvEscape neutralises a cell starting with ${label}`, () => {
    expect(csvEscape(value)).toBe(`"'${value.replaceAll('"', '""')}"`);
  });

  test(`escapeCsvCell neutralises a cell starting with ${label}`, () => {
    expect(escapeCsvCell(value)).toBe(`"'${value.replaceAll('"', '""')}"`);
  });

  test(`tracksToCsv neutralises a title and an artist starting with ${label}`, () => {
    const csv = tracksToCsv([
      { id: 7, title: value, user: { username: value }, permalink_url: "https://soundcloud.com/a/b" },
    ]);
    const row = csv.split("\n").slice(1).join("\n");
    // Title and artist are trimmed by the writer, so a leading tab or CR is
    // gone before escaping; what is left (`=1+1`) must still be guarded.
    const cell = csvEscape(value.trim());
    expect(cell.startsWith(`"'`)).toBe(true);
    expect(row).toBe(`${cell},${cell},"https://soundcloud.com/a/b","7"`);
  });

  test(`followingsToCsv neutralises a username and a name starting with ${label}`, () => {
    const csv = followingsToCsv([
      { id: 9, username: value, full_name: value, permalink_url: "https://soundcloud.com/u", followers_count: 3, track_count: 0 },
    ]);
    const row = csv.split("\n").slice(1).join("\n");
    const cell = csvEscape(value);
    expect(cell.startsWith(`"'`)).toBe(true);
    expect(row).toBe(`${cell},${cell},"https://soundcloud.com/u","3","0","9"`);
  });

  test(`repostsToCsv neutralises a title and an artist starting with ${label}`, () => {
    const csv = repostsToCsv([
      {
        id: 11,
        resourceType: "track",
        title: value,
        user: { display_name: value },
        permalink_url: "https://soundcloud.com/x",
        created_at: "2026-11-01T00:00:00Z",
      },
    ]);
    const row = csv.split("\n").slice(1).join("\n");
    const title = csvEscape(value);
    const artist = csvEscape(value.trim()); // getArtistName trims
    expect(title.startsWith(`"'`)).toBe(true);
    expect(artist.startsWith(`"'`)).toBe(true);
    expect(row).toBe(`"track",${title},${artist},"https://soundcloud.com/x","2026-11-01T00:00:00Z","11"`);
  });
}

test("ordinary values are quoted but not prefixed", () => {
  expect(csvEscape("Night Drive")).toBe('"Night Drive"');
  expect(csvEscape('Say "hi", then go')).toBe('"Say ""hi"", then go"');
  expect(csvEscape("a-b")).toBe('"a-b"');
  expect(csvEscape(null)).toBe('""');
  expect(csvEscape(undefined)).toBe('""');
});

test("a number is never prefixed, even a negative one", () => {
  // A JS number cannot carry a formula; prefixing -1 would turn a count into text.
  expect(csvEscape(-1)).toBe('"-1"');
  expect(csvEscape(0)).toBe('"0"');
  expect(escapeCsvCell(-42)).toBe('"-42"');
});

test("the header row of each writer is unchanged", () => {
  expect(tracksToCsv([]).split("\n")[0]).toBe("title,artist,permalink_url,track_id");
  expect(followingsToCsv([]).split("\n")[0]).toBe(
    "username,display_name,permalink_url,followers_count,track_count,user_id"
  );
  expect(repostsToCsv([]).split("\n")[0]).toBe("type,title,artist,permalink_url,created_at,id");
});

test("libraryToCsv writes a row per track per section, with where it came from", () => {
  const track = { id: 7, title: "T", user: { username: "a" }, permalink_url: "https://soundcloud.com/a/t" };
  const csv = libraryToCsv([
    { source: "likes", tracks: [track] },
    {
      source: "liked-playlist",
      playlist: { title: "=Set", owner: "@dj", permalink_url: "https://soundcloud.com/dj/sets/s" },
      tracks: [track, { id: 8, title: "", user: {} }],
    },
    { source: "my-playlist", playlist: { title: "Empty" }, tracks: [] },
  ]);
  expect(csv.split("\n")).toEqual([
    "source,playlist,playlist_owner,playlist_url,position,title,artist,permalink_url,track_id",
    '"Liked tracks","","","","1","T","a","https://soundcloud.com/a/t","7"',
    `"Liked playlist","'=Set","'@dj","https://soundcloud.com/dj/sets/s","1","T","a","https://soundcloud.com/a/t","7"`,
    `"Liked playlist","'=Set","'@dj","https://soundcloud.com/dj/sets/s","2","Untitled","Unknown Artist","","8"`,
  ]);
});

/**
 * The text export's lines. These ran in Jest against a copy of the functions;
 * here they run against the ones the pages use.
 */
test("the artist is the display name, then the username, then Unknown Artist", () => {
  expect(getArtistName({ display_name: "M83", username: "m83" })).toBe("M83");
  expect(getArtistName({ username: "m83" })).toBe("m83");
  expect(getArtistName(undefined)).toBe("Unknown Artist");
});

test("a text line is Title - Artist, and lines keep the order of the list", () => {
  expect(formatTitleArtistLine({ id: 1, title: "Midnight City", user: { display_name: "M83", username: "m83" } })).toBe(
    "Midnight City - M83",
  );
  const { content } = buildExportContent(
    [
      { id: 1, title: "A", user: { username: "u1" } },
      { id: 2, title: "B", user: { display_name: "Artist B" } },
      { id: 3, title: "C" },
    ],
    "title-artist",
  );
  expect(content.split("\n")).toEqual(["A - u1", "B - Artist B", "C - Unknown Artist"]);
});

test("an export file is named with its date", () => {
  expect(buildDatedFilename("soundcloud-likes", "txt", new Date("2026-05-14T12:00:00"))).toBe(
    "soundcloud-likes-2026-05-14.txt",
  );
});
