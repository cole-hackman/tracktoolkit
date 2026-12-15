/**
 * Faster reads for the admin console's Catalog view (routes/admin.js).
 *
 * The plain queries are correct but slow on production's 1-vCore Postgres:
 * each listing built a per-track touch table from every operation in the
 * period, LEFT JOINed all 1.2M tracks to it, sorted the lot to return 25
 * rows, and then did the same again for the COUNT. Opening Catalog fired
 * about ten of these at once, they filled the ten-connection pool, and every
 * other admin request queued behind them until it timed out.
 *
 * What changes here, with the results kept identical to the plain SQL
 * (tests/routes/catalog-reads.integration.test.js compares the two on a real
 * Postgres for every sort, order, filter and page):
 *
 * - Table-wide figures (totals, access/resolve/genre breakdowns, distinct
 *   artists, playlist count) are computed once, one query at a time, and
 *   cached for ten minutes (served stale up to an hour while refreshing).
 * - Track pages sorted by touches, users or last touched read the touched
 *   tracks first and fill the rest of the page from the untouched ones by id,
 *   instead of sorting the whole catalog.
 * - Track pages sorted by a column read the page from `tracks` alone and then
 *   attach touch counts for those 25 ids through the GIN index on metadata.
 * - The default Artists sort ranks touched artists first and computes the
 *   full roll-up only for the artists on the page.
 * - Every listing is cached briefly by its exact parameters, and concurrent
 *   identical requests share one query.
 *
 * Every result here is an admin-only aggregate. The caches are per process,
 * which is fine for a single pinned worker (infra/main.bicep).
 */
import { Prisma } from '@prisma/client';
import prisma from './prisma.js';
import { createSwrCache } from './swr-cache.js';

const MINUTE = 60_000;

// Whole-table figures move slowly (the catalog grows by harvesting).
const tableCache = createSwrCache({ ttlMs: 10 * MINUTE, staleMs: 60 * MINUTE, max: 4 });
// Period-scoped listings and counts, keyed by their exact parameters.
const listCache = createSwrCache({ ttlMs: 2 * MINUTE, staleMs: 30 * MINUTE, max: 300 });

/** Drop every cached catalog figure (after a write such as re-resolve, and in tests). */
export function clearCatalogCaches() {
  tableCache.clear();
  listCache.clear();
}

/** Cache a period-scoped read under its route and exact parameters. */
export function cachedCatalogRead(route, params, loader) {
  return listCache.get(JSON.stringify([route, params]), loader);
}

const NOT_PLAYABLE = Prisma.sql`('blocked', 'preview', 'gone')`;

/** Per-track touch counts in the window from operation_logs.metadata.trackIds. */
export function trackTouchesCte(cutoff, action) {
  return Prisma.sql`
    SELECT (jsonb_array_elements_text(metadata->'trackIds'))::bigint AS track_id,
           COUNT(*) AS touch_count,
           COUNT(DISTINCT "userId") AS user_count,
           MAX("createdAt") AS last_touched
    FROM operation_logs
    WHERE "createdAt" >= ${cutoff} AND metadata ? 'trackIds'
      ${action ? Prisma.sql`AND action = ${action}` : Prisma.empty}
    GROUP BY 1
  `;
}

/** The track filters as a list of conditions on `t`. */
export function trackFilterList({ genre, artist, access, resolveStatus }) {
  const filters = [];
  if (genre) {
    filters.push(genre === '(none)'
      ? Prisma.sql`t."genreNormalized" IS NULL`
      : Prisma.sql`t."genreNormalized" = ${genre}`);
  }
  if (artist) filters.push(Prisma.sql`t."artistName" ILIKE ${'%' + artist + '%'}`);
  if (access) {
    if (access === 'unknown') filters.push(Prisma.sql`t."access" IS NULL`);
    else if (access === 'not_playable') filters.push(Prisma.sql`t."access" IN ${NOT_PLAYABLE}`);
    else filters.push(Prisma.sql`t."access" = ${access}`);
  }
  if (resolveStatus) filters.push(Prisma.sql`t."resolveStatus" = ${resolveStatus}`);
  return filters;
}

/** `WHERE a AND b` for a list of conditions, or nothing. */
export function whereOf(conditions) {
  return conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
}

const TRACK_COLUMNS = Prisma.sql`
  t.id, t.title, t."artistName", t."artistId", t.genre, t."genreNormalized",
  t."durationMs", t.access, t."permalinkUrl", t."resolveStatus",
  t."resolveAttempts", t."firstSeenAt", t."lastSeenAt"
`;

/**
 * Catalog-wide figures, computed one query at a time so a cold start holds
 * one pooled connection, not five.
 */
