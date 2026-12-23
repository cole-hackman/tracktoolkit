/**
 * The admin Catalog listings (server/lib/catalog-reads.js) answer through
 * faster query shapes than the plain SQL they replaced. This runs both on a
 * real Postgres and requires the same rows in the same order for every sort,
 * order, filter, period and page, including the pages where touched and
 * untouched tracks meet.
 *
 * The "plain" queries below are the ones the routes used before, kept here
 * as the oracle. Skipped unless TT_TEST_DATABASE_URL points at a THROWAWAY
 * database whose schema is in sync (`DATABASE_URL=… npx prisma db push`). It
 * deletes every row in operation_logs, tracks, playlists and users.
 */
import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { Prisma } from '@prisma/client';

const url = process.env.TT_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

if (url) {
  process.env.DATABASE_URL = url;
  process.env.ADMIN_IDS = '1';
}

BigInt.prototype.toJSON = function () { return this.toString(); };

jest.unstable_mockModule('../../server/middleware/auth.js', () => ({
  authenticateUser: (req, res, next) => {
    req.user = { id: 'u0', soundcloudId: 1 };
    next();
  },
}));

jest.setTimeout(600_000);

const DAY = 86_400_000;
const PAGE_SIZE = 9;

/** Same as periodToCutoff in routes/admin.js. */
function cutoffFor(period) {
  if (period === 'all') return new Date(0);
  const d = new Date();
  d.setDate(d.getDate() - 7);
  d.setHours(0, 0, 0, 0);
  return d;
}

function plainTouches(cutoff, action) {
  return Prisma.sql`
    SELECT (jsonb_array_elements_text(metadata->'trackIds'))::bigint AS track_id,
           COUNT(*) AS touch_count, COUNT(DISTINCT "userId") AS user_count, MAX("createdAt") AS last_touched
    FROM operation_logs
    WHERE "createdAt" >= ${cutoff} AND metadata ? 'trackIds'
      ${action ? Prisma.sql`AND action = ${action}` : Prisma.empty}
    GROUP BY 1`;
}

function plainFilters({ genre, artist, access }) {
  const f = [];
  if (genre) f.push(genre === '(none)' ? Prisma.sql`t."genreNormalized" IS NULL` : Prisma.sql`t."genreNormalized" = ${genre}`);
  if (artist) f.push(Prisma.sql`t."artistName" ILIKE ${'%' + artist + '%'}`);
  if (access === 'not_playable') f.push(Prisma.sql`t."access" IN ('blocked', 'preview', 'gone')`);
  else if (access === 'unknown') f.push(Prisma.sql`t."access" IS NULL`);
  else if (access) f.push(Prisma.sql`t."access" = ${access}`);
  return f.length ? Prisma.sql`WHERE ${Prisma.join(f, ' AND ')}` : Prisma.empty;
}

const TRACK_SORTS = {
  touches: 'touches', users: 'users', lastTouched: 'last_touched', title: 't."title"',
  artist: 't."artistName"', firstSeen: 't."firstSeenAt"', lastSeen: 't."lastSeenAt"', duration: 't."durationMs"',
};
const ARTIST_SORTS = {
  tracks: 'tracks', touches: 'touches', notPlayable: 'not_playable_share', unresolved: 'unresolved',
  name: 'artist_name', lastTouched: 'last_touched',
};

