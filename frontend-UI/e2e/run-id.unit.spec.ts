import { test, expect } from "@playwright/test";
import { runField, startRun } from "../src/lib/run-id";

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "viewport-independent unit tests");
});

// The server's own checks (server/lib/run-info.js, checkRunField). Kept here
// as literals so this spec fails if the two sides drift apart.
const SERVER_ID = /^[A-Za-z0-9_-]{16,64}$/;

test("a run's id is accepted by the server and is new each time", () => {
  const a = startRun(250, 100);
  const b = startRun(250, 100);
  expect(a?.id).toMatch(SERVER_ID);
  expect(b?.id).toMatch(SERVER_ID);
  expect(a?.id).not.toBe(b?.id);
});

test("chunks are the requests the page will send", () => {
  expect(startRun(250, 100)).toMatchObject({ total: 250, chunks: 3 });
  expect(startRun(100, 100)).toMatchObject({ total: 100, chunks: 1 });
  expect(startRun(101, 50)).toMatchObject({ total: 101, chunks: 3 });
  expect(startRun(1)).toMatchObject({ total: 1, chunks: 1 });
  expect(startRun(40)).toMatchObject({ total: 40, chunks: 1 });
});

test("every request of a run carries the same id and its own index, inside the server's bounds", () => {
  const run = startRun(250, 100);
  const fields = [0, 1, 2].map((i) => runField(run, i).run!);
  expect(new Set(fields.map((f) => f.id)).size).toBe(1);
  expect(fields.map((f) => f.index)).toEqual([0, 1, 2]);
  for (const f of fields) {
    expect(Object.keys(f).sort()).toEqual(["chunks", "id", "index", "total"]);
    expect(f.index).toBeLessThan(f.chunks);
    expect(f.chunks).toBeLessThanOrEqual(f.total);
  }
});

test("nothing to send means no run field at all", () => {
  expect(startRun(0, 100)).toBeNull();
  expect(startRun(-1)).toBeNull();
  expect(startRun(2.5)).toBeNull();
  expect(runField(null, 0)).toEqual({});
  expect(JSON.stringify({ trackIds: [1], ...runField(startRun(0)) })).toBe('{"trackIds":[1]}');
});