export function catalogTableStats() {
  return tableCache.get('table', async () => {
    const accessResolve = await prisma.$queryRaw`
      SELECT "access", "resolveStatus", COUNT(*)::int AS count
      FROM "tracks"
      GROUP BY 1, 2
    `;
    const genreRows = await prisma.$queryRaw`
      SELECT COALESCE("genreNormalized", '(none)') AS genre, COUNT(*)::int AS count
      FROM "tracks"
      GROUP BY 1
      ORDER BY 2 DESC
      LIMIT 12
    `;
    // Grouped, not COUNT(DISTINCT ...). On its own, COUNT(DISTINCT) makes
    // the planner walk tracks_artist_key_idx and fetch every row by index
    // order: 120 s in production with a cold cache (2026-12-15), long enough
    // that every Catalog view waiting on these figures answered 504. The
    // grouped form reads the table sequentially (1.2 s warm). COUNT(artist)
    // skips the one NULL group, as COUNT(DISTINCT) skips NULLs.
    const artistRows = await prisma.$queryRaw`
      SELECT COUNT(artist)::int AS artists
      FROM (
        SELECT COALESCE("artistId"::text, "artistName") AS artist
        FROM "tracks"
        GROUP BY 1
      ) grouped
    `;
    const playlistRows = await prisma.$queryRaw`SELECT COUNT(*)::int AS count FROM "playlists"`;

    const accessBreakdown = {};
    const resolveBreakdown = {};
    let tracks = 0;
    for (const row of accessResolve) {
      const n = Number(row.count);
      tracks += n;
      const a = row.access ?? 'unknown';
      const r = row.resolveStatus ?? 'unknown';
      accessBreakdown[a] = (accessBreakdown[a] ?? 0) + n;
      resolveBreakdown[r] = (resolveBreakdown[r] ?? 0) + n;
    }
    return {
      tracks,
      artists: Number(artistRows[0]?.artists ?? 0),
      playlists: Number(playlistRows[0]?.count ?? 0),
      accessBreakdown,
      resolveBreakdown,
      genreBreakdown: genreRows.map(g => ({ genre: g.genre, count: Number(g.count) })),
    };
  });
}

/** Touch events and distinct tracks touched since `cutoff`. */
export function periodTouchTotals(cutoff) {
  return cachedCatalogRead('summary-touches', { cutoff }, async () => {
    const rows = await prisma.$queryRaw`
      SELECT COUNT(*)::int AS touch_events,
             COUNT(DISTINCT track_id)::int AS distinct_tracks
      FROM (
        SELECT (jsonb_array_elements_text(metadata->'trackIds'))::bigint AS track_id
        FROM operation_logs
        WHERE "createdAt" >= ${cutoff} AND metadata ? 'trackIds'
      ) touches
    `;
    return {
      touchEvents: Number(rows[0]?.touch_events ?? 0),
      distinctTracks: Number(rows[0]?.distinct_tracks ?? 0),
    };
  });
}

/** Rows matching the filters: the cached total when there are none. */
async function filteredTrackTotal(filters) {
  if (filters.length === 0) return (await catalogTableStats()).tracks;
  const rows = await prisma.$queryRaw`
    SELECT COUNT(*)::int AS total FROM "tracks" t ${whereOf(filters)}
  `;
  return Number(rows[0]?.total ?? 0);
}

const TOUCH_SORT_SQL = { touches: 'tc.touch_count', users: 'tc.user_count', lastTouched: 'tc.last_touched' };

/**
 * Touch counts for a handful of track ids, through the GIN index on
 * operation_logs.metadata rather than by unnesting every operation in the
 * period. Ids are matched as JSON numbers and as strings, because the
 * `::bigint` cast in the plain query accepts both.
 */
async function touchesForIds(cutoff, ids) {
  if (ids.length === 0) return new Map();
  const probes = [];
  for (const id of ids) {
    probes.push(JSON.stringify({ trackIds: [Number(id)] }));
    probes.push(JSON.stringify({ trackIds: [String(id)] }));
  }
  const rows = await prisma.$queryRaw`
    SELECT track_id,
           COUNT(*)::int AS touches,
           COUNT(DISTINCT "userId")::int AS users,
           MAX("createdAt") AS last_touched
    FROM (
      SELECT (jsonb_array_elements_text(metadata->'trackIds'))::bigint AS track_id, "userId", "createdAt"
      FROM operation_logs
      WHERE "createdAt" >= ${cutoff}
        AND metadata ? 'trackIds'
        AND metadata @> ANY(${probes}::jsonb[])
    ) x
    WHERE track_id = ANY(${ids.map(id => BigInt(id))}::bigint[])
    GROUP BY 1
  `;
  return new Map(rows.map(r => [String(r.track_id), r]));
}