maybe('admin catalog reads match the plain SQL on a real database', () => {
  let prisma;
  let app;
  let clearCatalogCaches;

  async function plainTrackPage(prismaClient, { period, sort, order, filters, action, page }) {
    const cutoff = cutoffFor(period);
    const join = action ? Prisma.sql`INNER JOIN touches tc ON tc.track_id = t.id` : Prisma.sql`LEFT JOIN touches tc ON tc.track_id = t.id`;
    const orderSql = Prisma.raw(`${TRACK_SORTS[sort]} ${order} NULLS LAST, t.id ASC`);
    const rows = await prismaClient.$queryRaw`
      WITH touches AS (${plainTouches(cutoff, action)})
      SELECT t.id, COALESCE(tc.touch_count, 0)::int AS touches, COALESCE(tc.user_count, 0)::int AS users, tc.last_touched
      FROM "tracks" t ${join} ${plainFilters(filters)}
      ORDER BY ${orderSql}
      LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`;
    const count = await prismaClient.$queryRaw`
      WITH touches AS (${plainTouches(cutoff, action)})
      SELECT COUNT(*)::int AS total FROM "tracks" t ${join} ${plainFilters(filters)}`;
    return { rows, total: count[0].total };
  }

  async function plainArtistPage(prismaClient, { period, sort, order, q, page }) {
    const cutoff = cutoffFor(period);
    const where = q
      ? Prisma.sql`WHERE (t."artistId" IS NOT NULL OR t."artistName" IS NOT NULL) AND t."artistName" ILIKE ${'%' + q + '%'}`
      : Prisma.sql`WHERE t."artistId" IS NOT NULL OR t."artistName" IS NOT NULL`;
    const orderSql = Prisma.raw(`${ARTIST_SORTS[sort]} ${order} NULLS LAST, artist_key ASC`);
    const rows = await prismaClient.$queryRaw`
      WITH touches AS (${plainTouches(cutoff, null)}), grouped AS (
        SELECT COALESCE(t."artistId"::text, t."artistName") AS artist_key,
               MAX(t."artistName") AS artist_name, MIN(t."artistId") AS artist_id, COUNT(*)::int AS tracks,
               COALESCE(SUM(tc.touch_count), 0)::int AS touches,
               COUNT(*) FILTER (WHERE t."access" IN ('blocked', 'preview', 'gone'))::int AS not_playable,
               COUNT(*) FILTER (WHERE t."resolveStatus" <> 'resolved')::int AS unresolved,
               (COUNT(*) FILTER (WHERE t."access" IN ('blocked', 'preview', 'gone')))::float / COUNT(*) AS not_playable_share,
               MAX(tc.last_touched) AS last_touched
        FROM "tracks" t LEFT JOIN touches tc ON tc.track_id = t.id ${where} GROUP BY 1)
      SELECT artist_key, artist_name AS "artistName", artist_id AS "artistId", tracks, touches,
             not_playable AS "notPlayable", unresolved,
             ROUND((not_playable_share * 100)::numeric, 1)::float AS "notPlayablePct", last_touched
      FROM grouped ORDER BY ${orderSql} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`;
    const count = await prismaClient.$queryRaw`
      SELECT COUNT(DISTINCT COALESCE(t."artistId"::text, t."artistName"))::int AS total FROM "tracks" t ${where}`;
    return { rows, total: count[0].total };
  }

  const json = v => JSON.parse(JSON.stringify(v));

  beforeAll(async () => {
    ({ default: prisma } = await import('../../server/lib/prisma.js'));
    ({ clearCatalogCaches } = await import('../../server/lib/catalog-reads.js'));
    const { default: adminRoutes } = await import('../../server/routes/admin.js');
    app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);

    await prisma.operationLog.deleteMany();
    await prisma.track.deleteMany();
    await prisma.playlist.deleteMany();
    await prisma.user.deleteMany();

    const users = Array.from({ length: 6 }, (_, i) => ({ id: `u${i}`, soundcloudId: i + 1, username: `user${i}` }));
    await prisma.user.createMany({ data: users });

    // 120 tracks with repeated values in every sortable column, nulls in
    // the nullable ones, and artists known by id, by name only, or neither.
    const ACCESS = ['playable', 'blocked', 'preview', 'gone', null];
    const GENRES = ['house', 'techno', null];
    const tracks = Array.from({ length: 120 }, (_, i) => {
      const id = 1000 + i;
      const byId = i % 5 !== 0;
      return {
        id: BigInt(id),
        title: i % 11 === 0 ? null : `Track ${i % 17}`,
        artistName: i % 23 === 0 ? null : `Art ${i % 13}`,
        artistId: byId && i % 23 !== 0 ? BigInt(500 + (i % 13)) : null,
        genreNormalized: GENRES[i % 3],
        durationMs: i % 7 === 0 ? null : (i % 9) * 1000,
        access: ACCESS[i % 5],
        resolveStatus: i % 4 === 0 ? 'pending' : 'resolved',
        firstSeenAt: new Date(Date.now() - (i % 10) * DAY),
        lastSeenAt: new Date(Date.now() - (i % 6) * DAY),
      };
    });
    await prisma.track.createMany({ data: tracks });
    await prisma.playlist.createMany({ data: [{ id: 1n, title: 'P' }, { id: 2n, title: 'Q' }] });

    // Operations old and new, ids as numbers and as strings, ids not in the
    // catalog, two actions, and repeats with the same timestamp.
    const ops = [];
    for (let i = 0; i < 90; i++) {
      const ids = [1000 + ((i * 7) % 60), 1000 + ((i * 3) % 45), 9000 + i];
      if (i % 6 === 0) ids.push(1000 + 100 + (i % 20));
      ops.push({
        userId: `u${i % 6}`,
        action: i % 3 === 0 ? 'merge' : 'bulk-like',
        status: 'success',
        createdAt: new Date(Date.now() - (i % 20) * DAY + (i % 4) * 1000),
        metadata: { trackIds: i % 10 === 0 ? ids.map(String) : ids },
      });
    }
    await prisma.operationLog.createMany({ data: ops });
    clearCatalogCaches();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const FILTERS = [
    {},
    { access: 'not_playable' },
    { access: 'unknown' },
    { genre: '(none)' },
    { artist: 'Art 1', access: 'blocked' },
  ];

  test('track pages', async () => {
    let compared = 0;
    for (const period of ['7d', 'all']) {
      for (const sort of Object.keys(TRACK_SORTS)) {
        for (const order of ['DESC', 'ASC']) {
          for (const filters of FILTERS) {
            for (const action of [null, 'merge']) {
              if (action && Object.keys(filters).length > 0) continue;
              const first = await plainTrackPage(prisma, { period, sort, order, filters, action, page: 1 });
              const pages = Math.ceil(first.total / PAGE_SIZE) + 1;
              for (let page = 1; page <= pages; page++) {
                const expected = page === 1 ? first : await plainTrackPage(prisma, { period, sort, order, filters, action, page });
                const qs = new URLSearchParams({ period, sort, order: order.toLowerCase(), page: String(page), pageSize: String(PAGE_SIZE), ...filters });
                if (action) qs.set('action', action);
                const res = await request(app).get(`/api/admin/catalog/tracks?${qs}`);
                expect(res.status).toBe(200);
                const got = res.body.tracks.map(r => ({ id: r.id, touches: r.touches, users: r.users, last_touched: r.last_touched }));
                const context = `${period} ${sort} ${order} ${JSON.stringify(filters)} ${action} page ${page}`;
                expect({ context, rows: got, total: res.body.total }).toEqual({ context, rows: json(expected.rows), total: expected.total });
                compared += 1;
              }
            }
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(500);
  });

  test('artist pages', async () => {
    for (const period of ['7d', 'all']) {
      for (const sort of Object.keys(ARTIST_SORTS)) {
        for (const order of ['DESC', 'ASC']) {
          for (const q of [null, 'Art 1']) {
            const first = await plainArtistPage(prisma, { period, sort, order, q, page: 1 });
            const pages = Math.ceil(first.total / PAGE_SIZE) + 1;
            for (let page = 1; page <= pages; page++) {
              const expected = page === 1 ? first : await plainArtistPage(prisma, { period, sort, order, q, page });
              const qs = new URLSearchParams({ period, sort, order: order.toLowerCase(), page: String(page), pageSize: String(PAGE_SIZE) });
              if (q) qs.set('q', q);
              const res = await request(app).get(`/api/admin/catalog/artists?${qs}`);
              expect(res.status).toBe(200);
              const context = `${period} ${sort} ${order} ${q} page ${page}`;
              expect({ context, rows: res.body.artists, total: res.body.total })
                .toEqual({ context, rows: json(expected.rows), total: expected.total });
            }
          }
        }
      }
    }
  });

  test('summary', async () => {
    for (const period of ['7d', 'all']) {
      const cutoff = cutoffFor(period);
      const res = await request(app).get(`/api/admin/catalog/summary?period=${period}`);
      expect(res.status).toBe(200);
      const [totals] = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS tracks, COUNT(DISTINCT COALESCE("artistId"::text, "artistName"))::int AS artists FROM "tracks"`;
      const access = await prisma.track.groupBy({ by: ['access'], _count: { id: true } });
      const resolve = await prisma.track.groupBy({ by: ['resolveStatus'], _count: { id: true } });
      const genres = await prisma.$queryRaw`
        SELECT COALESCE("genreNormalized", '(none)') AS genre, COUNT(*)::int AS count FROM "tracks" GROUP BY 1 ORDER BY 2 DESC LIMIT 12`;
      const [touch] = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS touch_events, COUNT(DISTINCT track_id)::int AS distinct_tracks FROM (
          SELECT (jsonb_array_elements_text(metadata->'trackIds'))::bigint AS track_id
          FROM operation_logs WHERE "createdAt" >= ${cutoff} AND metadata ? 'trackIds') x`;
      const toCounts = (rows, field) => Object.fromEntries(rows.map(r => [r[field] ?? 'unknown', r._count.id]));
      // Equal counts tie in ORDER BY 2 DESC, so compare the genres as a set.
      const byGenre = list => [...list].sort((a, b) => a.genre.localeCompare(b.genre));
      expect(byGenre(res.body.genreBreakdown)).toEqual(byGenre(genres.map(g => ({ genre: g.genre, count: g.count }))));
      expect({ ...res.body, genreBreakdown: null }).toEqual({
        period,
        totalTracks: totals.tracks,
        totalArtists: totals.artists,
        totalPlaylists: 2,
        accessBreakdown: toCounts(access, 'access'),
        resolveBreakdown: toCounts(resolve, 'resolveStatus'),
        genreBreakdown: null,
        periodTouchEvents: touch.touch_events,
        periodDistinctTracks: touch.distinct_tracks,
      });
    }
  });
});
