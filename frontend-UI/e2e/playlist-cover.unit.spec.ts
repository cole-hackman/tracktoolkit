import { test, expect } from "@playwright/test";
import { chunkIds, coverLayout, COVER_BATCH_SIZE } from "../src/lib/playlist-cover-layout";

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "viewport-independent unit tests");
});

const art = (n: number) => `https://i1.sndcdn.com/artworks-${n}-large.jpg`;

test("four or more tiles make a grid of the first four", () => {
  expect(coverLayout([art(1), art(2), art(3), art(4), art(5)])).toEqual({
    kind: "grid",
    tiles: [art(1), art(2), art(3), art(4)],
  });
});

test("one to three tiles show the first track alone, never a grid with holes", () => {
  expect(coverLayout([art(1)])).toEqual({ kind: "single", src: art(1) });
  expect(coverLayout([art(1), art(2), art(3)])).toEqual({ kind: "single", src: art(1) });
});

test("no usable tile means no layout, so the placeholder stays", () => {
  expect(coverLayout([])).toBeNull();
  expect(coverLayout(null)).toBeNull();
  expect(coverLayout(undefined)).toBeNull();
  expect(coverLayout(["http://plain/x.jpg", "javascript:alert(1)"])).toBeNull();
});

test("ids are sent in batches the server accepts", () => {
  const ids = Array.from({ length: 45 }, (_, i) => i + 1);
  const chunks = chunkIds(ids);
  expect(chunks.map((c) => c.length)).toEqual([COVER_BATCH_SIZE, COVER_BATCH_SIZE, 5]);
  expect(chunks.flat()).toEqual(ids);
  expect(chunkIds([])).toEqual([]);
});
