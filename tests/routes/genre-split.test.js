import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

// Split by genre: POST /api/genres/classify (group tracks by their genre and
// tag text) and POST /api/playlists/split (one new private playlist per
// group). The invariants that matter:
//  - both are admin-only, and the validator runs before the per-user limiter;
//  - the split only ever creates: no write to a playlist that existed before
//    the call, and no unlike;
//  - a track SoundCloud no longer serves is reported, not silently dropped;
//  - a failed group does not stop the later ones, the rate limit does.

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_ADMIN_IDS = process.env.ADMIN_IDS;
process.env.NODE_ENV = 'development'; // pass-through limiters
process.env.ADMIN_IDS = '111';

const getTracksByIds = jest.fn();
const createPlaylist = jest.fn();
const addTracksToPlaylist = jest.fn();
const getPlaylistWithTracks = jest.fn();
const unlikeTrack = jest.fn();
const deletePlaylist = jest.fn();
const logOperation = jest.fn();
const sleep = jest.fn(async () => {});

jest.unstable_mockModule('../../server/lib/prisma.js', () => ({ default: {} }));
jest.unstable_mockModule('../../server/lib/soundcloud-client.js', () => ({
  soundcloudClient: { getTracksByIds, createPlaylist, addTracksToPlaylist, getPlaylistWithTracks, unlikeTrack, deletePlaylist },
  fetchWithTimeout: jest.fn(async () => ({ ok: false, status: 503 })),
}));
const pacing = await import('../../server/lib/pacing.js');
jest.unstable_mockModule('../../server/lib/pacing.js', () => ({ ...pacing, sleep }));
jest.unstable_mockModule('../../server/lib/analytics.js', () => ({
  logOperation,
  startOperationTimer: () => () => 42,
  extractClientInfo: () => ({}),
  getAnalyticsWriteHealth: () => ({ status: 'ok' }),
  instrumentRead: () => function instrumentedRead(req, res, next) { next(); },
}));
jest.unstable_mockModule('../../server/lib/catalog.js', () => ({ harvestTracks: jest.fn(), harvestPlaylists: jest.fn() }));
jest.unstable_mockModule('../../server/lib/enrichment.js', () => ({ piggybackEnrichment: jest.fn() }));
jest.unstable_mockModule('../../server/lib/snapshot-cache.js', () => ({
  readSnapshot: jest.fn().mockResolvedValue(null),
  writeSnapshot: jest.fn().mockResolvedValue({ pages: 1, items: 1 }),
  invalidateSnapshot: jest.fn().mockResolvedValue({ count: 0 }),
  dropSnapshots: jest.fn(),
  SNAPSHOT_RESOURCES: ['likes', 'playlists', 'followings', 'followers', 'reposts'],
}));
jest.unstable_mockModule('../../server/middleware/auth.js', () => ({
  authenticateUser: function authenticateUser(req, res, next) {
    req.user = { id: 'user-a', soundcloudId: 111 };
    req.accessToken = 'at';
    req.refreshToken = 'rt';
    next();
  },
}));

const { default: apiRoutes } = await import('../../server/routes/api.js');
const { genreClassifyLimiter, genreSplitLimiter } = await import('../../server/middleware/rateLimiter.js');

const app = express();
app.use(express.json()); // prod's only body parser, with its default 100 kB limit
app.use(express.urlencoded({ extended: false })); // NOT in prod — here only to prove a form post still fails
app.use('/api', apiRoutes);

afterAll(() => {
  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  if (ORIGINAL_ADMIN_IDS === undefined) delete process.env.ADMIN_IDS;
  else process.env.ADMIN_IDS = ORIGINAL_ADMIN_IDS;
});

let nextPlaylistId = 900;
beforeEach(() => {
  for (const fn of [getTracksByIds, createPlaylist, addTracksToPlaylist, getPlaylistWithTracks, unlikeTrack, deletePlaylist, logOperation, sleep]) fn.mockReset();
  sleep.mockResolvedValue(undefined);
  nextPlaylistId = 900;
  getTracksByIds.mockImplementation(async (_at, _rt, ids) => ids.map((id) => ({ id, access: 'playable' })));
  createPlaylist.mockImplementation(async (_at, _rt, title) => {
    nextPlaylistId += 1;
    return { id: nextPlaylistId, permalink_url: `https://soundcloud.com/me/sets/${nextPlaylistId}`, title };
  });
  addTracksToPlaylist.mockResolvedValue({});
});