/**
 * One page of the track listing without an action filter, in the same order
 * as `ORDER BY <sort> <order> NULLS LAST, t.id ASC` over every catalog row
 * LEFT JOINed to the period's touches.
 */
export async function trackListPage({ cutoff, filters, sortKey, sortSql, order, page, pageSize }) {
  const offset = (page - 1) * pageSize;
  const touchSort = Object.hasOwn(TOUCH_SORT_SQL, sortKey);

  if (!touchSort) {
    // A column sort: the page comes from `tracks` alone, untouched or not.
    const orderSql = Prisma.raw(`${sortSql} ${order} NULLS LAST, t.id ASC`);
    const pageRows = await prisma.$queryRaw`
      SELECT ${TRACK_COLUMNS}
      FROM "tracks" t
      ${whereOf(filters)}
      ORDER BY ${orderSql}
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    const touchMap = await touchesForIds(cutoff, pageRows.map(r => r.id));
    const tracks = pageRows.map((r) => {
      const tc = touchMap.get(String(r.id));
      return { ...r, touches: tc ? Number(tc.touches) : 0, users: tc ? Number(tc.users) : 0, last_touched: tc?.last_touched ?? null };
    });
    return { tracks, total: await filteredTrackTotal(filters) };
  }

  // A touch sort. Touched tracks (touches >= 1, last_touched set) and
  // untouched ones (0, 0, null) form two runs: touched first for DESC and
  // for lastTouched (NULLS LAST either way), untouched first for ASC on a
  // count. Untouched rows tie on the metric, so they run by id.
  const touchedFirst = sortKey === 'lastTouched' || order === 'DESC';
  const touches = trackTouchesCte(cutoff, null);
  const metricOrder = Prisma.raw(`${TOUCH_SORT_SQL[sortKey]} ${order} NULLS LAST, t.id ASC`);

  const touchedRows = (limit, skip) => prisma.$queryRaw`
    WITH touches AS (${touches})
    SELECT ${TRACK_COLUMNS},
           tc.touch_count::int AS touches,
           tc.user_count::int AS users,
           tc.last_touched,
           COUNT(*) OVER ()::int AS run_total
    FROM touches tc
    JOIN "tracks" t ON t.id = tc.track_id
    ${whereOf(filters)}
    ORDER BY ${metricOrder}
    LIMIT ${limit} OFFSET ${skip}
  `;
  const untouchedRows = (limit, skip) => prisma.$queryRaw`
    WITH touches AS (${touches})
    SELECT ${TRACK_COLUMNS}, 0 AS touches, 0 AS users, NULL::timestamp AS last_touched
    FROM "tracks" t
    ${whereOf([...filters, Prisma.sql`NOT EXISTS (SELECT 1 FROM touches tc WHERE tc.track_id = t.id)`])}
    ORDER BY t.id ASC
    LIMIT ${limit} OFFSET ${skip}
  `;
  const touchedCount = async () => {
    const rows = await prisma.$queryRaw`
      WITH touches AS (${touches})
      SELECT COUNT(*)::int AS n
      FROM touches tc
      JOIN "tracks" t ON t.id = tc.track_id
      ${whereOf(filters)}
    `;
    return Number(rows[0]?.n ?? 0);
  };

  const total = await filteredTrackTotal(filters);
  const strip = rows => rows.map(({ run_total: _runTotal, ...r }) => r);

  if (touchedFirst) {
    const first = await touchedRows(pageSize, offset);
    let nTouched;
    if (first.length > 0) nTouched = Number(first[0].run_total);
    else nTouched = await touchedCount();
    const tracks = strip(first);
    if (tracks.length < pageSize && offset + pageSize > nTouched) {
      const skip = Math.max(offset - nTouched, 0);
      tracks.push(...await untouchedRows(pageSize - tracks.length, skip));
    }
    return { tracks, total };
  }

  const nUntouched = total - await touchedCount();
  const tracks = [];
  if (offset < nUntouched) tracks.push(...await untouchedRows(Math.min(pageSize, nUntouched - offset), offset));
  if (tracks.length < pageSize) {
    const skip = Math.max(offset - nUntouched, 0);
    tracks.push(...strip(await touchedRows(pageSize - tracks.length, skip)));
  }
  return { tracks, total };
}

const ATTRIBUTABLE = Prisma.sql`(t."artistId" IS NOT NULL OR t."artistName" IS NOT NULL)`;
const ARTIST_KEY = Prisma.sql`COALESCE(t."artistId"::text, t."artistName")`;

/** Row filter for the artist roll-up. */
export function artistRowFilters(q) {
  return q ? [ATTRIBUTABLE, Prisma.sql`t."artistName" ILIKE ${'%' + q + '%'}`] : [ATTRIBUTABLE];
}

/** The plain artist roll-up for one page (any sort). */
export function artistRollupPage({ cutoff, q, orderSql, limit, offset }) {
  return prisma.$queryRaw`
    WITH touches AS (${trackTouchesCte(cutoff, null)}), grouped AS (
      SELECT ${ARTIST_KEY} AS artist_key,
             MAX(t."artistName") AS artist_name,
             MIN(t."artistId") AS artist_id,
             COUNT(*)::int AS tracks,
             COALESCE(SUM(tc.touch_count), 0)::int AS touches,
             COUNT(*) FILTER (WHERE t."access" IN ${NOT_PLAYABLE})::int AS not_playable,
             COUNT(*) FILTER (WHERE t."resolveStatus" <> 'resolved')::int AS unresolved,
             (COUNT(*) FILTER (WHERE t."access" IN ${NOT_PLAYABLE}))::float / COUNT(*) AS not_playable_share,
             MAX(tc.last_touched) AS last_touched
      FROM "tracks" t
      LEFT JOIN touches tc ON tc.track_id = t.id
      ${whereOf(artistRowFilters(q))}
      GROUP BY 1
    )
    SELECT artist_key, artist_name AS "artistName", artist_id AS "artistId",
           tracks, touches, not_playable AS "notPlayable", unresolved,
           ROUND((not_playable_share * 100)::numeric, 1)::float AS "notPlayablePct",
           last_touched
    FROM grouped
    ORDER BY ${orderSql}
    LIMIT ${limit} OFFSET ${offset}
  `;
}

/**
 * One page of the artist roll-up sorted by touches (DESC) or last touched
 * (either order), where touched artists come first. The touched artists are
 * ranked from the period's touches alone; the full roll-up is then computed
 * only for the artists on the page. A page that reaches past the touched
 * artists falls back to the plain roll-up. Returns null when the sort is not
 * one this handles.
 */
export async function touchedArtistPage({ cutoff, q, sortKey, order, page, pageSize }) {
  const handles = (sortKey === 'touches' && order === 'DESC') || sortKey === 'lastTouched';
  if (!handles) return null;
  const offset = (page - 1) * pageSize;
  const metric = sortKey === 'touches' ? 'touches' : 'last_touched';
  const rankOrder = Prisma.raw(`${metric} ${order} NULLS LAST, artist_key ASC`);

  const ranked = await prisma.$queryRaw`
    WITH touches AS (${trackTouchesCte(cutoff, null)})
    SELECT ${ARTIST_KEY} AS artist_key,
           SUM(tc.touch_count)::int AS touches,
           MAX(tc.last_touched) AS last_touched
    FROM touches tc
    JOIN "tracks" t ON t.id = tc.track_id
    ${whereOf(artistRowFilters(q))}
    GROUP BY 1
    ORDER BY ${rankOrder}
    LIMIT ${pageSize} OFFSET ${offset}
  `;
  if (ranked.length < pageSize) {
    // The page runs into the untouched artists (or past the end): their
    // order is by key over the whole roll-up, so use the plain query.
    const orderSql = Prisma.raw(`${metric} ${order} NULLS LAST, artist_key ASC`);
    return artistRollupPage({ cutoff, q, orderSql, limit: pageSize, offset });
  }

  const keys = ranked.map(r => r.artist_key);
  const stats = await prisma.$queryRaw`
    SELECT ${ARTIST_KEY} AS artist_key,
           MAX(t."artistName") AS "artistName",
           MIN(t."artistId") AS "artistId",
           COUNT(*)::int AS tracks,
           COUNT(*) FILTER (WHERE t."access" IN ${NOT_PLAYABLE})::int AS "notPlayable",
           COUNT(*) FILTER (WHERE t."resolveStatus" <> 'resolved')::int AS unresolved,
           ROUND(((COUNT(*) FILTER (WHERE t."access" IN ${NOT_PLAYABLE}))::float / COUNT(*) * 100)::numeric, 1)::float AS "notPlayablePct"
    FROM "tracks" t
    ${whereOf([...artistRowFilters(q), Prisma.sql`${ARTIST_KEY} = ANY(${keys}::text[])`])}
    GROUP BY 1
  `;
  const byKey = new Map(stats.map(s => [s.artist_key, s]));
  return ranked.map((r) => {
    const s = byKey.get(r.artist_key);
    return {
      artist_key: r.artist_key,
      artistName: s?.artistName ?? null,
      artistId: s?.artistId ?? null,
      tracks: s?.tracks ?? 0,
      touches: Number(r.touches),
      notPlayable: s?.notPlayable ?? 0,
      unresolved: s?.unresolved ?? 0,
      notPlayablePct: s?.notPlayablePct ?? 0,
      last_touched: r.last_touched,
    };
  });
}
