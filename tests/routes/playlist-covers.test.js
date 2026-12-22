import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';

const getAllPlaylists = jest.fn();
const getPlaylistFirstTracks = jest.fn();
const getPlaylistWithTracks = jest.fn();

jest.unstable_mockModule('../../server/lib/prisma.js', () => ({ default: {} }));
jest.unstable_mockModule('../../server/lib/soundcloud-client.js', () => ({
  soundcloudClient: { getAllPlaylists, getPlaylistFirstTracks, getPlaylistWithTracks },
  fetchWithTimeout: jest.fn(async () => ({ ok: false, status: 503 })),
}));
jest.unstable_mockModule('../../server/lib/analytics.js', () => ({
  logOperation: jest.fn(),
  startOperationTimer: () => () => 42,
  extractClientInfo: () => ({}),
  getAnalyticsWriteHealth: () => ({ status: 'ok' }),
  instrumentRead: () => function instrumentedRead(req, res, next) { next(); },
}));
jest.unstable_mockModule('../../server/lib/catalog.js', () => ({
  harvestTracks: jest.fn(),
  harvestPlaylists: jest.fn(),
}));
jest.unstable_mockModule('../../server/lib/enrichment.js', () => ({ piggybackEnrichment: jest.fn() }));
jest.unstable_mockModule('../../server/lib/snapshot-cache.js', () => ({
  readSnapshot: jest.fn().mockResolvedValue(null),
  writeSnapshot: jest.fn().mockResolvedValue({ pages: 1, items: 1 }),
  invalidateSnapshot: jest.fn().mockResolvedValue({ count: 0 }),
  dropSnapshots: jest.fn(),
  SNAPSHOT_RESOURCES: ['likes', 'playlists', 'followings', 'followers', 'reposts'],
}));

let userId = 'user-a';
jest.unstable_mockModule('../../server/middleware/auth.js', () => ({
  authenticateUser: function authenticateUser(req, res, next) {
    req.user = { id: userId, soundcloudId: 111 };
    req.accessToken = 'at';
    req.refreshToken = 'rt';
    next();
  },
}));

const { default: apiRoutes } = await import('../../server/routes/api.js');
const { playlistCoversLimiter } = await import('../../server/middleware/rateLimiter.js');
const { coverTilesFromTracks, parseCoverIds, PLAYLIST_COVERS_MAX_IDS } = await import('../../server/lib/playlist-covers.js');
const { requestCache } = await import('../../server/lib/request-cache.js');
const { invalidatePlaylistState } = await import('../../server/lib/social-cache.js');

const app = express();
app.use(express.json());
app.use('/api', apiRoutes);

afterAll(() => { process.env.NODE_ENV = ORIGINAL_NODE_ENV; });

let run = 0;
beforeEach(() => {
  for (const fn of [getAllPlaylists, getPlaylistFirstTracks, getPlaylistWithTracks]) fn.mockReset();
  // A fresh user per test, so neither the playlist list nor a cover is
  // served from an earlier test's cache.
  run += 1;
  userId = `user-${run}`;
});

const art = (n) => `https://i1.sndcdn.com/artworks-${n}-large.jpg`;
const track = (n, extra = {}) => ({ id: n, artwork_url: art(n), user: { avatar_url: `https://i1.sndcdn.com/avatars-${n}-large.jpg` }, ...extra });
const playlist = (id, extra = {}) => ({ id, title: `P${id}`, track_count: 10, artwork_url: null, user: { avatar_url: 'https://i1.sndcdn.com/avatars-me-large.jpg' }, ...extra });

