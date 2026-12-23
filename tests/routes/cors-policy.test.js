import express from 'express';
import request from 'supertest';
import { createCorsPolicy } from '../../server/middleware/cors-policy.js';

function appWith(env) {
  const app = express();
  app.use(createCorsPolicy(env));
  app.get('/api/x', (req, res) => res.json({ ok: true }));
  app.post('/api/x', (req, res) => res.json({ ok: true }));
  // Any error reaching here would be the old 500.
  app.use((err, req, res, next) => res.status(500).json({ error: 'unhandled' })); // eslint-disable-line no-unused-vars
  return app;
}

const app = appWith({ APP_URLS: 'https://tracktoolkit.com', CHROME_EXTENSION_IDS: 'abcdefghijklmnop' });

describe('CORS policy', () => {
  test('no Origin header passes, with no CORS headers', async () => {
    const res = await request(app).get('/api/x');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('the app origin is allowed with credentials', async () => {
    const res = await request(app).post('/api/x').set('Origin', 'https://tracktoolkit.com');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('https://tracktoolkit.com');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  test('an origin whose hostname is listed is allowed', async () => {
    const res = await request(app).get('/api/x').set('Origin', 'http://tracktoolkit.com');
    expect(res.status).toBe(200);
  });

  test('localhost is allowed', async () => {
    const res = await request(app).get('/api/x').set('Origin', 'http://localhost:3000');
    expect(res.status).toBe(200);
  });

  test('a listed extension is allowed and its origin echoed', async () => {
    const res = await request(app).get('/api/x').set('Origin', 'chrome-extension://abcdefghijklmnop');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('chrome-extension://abcdefghijklmnop');
  });

  test.each([
    ['GET', 'https://evil.example'],
    ['POST', 'https://evil.example'],
    ['GET', 'chrome-extension://someotherextension'],
    ['GET', 'null'],
    ['GET', 'https://tracktoolkit.com.evil.example'],
  ])('%s from %s is 403, not 500, and never reaches the route', async (method, origin) => {
    const res = await request(app)[method.toLowerCase()]('/api/x').set('Origin', origin);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Origin not allowed' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('a preflight from a foreign origin is 403', async () => {
    const res = await request(app).options('/api/x')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.status).toBe(403);
  });

  test('without APP_URLS, APP_URL and the two dev ports are the list', async () => {
    const fallback = appWith({ APP_URL: 'https://tracktoolkit.com' });
    expect((await request(fallback).get('/api/x').set('Origin', 'https://tracktoolkit.com')).status).toBe(200);
    expect((await request(fallback).get('/api/x').set('Origin', 'https://evil.example')).status).toBe(403);
  });
});
