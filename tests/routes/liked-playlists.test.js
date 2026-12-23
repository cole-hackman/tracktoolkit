import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';

const paginate = jest.fn();

jest.unstable_mockModule('../../server/lib/prisma.js', () => ({ default: {} }));
jest.unstable_mockModule('../../server/lib/soundcloud-client.js', () => ({
  soundcloudClient: { paginate },
  fetchWithTimeout: jest.fn(async () => ({ ok: false, status: 503 })),
}));
jest.unstable_mockModule('../../server/middleware/auth.js', () => ({
  authenticateUser: (req, res, next) => {
    req.user = { id: 'user-a', soundcloudId: 111 };
    req.accessToken = 'at';
    req.refreshToken = 'rt';
    next();
  },
}));

const { default: apiRoutes } = await import('../../server/routes/api.js');
const { requestCache } = await import('../../server/lib/request-cache.js');

const app = express();
app.use(express.json());
app.use('/api', apiRoutes);

beforeEach(() => {
  requestCache.invalidateUser('user-a');
  paginate.mockReset();
});

afterAll(() => { process.env.NODE_ENV = originalNodeEnv; });

describe('GET /api/likes/playlists', () => {
  test('crawls /me/likes/playlists without embedded tracks', async () => {
    paginate.mockResolvedValue([]);
    const res = await request(app).get('/api/likes/playlists');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ collection: [], total: 0, truncated: false });
    expect(paginate).toHaveBeenCalledWith(
      '/me/likes/playlists', 'at', 'rt', 200, { extraParams: { show_tracks: 'false' } },
    );
  });

  test('returns the playlist row shape: numeric id, coverUrl, owner kept', async () => {
    paginate.mockResolvedValue([
      { id: '42', title: 'Theirs', artwork_url: null, user: { username: 'dj', avatar_url: 'https://cdn/a.jpg' } },
      // A like wrapper, in case SoundCloud answers with one.
      { created_at: '2026/01/01', playlist: { id: 7, title: 'Wrapped', artwork_url: 'https://cdn/art.jpg', user: {} } },
      { id: null },
    ]);
    const { body } = await request(app).get('/api/likes/playlists');
    expect(body.total).toBe(2);
    expect(body.collection[0]).toMatchObject({ id: 42, title: 'Theirs', coverUrl: 'https://cdn/a.jpg', user: { username: 'dj' } });
    expect(body.collection[1]).toMatchObject({ id: 7, title: 'Wrapped', coverUrl: 'https://cdn/art.jpg' });
  });

  test('a second request inside the TTL does not re-crawl', async () => {
    paginate.mockResolvedValue([{ id: 1, user: {} }]);
    await request(app).get('/api/likes/playlists');
    await request(app).get('/api/likes/playlists');
    expect(paginate).toHaveBeenCalledTimes(1);
  });

  test('a truncated crawl is reported as truncated and not cached', async () => {
    const partial = [{ id: 1, user: {} }];
    Object.defineProperty(partial, 'truncated', { value: true });
    paginate.mockResolvedValue(partial);
    const first = await request(app).get('/api/likes/playlists');
    expect(first.body.truncated).toBe(true);
    await request(app).get('/api/likes/playlists');
    expect(paginate).toHaveBeenCalledTimes(2);
  });

  test('a SoundCloud failure answers a fixed 500', async () => {
    paginate.mockRejectedValue(new Error('secret upstream text'));
    const res = await request(app).get('/api/likes/playlists');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to get liked playlists' });
  });
});
