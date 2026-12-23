import { test, expect } from "@playwright/test";
import {
  PUBLIC_STATS_SNAPSHOT,
  readPublicStats,
  tracksLabel,
  usersLabel,
} from "../src/lib/public-stats";

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "viewport-independent unit tests");
});

/**
 * The landing page's figures. A public number may never claim more than was
 * measured (STATE.md, Decisions), so every label rounds down.
 */

test("user labels round down to the hundred and never up", () => {
  expect(usersLabel(4962)).toBe("4,900+");
  expect(usersLabel(4999)).toBe("4,900+");
  expect(usersLabel(5000)).toBe("5,000+");
  expect(usersLabel(12_345)).toBe("12,300+");
  expect(usersLabel(100)).toBe("100+");
  expect(usersLabel(99)).toBe("99");
});

test("track labels round down to a tenth of a million, or a thousand below a million", () => {
  expect(tracksLabel(3_398_256)).toBe("3.3 million+");
  expect(tracksLabel(3_999_999)).toBe("3.9 million+");
  expect(tracksLabel(4_000_000)).toBe("4 million+");
  expect(tracksLabel(10_050_000)).toBe("10 million+");
  expect(tracksLabel(950_400)).toBe("950,000+");
  expect(tracksLabel(999)).toBe("999");
});

test("the endpoint's figures replace the snapshot one field at a time", () => {
  const fallback = { lifetimeUsers: 1, tracksProcessed: 2 };
  expect(readPublicStats({ lifetimeUsers: 5100, tracksProcessed: 3_500_000 }, fallback)).toEqual({
    lifetimeUsers: 5100,
    tracksProcessed: 3_500_000,
  });
  // A counter the retention job has not written yet is null, never 0.
  expect(readPublicStats({ lifetimeUsers: null, tracksProcessed: 3_500_000 }, fallback)).toEqual({
    lifetimeUsers: 1,
    tracksProcessed: 3_500_000,
  });
  for (const bad of [null, "nope", {}, { lifetimeUsers: "5100" }, { lifetimeUsers: -1 }, { lifetimeUsers: 1.5 }]) {
    expect(readPublicStats(bad, fallback)).toEqual(fallback);
  }
});

test("the baked-in snapshot is whole, positive numbers", () => {
  expect(Number.isSafeInteger(PUBLIC_STATS_SNAPSHOT.lifetimeUsers)).toBe(true);
  expect(Number.isSafeInteger(PUBLIC_STATS_SNAPSHOT.tracksProcessed)).toBe(true);
  expect(PUBLIC_STATS_SNAPSHOT.lifetimeUsers).toBeGreaterThan(0);
  expect(PUBLIC_STATS_SNAPSHOT.tracksProcessed).toBeGreaterThan(0);
});
