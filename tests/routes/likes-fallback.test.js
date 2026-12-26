import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development'; // disables rate limiters

const paginate = jest.fn();

jest.unstable_mockModule('../../server/lib/prisma.js', () => ({ default: {} }));
jest.unstable_mockModule('../../server/lib/soundcloud-client.js', () => ({
  soundcloudClient: { paginate },
  fetchWithTimeout: jest.fn(),
}));
jest.unstable_mockModule('../../server/lib/snapshot-cache.js', () => ({
  readSnapshot: jest.fn().mockResolvedValue(null),
  writeSnapshot: jest.fn().mockResolvedValue({ pages: 1, items: 1 }),
  invalidateSnapshot: jest.fn().mockResolvedValue({ count: 0 }),
  dropSnapshots: jest.fn(),
  SNAPSHOT_RESOURCES: ['likes', 'playlists', 'followings', 'followers', 'reposts'],
}));
jest.unstable_mockModule('../../server/middleware/auth.js', () => ({
  authenticateUser: (req, res, next) => {
    Object.assign(req, { user: { id: 'user-a', soundcloudId: 111 }, accessToken: 'at', refreshToken: 'rt' });
    next();
  },
}));

const { default: apiRoutes } = await import('../../server/routes/api.js');
const { requestCache } = await import('../../server/lib/request-cache.js');

const app = express();
app.use('/api', apiRoutes);

beforeEach(() => {
  requestCache.invalidateUser('user-a');
  paginate.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { process.env.NODE_ENV = originalNodeEnv; });

const failure = (status) => Object.assign(new Error(`API request failed: ${status}`), { status });

test('a rate-limited likes crawl is not repeated on the favorites path', async () => {
  paginate.mockRejectedValue(failure(429));
  const res = await request(app).get('/api/likes');
  expect(res.status).toBe(500);
  expect(paginate).toHaveBeenCalledTimes(1);
});

test('any other failure still falls back to favorites', async () => {
  paginate.mockRejectedValueOnce(failure(404)).mockResolvedValueOnce([{ id: 7 }]);
  const res = await request(app).get('/api/likes');
  expect(res.body.collection).toEqual([{ id: 7 }]);
  expect(paginate.mock.calls.map(([path]) => path)).toEqual(['/me/likes/tracks', '/me/favorites']);
});
