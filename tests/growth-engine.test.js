import { jest } from '@jest/globals';
import {
  GrowthEngine, SEED_SAMPLE_MAX, startEngagementJob, cancelEngagementJob,
} from '../server/lib/growth-engine.js';

// Deterministic clock: the engine reads Date.now() only to compare with its
// deadline, so a controllable stand-in replaces wall-clock timing.
function useFakeClock() {
  const T = 1_000_000;
  let now = T;
  const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  return { T, setNow: (v) => { now = v; }, restore: () => spy.mockRestore() };
}

describe('GrowthEngine', () => {
  let mockSoundCloudClient;
  let growthEngine;

  beforeEach(() => {
    mockSoundCloudClient = {
      getFollowings: jest.fn(),
      getFollowers: jest.fn(),
      getUserFollowers: jest.fn(),
      getUserFollowings: jest.fn().mockResolvedValue([]),
      getRelatedArtists: jest.fn(),
      getUserTracks: jest.fn(),
    };

    growthEngine = new GrowthEngine(mockSoundCloudClient);
  });

  describe('scoreCandidate', () => {
    test('calculates correct score and label based on ratios and signals', () => {
      const user = {
        id: 101,
        username: 'candidate1',
        followers_count: 100,
        followings_count: 400, // Ratio 4.0
        track_count: 5,       // Creator
        last_modified: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(), // Active 5 days ago
      };

      const result = growthEngine.scoreCandidate(user, 2, 3, true);

      expect(result.score).toBeGreaterThanOrEqual(40);
      expect(result.signals.followBackRatio).toBe(4.0);
      expect(result.signals.sharedInspirationCount).toBe(2);
      expect(result.signals.isRelatedArtist).toBe(true);
      expect(result.signals.isCreator).toBe(true);
    });

    test('gives low score to inactive spam/bot profiles with no tracks', () => {
      const user = {
        id: 102,
        username: 'bot',
        followers_count: 5000,
        followings_count: 5, // Ratio 0.01
        track_count: 0,
        last_modified: new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString(), // Inactive
      };

      const result = growthEngine.scoreCandidate(user, 0, 3, false);

      expect(result.score).toBeLessThan(40);
      expect(result.scoreLabel).toBe('low');
    });

    test('genre affinity raises the score and is surfaced as a signal', () => {
      const user = {
        id: 103,
        username: 'scene-fit',
        followers_count: 100,
        followings_count: 100,
        track_count: 4,
      };

      const noAffinity = growthEngine.scoreCandidate(user, 1, 2, false, 0);
      const highAffinity = growthEngine.scoreCandidate(user, 1, 2, false, 1);

      expect(highAffinity.score).toBeGreaterThan(noAffinity.score);
      expect(highAffinity.signals.genreAffinity).toBe(1);
      expect(noAffinity.signals.genreAffinity).toBe(0);
    });

    test('reads the 1970 placeholder as no date, and the latest upload as activity', () => {
      const user = {
        id: 105,
        username: 'placeholder',
        followers_count: 100,
        followings_count: 100,
        track_count: 5,
      };
      const dummy = { ...user, last_modified: '1970/01/01 00:00:00 +0000' };
      const recent = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();

      expect(growthEngine.scoreCandidate(dummy, 1, 2, false, 1)).toEqual(growthEngine.scoreCandidate(user, 1, 2, false, 1));
      expect(growthEngine.scoreCandidate(dummy, 1, 2, false, 1).signals.evidence.hasActivityEvidence).toBe(false);
      const active = growthEngine.scoreCandidate(dummy, 1, 2, false, 1, recent);
      expect(active.signals.evidence.hasActivityEvidence).toBe(true);
      expect(active.score).toBeGreaterThan(growthEngine.scoreCandidate(dummy, 1, 2, false, 1).score);
    });

    test('marks an otherwise mid-range score as limited when SoundCloud omits scene or activity data', () => {
      const user = {
        id: 104,
        username: 'incomplete-profile',
        followers_count: 100,
        followings_count: 400,
        track_count: 5,
      };

      const result = growthEngine.scoreCandidate(user, 2, 3, true);

      expect(result.score).toBeGreaterThanOrEqual(40);
      expect(result.scoreLabel).toBe('limited');
      expect(result.signals.evidence).toEqual({ hasSceneEvidence: false, hasActivityEvidence: false });
    });
  });

  describe('discoverSuggestions', () => {
    test('successfully scans seeds, deduplicates, and scores candidates', async () => {
      // Mock auth user's networks (for filtering)
      mockSoundCloudClient.getFollowings.mockResolvedValue([
        { id: 999 }, // already followed
      ]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([
        { id: 888 }, // already follows you
      ]);

      // Seed 1 followers (Path A)
      mockSoundCloudClient.getUserFollowers.mockResolvedValue([
        { id: 101, username: 'user101', followers_count: 100, followings_count: 200, track_count: 1 },
        { id: 999, username: 'user999', followers_count: 50, followings_count: 50, track_count: 0 }, // should be filtered (already followed)
      ]);

      // Seed 1 related (Path B)
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([
        { id: 102, username: 'user102', followers_count: 20, followings_count: 100, track_count: 3 },
      ]);

      // Track mock for candidate users
      mockSoundCloudClient.getUserTracks.mockResolvedValue([
        { id: 201, title: 'Track 201', likes_count: 42, playback_count: 1000, created_at: '2026-07-08T00:00:00Z' },
      ]);

      const discoverSuggestionsHelper = async (opts) => {
        return growthEngine.discoverSuggestions(opts);
      };

      const result = await discoverSuggestionsHelper({
        inspirationUserIds: [1],
        authUserId: 'user-cuid',
        authSoundCloudId: 50,
        accessToken: 'token',
        refreshToken: 'refresh',
        strategy: 'both',
        limit: 5,
      });

      expect(result.suggestions.length).toBe(2);
      expect(result.suggestions[0].user.id).toBe(102); // higher ratio/score than 101
      expect(result.suggestions[0].suggestedTrack.id).toBe(201);
      expect(result.stats.candidatesScanned).toBe(3); // 101, 999, 102
      expect(result.stats.afterDedup).toBe(2); // 101, 102 (999 filtered)
    });

    const baseOpts = {
      authUserId: 'user-cuid',
      authSoundCloudId: 50,
      accessToken: 'token',
      refreshToken: 'refresh',
      strategy: 'followers',
      limit: 5,
    };

    test('caps each seed crawl at the sample max and threads the deadline', async () => {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getUserFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserTracks.mockResolvedValue([]);

      await growthEngine.discoverSuggestions({ ...baseOpts, inspirationUserIds: [1] });

      expect(mockSoundCloudClient.getUserFollowers).toHaveBeenCalledWith(
        1,
        'token',
        'refresh',
        200,
        expect.objectContaining({ maxItems: SEED_SAMPLE_MAX, deadlineAt: expect.any(Number) })
      );
    });

    test('uses preloaded auth lists and skips fetching them', async () => {
      mockSoundCloudClient.getUserFollowers.mockResolvedValue([
        { id: 101, username: 'fresh', followers_count: 100, followings_count: 200, track_count: 1 },
        { id: 999, username: 'followed', followers_count: 50, followings_count: 50, track_count: 2 },
        { id: 888, username: 'follows-you', followers_count: 50, followings_count: 50, track_count: 2 },
      ]);
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserTracks.mockResolvedValue([]);

      const result = await growthEngine.discoverSuggestions({
        ...baseOpts,
        inspirationUserIds: [1],
        authFollowingIds: [999],
        authFollowerIds: [888],
      });

      expect(mockSoundCloudClient.getFollowings).not.toHaveBeenCalled();
      expect(mockSoundCloudClient.getFollowers).not.toHaveBeenCalled();
      expect(result.suggestions.map((s) => s.user.id)).toEqual([101]);
    });

    test('merges overlapping seed networks deterministically under concurrent crawls', async () => {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getUserFollowers.mockImplementation((seedId) => Promise.resolve([
        { id: 101, username: 'shared', followers_count: 100, followings_count: 100, track_count: 2 },
        { id: 200 + seedId, username: `only-${seedId}`, followers_count: 10, followings_count: 10, track_count: 1 },
      ]));
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserTracks.mockResolvedValue([]);

      const result = await growthEngine.discoverSuggestions({
        ...baseOpts,
        inspirationUserIds: [1, 2, 3],
        limit: 10,
      });

      const shared = result.suggestions.find((s) => s.user.id === 101);
      expect(shared.signals.sharedInspirationCount).toBe(3);
      expect(result.stats.candidatesScanned).toBe(4); // 101 + one unique per seed
      expect(result.stats.afterDedup).toBe(4);
      expect(result.stats.partial).toBe(false);
    });

    test('returns partial empty results without throwing when the time budget is already spent', async () => {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);

      const result = await growthEngine.discoverSuggestions({
        ...baseOpts,
        inspirationUserIds: [1, 2],
        timeBudgetMs: 0,
      });

      expect(result.suggestions).toEqual([]);
      expect(result.stats.partial).toBe(true);
      expect(result.stats.perSeed.every((s) => s.skipped)).toBe(true);
      expect(mockSoundCloudClient.getUserFollowers).not.toHaveBeenCalled();
    });

    test('skips candidate track lookups when the budget runs out mid-scan', async () => {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      const clock = useFakeClock();
      mockSoundCloudClient.getUserFollowers.mockImplementation(async () => {
        clock.setNow(clock.T + 50); // the budget is gone as the crawl returns
        return [{ id: 101, username: 'late', followers_count: 100, followings_count: 100, track_count: 2 }];
      });
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserTracks.mockResolvedValue([]);

      let result;
      try {
        result = await growthEngine.discoverSuggestions({
          ...baseOpts,
          inspirationUserIds: [1],
          timeBudgetMs: 50,
        });
      } finally {
        clock.restore();
      }

      expect(result.suggestions).toHaveLength(1);
      expect(result.suggestions[0].suggestedTrack).toBeNull();
      // Only the seed-genre lookup ran; the candidate lookup was skipped
      expect(mockSoundCloudClient.getUserTracks).toHaveBeenCalledTimes(1);
      expect(result.stats.partial).toBe(true);
    });

    test('flags sampledFollowers when a seed crawl hits the cap', async () => {
      const capped = Array.from({ length: SEED_SAMPLE_MAX }, (_, i) => ({
        id: 1000 + i,
        username: `u${i}`,
        followers_count: 10,
        followings_count: 10,
        track_count: 1,
      }));
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getUserFollowers.mockResolvedValue(capped);
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserTracks.mockResolvedValue([]);

      const result = await growthEngine.discoverSuggestions({ ...baseOpts, inspirationUserIds: [1] });

      expect(result.stats.sampledFollowers).toBe(true);
      expect(result.stats.perSeed[0]).toMatchObject({
        id: 1,
        followersFetched: SEED_SAMPLE_MAX,
        sampled: true,
        skipped: false,
      });
    });
  });

  describe('genre focus', () => {
    const focusOpts = {
      authUserId: 'user-cuid',
      authSoundCloudId: 50,
      accessToken: 'token',
      refreshToken: 'refresh',
      strategy: 'followers',
      limit: 5,
      inspirationUserIds: [1],
    };

    // 200 candidates, ids 1001..1200; those in `houseIds` have house tracks.
    function setup({ houseIds = new Set(), count = 200, trackFor } = {}) {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserFollowers.mockResolvedValue(
        Array.from({ length: count }, (_, i) => ({
          id: 1001 + i,
          username: `u${i}`,
          // descending followers keep the genre-neutral first pass order stable
          followers_count: 1000 - i,
          followings_count: 100,
          track_count: 3,
        }))
      );
      mockSoundCloudClient.getUserTracks.mockImplementation(async (id) => {
        if (id === 1) return [{ id: 1, title: 'seed', genre: 'House', tag_list: '' }];
        if (trackFor) return trackFor(id);
        const isHouse = houseIds.has(id);
        return [{
          id: id * 10,
          title: `t${id}`,
          genre: isHouse ? 'Deep House' : 'Country',
          tag_list: isHouse ? '"deep house" groove' : 'twang',
          likes_count: 5,
        }];
      });
    }

    test('a focus widens the track lookup to 150 and keeps only matches', async () => {
      // matches sit well beyond the first `limit` (5) candidates
      const houseIds = new Set([1100, 1120, 1140]);
      setup({ houseIds });

      const result = await growthEngine.discoverSuggestions({ ...focusOpts, genre: 'house' });

      // 1 seed lookup + 150 candidate lookups
      expect(mockSoundCloudClient.getUserTracks).toHaveBeenCalledTimes(151);
      expect(result.suggestions.map((s) => s.user.id).sort()).toEqual([1100, 1120, 1140]);
      expect(result.stats).toMatchObject({
        genreFocus: 'house',
        genreChecked: 150,
        genreMatched: 3,
        genreUnknown: 0,
      });
      for (const s of result.suggestions) {
        expect(s.genres).toEqual(expect.arrayContaining(['deep house']));
        expect(s.genres.length).toBeLessThanOrEqual(3);
      }
    });

    test('matches aliases and whole-word substrings, not partial words', async () => {
      setup({
        count: 4,
        trackFor: (id) => ({
          1001: [{ id: 1, genre: 'DnB', tag_list: '' }],
          1002: [{ id: 2, genre: 'Drum & Bass', tag_list: '' }],
          1003: [{ id: 3, genre: 'Housewife anthems', tag_list: 'housewives' }],
          1004: [{ id: 4, genre: 'Jazz', tag_list: '' }],
        }[id]),
      });

      const dnb = await growthEngine.discoverSuggestions({ ...focusOpts, genre: 'drum-and-bass' });
      expect(dnb.suggestions.map((s) => s.user.id).sort()).toEqual([1001, 1002]);

      const house = await growthEngine.discoverSuggestions({ ...focusOpts, genre: 'house' });
      expect(house.suggestions).toEqual([]);
      expect(house.stats.genreMatched).toBe(0);
    });

    test('candidates whose genre is unknown past the deadline are excluded and counted', async () => {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      const clock = useFakeClock();
      mockSoundCloudClient.getUserFollowers.mockImplementation(async () => {
        clock.setNow(clock.T + 50); // the budget is gone as the crawl returns
        return [
          { id: 1001, username: 'a', followers_count: 100, followings_count: 100, track_count: 2 },
          { id: 1002, username: 'b', followers_count: 90, followings_count: 100, track_count: 2 },
        ];
      });
      mockSoundCloudClient.getUserTracks.mockResolvedValue([
        { id: 5, genre: 'House', tag_list: '' },
      ]);

      let result;
      try {
        result = await growthEngine.discoverSuggestions({
          ...focusOpts,
          genre: 'house',
          timeBudgetMs: 50,
        });
      } finally {
        clock.restore();
      }

      expect(result.suggestions).toEqual([]);
      expect(result.stats).toMatchObject({
        genreFocus: 'house',
        genreChecked: 0,
        genreMatched: 0,
        genreUnknown: 0,
        genreSkipped: 2,
      });
    });

    function thirtyFollowers() {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserFollowers.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => ({
          id: 1001 + i, username: `u${i}`, followers_count: 500 - i, followings_count: 50, track_count: 3,
        }))
      );
    }

    test('a deadline mid-lookup splits candidates into checked, unknown and skipped; the crawl is not partial', async () => {
      thirtyFollowers();
      const clock = useFakeClock();
      let candidateCalls = 0;
      mockSoundCloudClient.getUserTracks.mockImplementation(async (id) => {
        if (id === 1) return [{ id: 1, genre: 'House', tag_list: '' }];
        candidateCalls += 1;
        // the 10th lookup starts in time and finishes after the deadline
        if (candidateCalls === 10) clock.setNow(clock.T + 10_000);
        // even ids carry house tracks, odd ids come back with nothing
        return id % 2 === 0 ? [{ id: id * 10, genre: 'House', tag_list: '' }] : [];
      });

      let result;
      try {
        result = await growthEngine.discoverSuggestions({
          ...focusOpts, genre: 'house', limit: 50, timeBudgetMs: 5_000,
        });
      } finally {
        clock.restore();
      }
      const st = result.stats;

      expect(st.genreChecked).toBe(10);
      expect(st.genreSkipped).toBe(20);
      expect(st.genreChecked + st.genreSkipped).toBe(30);
      expect(st.genreChecked).toBe(st.genreMatched + st.genreUnknown);
      expect(result.suggestions).toHaveLength(st.genreMatched);
      // lookups finishing late are not a cut-short crawl
      expect(st.partial).toBe(true);
      expect(st.crawlPartial).toBe(false);
    });

    test('a crawl cut short by the deadline reports crawlPartial', async () => {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      mockSoundCloudClient.getRelatedArtists.mockResolvedValue([]);
      mockSoundCloudClient.getUserTracks.mockResolvedValue([]);
      const clock = useFakeClock();
      mockSoundCloudClient.getUserFollowers.mockImplementation(async () => {
        clock.setNow(clock.T + 10_000); // pagination ran past the deadline
        return [{ id: 1001, username: 'a', followers_count: 100, followings_count: 100, track_count: 2 }];
      });

      let result;
      try {
        result = await growthEngine.discoverSuggestions({
          ...focusOpts, genre: 'house', timeBudgetMs: 5_000,
        });
      } finally {
        clock.restore();
      }

      expect(result.stats.crawlPartial).toBe(true);
      expect(result.stats.partial).toBe(true);
    });

    test('without a focus, a deadline during lookups reports lookupsSkipped and a whole crawl', async () => {
      thirtyFollowers();
      const clock = useFakeClock();
      let candidateCalls = 0;
      mockSoundCloudClient.getUserTracks.mockImplementation(async (id) => {
        if (id === 1) return [{ id: 1, genre: 'House', tag_list: '' }];
        candidateCalls += 1;
        if (candidateCalls === 2) clock.setNow(clock.T + 10_000);
        // the two lookups that ran return a track with a genre; the rest never run
        return [{ id: id * 10, title: `t${id}`, genre: 'Techno', tag_list: '' }];
      });

      let result;
      try {
        // limit 5: five lookups start; the deadline passes during the 2nd, so three skip
        result = await growthEngine.discoverSuggestions({ ...focusOpts, timeBudgetMs: 5_000 });
      } finally {
        clock.restore();
      }

      expect(result.stats.genreFocus).toBeNull();
      expect(result.stats.genreSkipped).toBeNull();
      expect(result.stats.lookupsSkipped).toBe(3);
      expect(result.suggestions).toHaveLength(5);
      const unscored = result.suggestions.filter((s) => s.suggestedTrack === null && s.genres.length === 0);
      expect(unscored).toHaveLength(3);
      expect(result.stats.crawlPartial).toBe(false);
      expect(result.stats.partial).toBe(true);
    });

    test('a seed skipped for time reports crawlPartial', async () => {
      mockSoundCloudClient.getFollowings.mockResolvedValue([]);
      mockSoundCloudClient.getFollowers.mockResolvedValue([]);
      const result = await growthEngine.discoverSuggestions({
        ...focusOpts, inspirationUserIds: [1], timeBudgetMs: 0,
      });
      expect(result.stats.crawlPartial).toBe(true);
    });

    test('more matches than limit: re-sorted by post-lookup score, then capped', async () => {
      // 1020 is last in the genre-neutral first pass, but is the only candidate
      // whose genres are purely the seed's ("house"), so its affinity is highest.
      setup({
        count: 20,
        trackFor: (id) => (id === 1020
          ? [{ id: id * 10, genre: 'House', tag_list: '' }]
          : [{ id: id * 10, genre: 'Deep House', tag_list: 'house' }]),
      });

      const result = await growthEngine.discoverSuggestions({ ...focusOpts, genre: 'house', limit: 3 });

      expect(result.suggestions).toHaveLength(3);
      expect(result.stats.genreMatched).toBe(20);
      expect(result.stats.suggestionsReturned).toBe(3);
      const scores = result.suggestions.map((s) => s.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
      expect(result.suggestions[0].user.id).toBe(1020);
      expect(result.suggestions[0].score).toBeGreaterThan(result.suggestions[1].score);
    });

    test('the token that matched leads the card genres', async () => {
      setup({
        count: 1,
        trackFor: () => [
          { id: 1, genre: 'Groove', tag_list: 'chill vibes' },
          { id: 2, genre: 'Groove', tag_list: 'deephouse' },
        ],
      });
      const result = await growthEngine.discoverSuggestions({ ...focusOpts, genre: 'house' });
      expect(result.suggestions[0].genres[0]).toBe('deephouse');
      expect(result.suggestions[0].genres).toHaveLength(3);
    });

    test('failed and empty lookups count as unknown, not as matches', async () => {
      setup({
        count: 3,
        trackFor: (id) => {
          if (id === 1001) throw new Error('boom');
          if (id === 1002) return [];
          return [{ id: 3, genre: 'House', tag_list: '' }];
        },
      });

      const result = await growthEngine.discoverSuggestions({ ...focusOpts, genre: 'house' });

      expect(result.suggestions.map((s) => s.user.id)).toEqual([1003]);
      expect(result.stats).toMatchObject({ genreChecked: 3, genreMatched: 1, genreUnknown: 2 });
    });

    test('without a focus the lookup count is unchanged and stats stay unfocused', async () => {
      setup({});

      const result = await growthEngine.discoverSuggestions({ ...focusOpts });

      // 1 seed lookup + `limit` (5) candidate lookups, exactly as before
      expect(mockSoundCloudClient.getUserTracks).toHaveBeenCalledTimes(6);
      expect(result.suggestions).toHaveLength(5);
      expect(result.stats).toMatchObject({
        genreFocus: null,
        genreChecked: null,
        genreMatched: null,
        genreUnknown: null,
        genreSkipped: null,
      });
      const scores = result.suggestions.map((s) => s.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
      expect(result.suggestions[0].genres).toEqual(expect.any(Array));
    });
  });
});