describe('parseCoverIds', () => {
  test('accepts whole positive ids and drops repeats', () => {
    expect(parseCoverIds('1,22,333')).toEqual([1, 22, 333]);
    expect(parseCoverIds('5,5,6')).toEqual([5, 6]);
  });

  test.each([
    [''], ['0'], ['-1'], ['1.5'], ['01'], ['1,'], [',1'], ['1, 2'], ['abc'],
    ['2/../../me/followings/777'], ['1e3'], ['99999999999999999999'],
  ])('refuses %p', (raw) => {
    expect(parseCoverIds(raw)).toBeNull();
  });

  test('refuses anything that is not one string, and too many ids', () => {
    expect(parseCoverIds(['1', '2'])).toBeNull();
    expect(parseCoverIds(undefined)).toBeNull();
    expect(parseCoverIds(7)).toBeNull();
    const many = Array.from({ length: PLAYLIST_COVERS_MAX_IDS + 1 }, (_, i) => i + 1).join(',');
    expect(parseCoverIds(many)).toBeNull();
  });
});

describe('coverTilesFromTracks', () => {
  test('takes the first four, in order', () => {
    expect(coverTilesFromTracks([1, 2, 3, 4, 5].map((n) => track(n)))).toEqual([art(1), art(2), art(3), art(4)]);
  });

  test('a track with no artwork uses its uploader avatar; one with neither is skipped', () => {
    const tiles = coverTilesFromTracks([
      track(1, { artwork_url: null }),
      { id: 2, artwork_url: null, user: {} },
      track(3),
    ]);
    expect(tiles).toEqual(['https://i1.sndcdn.com/avatars-1-large.jpg', art(3)]);
  });

  test('only https urls, and a non-list is no tiles', () => {
    expect(coverTilesFromTracks([{ artwork_url: 'javascript:alert(1)' }, { artwork_url: 'http://x/y.jpg' }])).toEqual([]);
    expect(coverTilesFromTracks(null)).toEqual([]);
  });
});