const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);
const scError = (status) => Object.assign(new Error(`SoundCloud ${status}`), { status });
const classify = (body) => request(app).post('/api/genres/classify').send(body);
const split = (body) => request(app).post('/api/playlists/split').send(body);

describe('middleware order', () => {
  test.each([
    ['/genres/classify', () => genreClassifyLimiter],
    ['/playlists/split', () => genreSplitLimiter],
  ])('%s: authenticateUser, adminAuth, then the validator before the per-user limiter', (path, limiter) => {
    const layer = apiRoutes.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
    expect(layer).toBeDefined();
    const handles = layer.route.stack.map((s) => s.handle);
    expect(handles[0].name).toBe('authenticateUser');
    expect(handles[1].name).toBe('adminAuth');
    const validatorEnd = handles.findIndex((h) => h.name === 'handleValidationErrors');
    const limiterAt = handles.indexOf(limiter());
    expect(validatorEnd).toBeGreaterThan(-1);
    expect(limiterAt).toBeGreaterThan(validatorEnd);
  });

  test('the split route marks its run start last, before the handler', () => {
    const layer = apiRoutes.stack.find((l) => l.route && l.route.path === '/playlists/split');
    const names = layer.route.stack.map((s) => s.handle.name);
    expect(names[names.length - 2]).toBe('runStart');
  });
});

describe('admin only', () => {
  test.each([
    ['classify', () => classify({ tracks: [{ id: 1, genre: 'House' }] })],
    ['split', () => split({ groups: [{ title: 'Likes · House', trackIds: [1] }] })],
  ])('%s refuses a signed-in user who is not an admin', async (_name, send) => {
    process.env.ADMIN_IDS = '999';
    try {
      const res = await send();
      expect(res.status).toBe(403);
      expect(getTracksByIds).not.toHaveBeenCalled();
      expect(createPlaylist).not.toHaveBeenCalled();
    } finally {
      process.env.ADMIN_IDS = '111';
    }
  });
});