describe('startEngagementJob onSettled', () => {
  // The route invalidates the followings/likes caches when the job SETTLES,
  // not only when it starts. Invalidating only at start certified a crawl
  // that ran mid-job as authoritative and persisted it to the durable tier as
  // a 'complete' snapshot of a half-finished batch.
  const flush = () => new Promise((r) => setImmediate(r));
  const options = (userId, extra = {}) => ({
    prisma: {}, userId, accessToken: 'a', refreshToken: 'r',
    targets: [{ userId: 1 }], likeTracks: false, sessionLabel: 's',
    inspirationIds: [], inspirationNames: [], ...extra,
  });
  // A stand-in for GrowthEngine#runEngagementBatch that reaches the same
  // terminal states the real one does, one tick later.
  const fakeEngine = () => ({
    runEngagementBatch: jest.fn(async (job) => {
      await flush();
      job.status = job.cancelRequested ? 'cancelled' : 'complete';
      job.finishedAt = Date.now();
    }),
  });

  test('fires once, with the job, on completion', async () => {
    const onSettled = jest.fn();
    const job = startEngagementJob(fakeEngine(), options('settle-complete', { onSettled }));
    expect(onSettled).not.toHaveBeenCalled();             // not at start
    await flush(); await flush();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(job);
    expect(job.status).toBe('complete');
  });

  test('fires once on cancel', async () => {
    const onSettled = jest.fn();
    const job = startEngagementJob(fakeEngine(), options('settle-cancel', { onSettled }));
    expect(cancelEngagementJob('settle-cancel')).toBe(true);
    await flush(); await flush();
    expect(job.status).toBe('cancelled');
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  test('fires once when the batch crashes', async () => {
    const onSettled = jest.fn();
    const engine = { runEngagementBatch: jest.fn(async () => { throw new Error('boom'); }) };
    const job = startEngagementJob(engine, options('settle-crash', { onSettled }));
    await flush(); await flush();
    expect(job.status).toBe('error');
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  test('a throwing onSettled neither crashes the job nor changes its status', async () => {
    const onSettled = jest.fn(() => { throw new Error('cache down'); });
    const job = startEngagementJob(fakeEngine(), options('settle-throws', { onSettled }));
    await flush(); await flush();
    expect(job.status).toBe('complete');
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  test('is optional', async () => {
    const job = startEngagementJob(fakeEngine(), options('settle-none'));
    await flush(); await flush();
    expect(job.status).toBe('complete');
  });
});