describe('GET /api/playlists/covers', () => {
  test('answers tiles only for the caller\'s own playlists that have no artwork', async () => {
    getAllPlaylists.mockResolvedValueOnce([playlist(1), playlist(2, { artwork_url: art('own') }), playlist(3)]);
    getPlaylistFirstTracks.mockImplementation(async (_a, _r, id) => [track(id * 10), track(id * 10 + 1)]);

    const res = await request(app).get('/api/playlists/covers?ids=1,2,3,999').expect(200);

    expect(res.body).toEqual({ covers: { 1: [art(10), art(11)], 3: [art(30), art(31)] }, failed: [], rateLimited: false });
    // 2 has its own artwork and 999 is not the caller's: neither is read.
    expect(getPlaylistFirstTracks.mock.calls.map((c) => c[2]).sort()).toEqual([1, 3]);
    expect(getPlaylistFirstTracks.mock.calls[0][3]).toBe(4);
    // Never the whole track list.
    expect(getPlaylistWithTracks).not.toHaveBeenCalled();
  });

  test('a second request for the same playlist is served from the cache', async () => {
    getAllPlaylists.mockResolvedValueOnce([playlist(1)]);
    getPlaylistFirstTracks.mockResolvedValue([track(1)]);

    await request(app).get('/api/playlists/covers?ids=1').expect(200);
    const again = await request(app).get('/api/playlists/covers?ids=1').expect(200);

    expect(again.body.covers).toEqual({ 1: [art(1)] });
    expect(getPlaylistFirstTracks).toHaveBeenCalledTimes(1);
  });

  test('a playlist whose read fails is named in failed, the rest still answer, and the failure is not cached', async () => {
    getAllPlaylists.mockResolvedValueOnce([playlist(1), playlist(2)]);
    getPlaylistFirstTracks.mockImplementation(async (_a, _r, id) => {
      if (id === 1) throw Object.assign(new Error('API request failed: 500'), { status: 500 });
      return [track(2)];
    });

    const res = await request(app).get('/api/playlists/covers?ids=1,2').expect(200);
    expect(res.body).toEqual({ covers: { 2: [art(2)] }, failed: [1], rateLimited: false });

    getPlaylistFirstTracks.mockImplementation(async () => [track(7)]);
    const retry = await request(app).get('/api/playlists/covers?ids=1').expect(200);
    expect(retry.body.covers).toEqual({ 1: [art(7)] });
  });

  test('the first 429 stops the remaining reads instead of waiting it out', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => i + 1);
    getAllPlaylists.mockResolvedValueOnce(ids.map((id) => playlist(id)));
    getPlaylistFirstTracks.mockImplementation(async () => {
      throw Object.assign(new Error('API request failed: 429'), { status: 429 });
    });

    const res = await request(app).get(`/api/playlists/covers?ids=${ids.join(',')}`).expect(200);

    expect(res.body.rateLimited).toBe(true);
    expect(res.body.covers).toEqual({});
    expect(res.body.failed.sort((a, b) => a - b)).toEqual(ids);
    // Only the reads already in flight (SC_READ_CONCURRENCY) were made.
    expect(getPlaylistFirstTracks.mock.calls.length).toBeLessThanOrEqual(5);
  });

  test('covers are one cache entry per user, and a playlist change clears them', async () => {
    const before = requestCache.size();
    getAllPlaylists.mockResolvedValue([playlist(1), playlist(2), playlist(3)]);
    getPlaylistFirstTracks.mockImplementation(async (_a, _r, id) => [track(id)]);

    await request(app).get('/api/playlists/covers?ids=1,2,3').expect(200);
    // The playlist list and the covers: two entries, however many playlists.
    expect(requestCache.size() - before).toBe(2);
    expect(getPlaylistFirstTracks).toHaveBeenCalledTimes(3);

    invalidatePlaylistState(userId);
    await request(app).get('/api/playlists/covers?ids=1').expect(200);
    expect(getPlaylistFirstTracks).toHaveBeenCalledTimes(4);
  });

  test('another user never gets this user\'s cached covers', async () => {
    getAllPlaylists.mockResolvedValue([playlist(1)]);
    getPlaylistFirstTracks.mockResolvedValueOnce([track(1)]).mockResolvedValueOnce([track(2)]);

    const mine = await request(app).get('/api/playlists/covers?ids=1').expect(200);
    userId = `${userId}-other`;
    const theirs = await request(app).get('/api/playlists/covers?ids=1').expect(200);

    expect(mine.body.covers).toEqual({ 1: [art(1)] });
    expect(theirs.body.covers).toEqual({ 1: [art(2)] });
  });

  test.each([
    ['/api/playlists/covers'],
    ['/api/playlists/covers?ids='],
    ['/api/playlists/covers?ids=abc'],
    ['/api/playlists/covers?ids=1&ids=2'],
    ['/api/playlists/covers?ids=2/../../me'],
    [`/api/playlists/covers?ids=${Array.from({ length: 21 }, (_, i) => i + 1).join(',')}`],
  ])('refuses %s with 400 before any SoundCloud call', async (url) => {
    await request(app).get(url).expect(400);
    expect(getAllPlaylists).not.toHaveBeenCalled();
    expect(getPlaylistFirstTracks).not.toHaveBeenCalled();
  });

  test('a failed playlist list is a fixed 500', async () => {
    getAllPlaylists.mockRejectedValueOnce(new Error('connect ECONNREFUSED db.internal:5432 password=hunter2'));
    const res = await request(app).get('/api/playlists/covers?ids=1').expect(500);
    expect(res.body).toEqual({ error: 'Failed to load playlist covers' });
  });

  test('is registered ahead of /playlists/:id, with the validator before the per-user limiter', () => {
    const paths = apiRoutes.stack.filter((l) => l.route).map((l) => l.route.path);
    expect(paths.indexOf('/playlists/covers')).toBeGreaterThan(-1);
    expect(paths.indexOf('/playlists/covers')).toBeLessThan(paths.indexOf('/playlists/:id'));

    const layer = apiRoutes.stack.find((l) => l.route?.path === '/playlists/covers');
    const handles = layer.route.stack.map((s) => s.handle);
    const names = handles.map((h) => h.name);
    const limiterAt = handles.indexOf(playlistCoversLimiter);
    expect(names[0]).toBe('authenticateUser');
    expect(limiterAt).toBeGreaterThan(1);
    expect(limiterAt).toBe(handles.length - 2);
  });
});