describe('POST /api/genres/classify', () => {
  test('groups by genre, then tags, and returns labels', async () => {
    const res = await classify({
      tracks: [
        { id: 1, genre: 'Deep House', tag_list: 'techno' },
        { id: '2', genre: null, tag_list: 'summer "drum and bass"' },
        { id: 3, genre: 'Free Download' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { id: 1, slug: 'deep-house', family: 'house', via: 'genre' },
      { id: 2, slug: 'drum-and-bass', family: 'drum-and-bass', via: 'tag' },
      { id: 3, slug: null, family: null, via: null },
    ]);
    expect(res.body.labels.house).toBe('House');
    expect(getTracksByIds).not.toHaveBeenCalled();
  });

  test('a cross-site form post dies at the validator', async () => {
    const res = await request(app).post('/api/genres/classify').type('form').send('tracks[0][id]=1&tracks[0][genre]=House');
    expect(res.status).toBe(400);
  });

  test.each([
    ['no body', {}],
    ['tracks not an array', { tracks: { id: 1 } }],
    ['empty', { tracks: [] }],
    ['too many', { tracks: range(1, 2001).map((id) => ({ id })) }],
    ['a track that is not an object', { tracks: [[{ id: 1 }]] }],
    ['an id that is not a whole number', { tracks: [{ id: '1abc' }] }],
    ['an array for the genre', { tracks: [{ id: 1, genre: ['House'] }] }],
    ['an array for the tags', { tracks: [{ id: 1, tag_list: ['house'] }] }],
    ['a genre that is too long', { tracks: [{ id: 1, genre: 'x'.repeat(301) }] }],
    ['tags that are too long', { tracks: [{ id: 1, tag_list: 'x'.repeat(5001) }] }],
  ])('400 for %s', async (_name, body) => {
    const res = await classify(body);
    expect(res.status).toBe(400);
  });

  test('accepts the largest allowed call', async () => {
    const res = await classify({ tracks: range(1, 2000).map((id) => ({ id, genre: 'Techno' })) });
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(2000);
  });
});

describe('POST /api/playlists/split', () => {
  test('creates one private playlist per group, in order, and changes nothing else', async () => {
    const res = await split({
      source: 'likes',
      groups: [
        { title: 'Likes · House', trackIds: [1, 2, 3] },
        { title: 'Likes · Techno', trackIds: ['4', 5] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [
        {
          title: 'Likes · House', status: 'created', added: 3, missing: 0,
          playlists: [{ id: 901, title: 'Likes · House', permalink_url: 'https://soundcloud.com/me/sets/901', trackCount: 3 }],
        },
        {
          title: 'Likes · Techno', status: 'created', added: 2, missing: 0,
          playlists: [{ id: 902, title: 'Likes · Techno', permalink_url: 'https://soundcloud.com/me/sets/902', trackCount: 2 }],
        },
      ],
      rateLimited: false,
      stopped: false,
    });
    expect(createPlaylist.mock.calls.map((c) => c[2])).toEqual(['Likes · House', 'Likes · Techno']);
    expect(createPlaylist.mock.calls.map((c) => c[4])).toEqual([[1, 2, 3], [4, 5]]);
    for (const call of createPlaylist.mock.calls) expect(call[5]).toEqual({ sharing: 'private' });
    // Nothing that existed before is written, and nothing is unliked.
    expect(addTracksToPlaylist).not.toHaveBeenCalled();
    expect(getPlaylistWithTracks).not.toHaveBeenCalled();
    expect(unlikeTrack).not.toHaveBeenCalled();
    expect(deletePlaylist).not.toHaveBeenCalled();
  });

  test('paces between playlists only', async () => {
    await split({ groups: [{ title: 'A', trackIds: [1] }, { title: 'B', trackIds: [2] }, { title: 'C', trackIds: [3] }] });
    expect(sleep).toHaveBeenCalledTimes(2);
    for (const call of sleep.mock.calls) expect(call[0]).toBe(pacing.SC_PLAYLIST_PACING_MS);
  });

  test('a group past 500 tracks becomes numbered parts, each filled in 100-track steps', async () => {
    const res = await split({ groups: [{ title: 'Likes · House', trackIds: range(1, 620) }] });
    expect(res.body.results[0].playlists.map((p) => [p.title, p.trackCount])).toEqual([
      ['Likes · House (1/2)', 500],
      ['Likes · House (2/2)', 120],
    ]);
    expect(res.body.results[0].added).toBe(620);
    // Every later write goes to a playlist this call created.
    const createdIds = new Set([901, 902]);
    for (const call of addTracksToPlaylist.mock.calls) expect(createdIds.has(call[2])).toBe(true);
    // And each write is a longer prefix of the same list, never a shorter one.
    const toFirst = addTracksToPlaylist.mock.calls.filter((c) => c[2] === 901).map((c) => c[3].length);
    expect(toFirst).toEqual([200, 300, 400, 500]);
  });

  test('a track SoundCloud no longer serves is counted as missing, not written', async () => {
    getTracksByIds.mockImplementation(async (_at, _rt, ids) => ids
      .filter((id) => id !== 2)
      .map((id) => ({ id, access: id === 3 ? 'blocked' : 'playable' })));
    const res = await split({ groups: [{ title: 'A', trackIds: [1, 2, 3, 4] }, { title: 'B', trackIds: [2, 3] }] });
    expect(res.body.results[0]).toMatchObject({ status: 'created', added: 2, missing: 2 });
    expect(createPlaylist.mock.calls[0][4]).toEqual([1, 4]);
    expect(res.body.results[1]).toMatchObject({
      status: 'failed', added: 0, missing: 2, playlists: [],
      error: 'None of these tracks can be played on SoundCloud any more',
    });
    expect(createPlaylist).toHaveBeenCalledTimes(1);
  });

  test('a refused group is reported with a fixed phrase and the later groups still run', async () => {
    createPlaylist.mockImplementationOnce(async () => { throw Object.assign(scError(422), { message: 'secret host db.internal' }); });
    const res = await split({ groups: [{ title: 'A', trackIds: [1] }, { title: 'B', trackIds: [2] }] });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ status: 'failed', error: 'SoundCloud refused this playlist', playlists: [] });
    expect(res.body.results[1]).toMatchObject({ status: 'created', added: 1 });
    expect(res.body.stopped).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('db.internal');
  });

  test('the rate limit stops the run and the rest are not started', async () => {
    createPlaylist
      .mockImplementationOnce(async () => ({ id: 901, permalink_url: null }))
      .mockImplementationOnce(async () => { throw scError(429); });
    const res = await split({ groups: [{ title: 'A', trackIds: [1] }, { title: 'B', trackIds: [2] }, { title: 'C', trackIds: [3] }] });
    expect(res.status).toBe(200);
    expect(res.body.results.map((r) => r.status)).toEqual(['created', 'failed', 'not_started']);
    expect(res.body.results[1].error).toBe('SoundCloud rate limit reached — try again later');
    expect(res.body).toMatchObject({ rateLimited: true, stopped: true });
    expect(createPlaylist).toHaveBeenCalledTimes(2);
  });

  test('a playlist left half filled is listed as incomplete', async () => {
    addTracksToPlaylist.mockImplementationOnce(async () => { throw scError(503); });
    const res = await split({ groups: [{ title: 'A', trackIds: range(1, 150) }, { title: 'B', trackIds: [900] }] });
    expect(res.body.results[0]).toMatchObject({
      status: 'failed', added: 100,
      playlists: [{ id: 901, title: 'A', trackCount: 100, incomplete: true }],
    });
    expect(res.body.results[1].status).toBe('not_started');
    expect(res.body).toMatchObject({ rateLimited: false, stopped: true });
  });

  test('when the track read fails nothing is created', async () => {
    getTracksByIds.mockRejectedValue(scError(503));
    const res = await split({ groups: [{ title: 'A', trackIds: [1] }] });
    expect(res.status).toBe(502);
    expect(createPlaylist).not.toHaveBeenCalled();
    getTracksByIds.mockRejectedValue(new Error('connect ECONNREFUSED db.internal'));
    const other = await split({ groups: [{ title: 'A', trackIds: [1] }] });
    expect(other.status).toBe(500);
    expect(other.body).toEqual({ error: 'Failed to check the tracks. Nothing was created.' });
  });

  test('logs what was created, without titles or genre text', async () => {
    await split({ source: 'playlist', groups: [{ title: 'Secret Title', trackIds: [1, 2] }, { title: 'B', trackIds: [3] }] });
    expect(logOperation).toHaveBeenCalledTimes(1);
    const logged = logOperation.mock.calls[0][0];
    expect(logged).toMatchObject({
      action: 'split-by-genre', status: 'success', itemCount: 2, trackCount: 3,
      playlistIds: [901, 902], trackIds: [1, 2, 3],
      metadata: { source: 'playlist', groups: 2, created: 2, failed: 0, notStarted: 0, missing: 0 },
    });
    expect(JSON.stringify({ ...logged, req: undefined })).not.toContain('Secret Title');
  });

  test('titles are plain text: control characters go, an ampersand stays', async () => {
    await split({ groups: [{ title: '  R&B \u0007/ Soul ', trackIds: [1] }] });
    expect(createPlaylist.mock.calls[0][2]).toBe('R&B / Soul');
  });

  test('a repeated id inside one group is written once', async () => {
    await split({ groups: [{ title: 'A', trackIds: [1, '1', 2] }] });
    expect(createPlaylist.mock.calls[0][4]).toEqual([1, 2]);
  });

  test('a cross-site form post dies at the validator', async () => {
    const res = await request(app).post('/api/playlists/split').type('form').send('groups[0][title]=A&groups[0][trackIds][0]=1');
    expect(res.status).toBe(400);
    expect(createPlaylist).not.toHaveBeenCalled();
  });

  test.each([
    ['no body', {}],
    ['groups not an array', { groups: { title: 'A', trackIds: [1] } }],
    ['no groups', { groups: [] }],
    ['too many groups', { groups: range(1, 11).map((id) => ({ title: `G${id}`, trackIds: [id] })) }],
    ['a group that is an array', { groups: [[{ title: 'A', trackIds: [1] }]] }],
    ['an array for the title', { groups: [{ title: ['A'], trackIds: [1] }] }],
    ['an empty title', { groups: [{ title: ' \u0007 ', trackIds: [1] }] }],
    ['a title that is too long', { groups: [{ title: 'x'.repeat(101), trackIds: [1] }] }],
    ['no track ids', { groups: [{ title: 'A', trackIds: [] }] }],
    ['track ids not an array', { groups: [{ title: 'A', trackIds: '1' }] }],
    ['an id that is a path', { groups: [{ title: 'A', trackIds: ['2/../../me'] }] }],
    ['a nested id', { groups: [{ title: 'A', trackIds: [[1]] }] }],
    ['too many ids over all groups', { groups: [{ title: 'A', trackIds: range(1, 3000) }, { title: 'B', trackIds: range(3001, 2001) }] }],
    ['an unknown source', { source: 'followers', groups: [{ title: 'A', trackIds: [1] }] }],
    ['an array for the source', { source: ['likes'], groups: [{ title: 'A', trackIds: [1] }] }],
    ['a malformed run', { run: [{ id: 'x' }], groups: [{ title: 'A', trackIds: [1] }] }],
  ])('400 for %s', async (_name, body) => {
    const res = await split(body);
    expect(res.status).toBe(400);
    expect(getTracksByIds).not.toHaveBeenCalled();
    expect(createPlaylist).not.toHaveBeenCalled();
  });
});
