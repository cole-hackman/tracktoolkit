/**
 * The token lifecycle against a real Postgres, through the real routes, the
 * real client and the real `server/lib/prisma.js`, with the connection
 * failing the way a failover makes it fail.
 *
 * A mocked client cannot be wrong in the ways that matter here. The login,
 * the disconnect and the revocation teardown each change two rows that must
 * agree ("has a token row" and "is stamped disconnected": retention deletes
 * a stamped user after six days, tokens or not), and whether they do depends
 * on what Postgres and Prisma make of a transaction whose connection dies
 * half way, whose commit is acknowledged late or never, or that waits for a
 * lock. `helpers/pg-fault-proxy.js` sits between the client and the database
 * and does that to chosen statements.
 *
 * In every scenario, once everything has settled:
 *   1. no user has a token row under a stamp, and none has neither;
 *   2. a login that answered 302 to the dashboard leaves the user signed in:
 *      row present, not stamped, and the next request works;
 *   3. no revocation was judged on a grant that is alive at SoundCloud.
 *
 * Skipped unless TT_TEST_DATABASE_URL points at a THROWAWAY database on this
 * machine whose schema is in sync (`DATABASE_URL=… npx prisma db push`). It
 * deletes every user. SoundCloud is a fake `fetch`; nothing leaves the host.
 *
 * TT_LIFECYCLE_ROUNDS sets the number of random rounds (default 40).
 */
import { jest } from '@jest/globals';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { Response } from 'node-fetch';
import { startPgFaultProxy } from '../helpers/pg-fault-proxy.js';

const url = process.env.TT_TEST_DATABASE_URL;
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const local = url ? LOCAL.has(new URL(url).hostname) : false;
if (url && !local) throw new Error('TT_TEST_DATABASE_URL must be a throwaway database on this machine');
const maybe = url ? describe : describe.skip;
const ROUNDS = Number(process.env.TT_LIFECYCLE_ROUNDS) || 40;

const ORIGINAL_ENV = { ...process.env };
const originalFetch = global.fetch;

maybe('token lifecycle against a real database, with the connection failing', () => {
  let proxy;
  let admin;                 // straight to the database: sets scenes up and reads the outcome
  let server;
  let soundcloudClient;
  let clearAuthCache;
  let clearRecentRotations;
  let signSession;
  let sc;                    // the SoundCloud model
  let judgedAlive;           // revocations judged on a grant that was alive
  const SOUNDCLOUD_ID = 4242;

  // ── SoundCloud: grants, each with one live refresh token ──────────────────
  function freshSoundCloud() {
    sc = { grants: [], access: new Map(), expired: new Set(), loginEndsOlderGrants: false };
  }
  function issue(grant) {
    grant.n += 1;
    grant.live = `g${grant.id}-refresh-${grant.n}`;
    const access = `g${grant.id}-access-${grant.n}`;
    sc.access.set(access, grant);
    return { access_token: access, refresh_token: grant.live, expires_in: 3600 };
  }
  const grantOf = (refreshToken) => sc.grants.find((g) => g.id === Number(/^g(\d+)-/.exec(refreshToken)?.[1]));
  async function soundCloudFetch(target, options = {}) {
    const href = String(target);
    if (href.includes('/oauth/token')) {
      const body = new URLSearchParams(String(options.body));
      if (body.get('grant_type') === 'authorization_code') {
        if (sc.loginEndsOlderGrants) for (const grant of sc.grants) grant.dead = true;
        const grant = { id: sc.grants.length + 1, n: 0, live: null, dead: false };
        sc.grants.push(grant);
        return new Response(JSON.stringify(issue(grant)), { status: 200 });
      }
      const presented = body.get('refresh_token');
      const grant = sc.grants.find((g) => !g.dead && g.live === presented);
      if (!grant) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      return new Response(JSON.stringify(issue(grant)), { status: 200 });
    }
    if (href.includes('sign-out')) return new Response('', { status: 200 });
    const access = String(options.headers?.Authorization || '').replace('OAuth ', '');
    const grant = sc.access.get(access);
    if (!grant || grant.dead || sc.expired.has(access)) return new Response('', { status: 401 });
    return new Response(JSON.stringify({ id: SOUNDCLOUD_ID, username: 'u' }), { status: 200 });
  }

  // ── the app ───────────────────────────────────────────────────────────────
  const cookieFor = (userId) => [`session=${encodeURIComponent(signSession(
    JSON.stringify({ userId, soundcloudId: SOUNDCLOUD_ID, username: 'u', iat: Date.now() }),
    process.env.SESSION_SECRET,
  ))}`];
  const userRow = () => admin.user.findUnique({ where: { soundcloudId: SOUNDCLOUD_ID }, include: { tokens: true } });
  const login = () => request(server).get('/api/auth/callback?code=abc')
    .set('Cookie', ['pkce_verifier=v', `app_url=${process.env.APP_URL}`])
    .then((r) => ({ ok: r.status === 302 && r.headers.location === `${process.env.APP_URL}/dashboard` }), () => ({ ok: false }));
  const withSession = async (send) => {
    const user = await userRow();
    if (!user) return { status: 0 };
    return send(cookieFor(user.id)).then((r) => ({ status: r.status }), () => ({ status: 0 }));
  };
  const probe = () => withSession((cookie) => request(server).get('/probe').set('Cookie', cookie));
  const disconnect = () => withSession((cookie) => request(server).post('/api/auth/disconnect').set('Cookie', cookie));
  /** The stored access token stops working, so the next request refreshes. */
  const expireStoredAccess = () => { for (const access of sc.access.keys()) sc.expired.add(access); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── faults ────────────────────────────────────────────────────────────────
  const USERS = /"public"\."users"/;
  const TOKENS = /"public"\."tokens"/;
  const WRITE = /^(UPDATE|INSERT|DELETE)/i;
  const COMMIT = /^COMMIT/i;
  const PATTERNS = {
    'the user row': (sql) => WRITE.test(sql) && USERS.test(sql),
    'the token row': (sql) => WRITE.test(sql) && TOKENS.test(sql),
    'the commit': (sql) => COMMIT.test(sql),
    'any of them': (sql) => COMMIT.test(sql) || (WRITE.test(sql) && (USERS.test(sql) || TOKENS.test(sql))),
  };
  /**
   * The next `dead` statements matching `what` lose their connection, and
   * every connection opened from now on takes `reconnect` ms to come up, so
   * that whatever is tried again arrives late.
   */
  function lose({ what, mode, dead, reconnect }) {
    let left = dead;
    proxy.connectDelayMs = reconnect;
    proxy.fault = (sql) => {
      if (left > 0 && PATTERNS[what](sql)) { left -= 1; return mode; }
      return null;
    };
  }
  /**
   * Per kind of statement: the first `kills` lose their connection, and the
   * one after that is held back for `slowMs` before it goes through. A
   * statement that is tried again on its own then arrives long after the
   * request that issued it has answered.
   */
  function loseThenStall(plan) {
    const seen = {};
    proxy.fault = (sql) => {
      for (const [what, { kills = 0, slowMs = 0 }] of Object.entries(plan)) {
        if (!PATTERNS[what](sql)) continue;
        seen[what] = (seen[what] || 0) + 1;
        if (seen[what] <= kills) return 'before';
        if (seen[what] === kills + 1 && slowMs > 0) return wait(slowMs).then(() => null);
      }
      return null;
    };
  }
  /** No more losses. Connections stay slow to come up until `settle`. */
  const noMoreLosses = () => { proxy.fault = null; };
  const healthy = () => { proxy.fault = null; proxy.connectDelayMs = 0; };
  /** Everything a failed request left behind (retries, late statements) has landed. */
  const settle = async () => { noMoreLosses(); await wait(1500 + 2 * proxy.connectDelayMs); healthy(); };

  // ── what must hold ────────────────────────────────────────────────────────
  async function account() {
    const user = await userRow();
    if (!user) return 'no user';
    return `${user.tokens.length > 0 ? 'row' : 'no row'}, ${user.disconnectedAt ? 'stamped' : 'not stamped'}`;
  }
  const CONSISTENT = ['row, not stamped', 'no row, stamped'];
  async function expectConsistent() {
    expect(CONSISTENT).toContain(await account());
    expect(judgedAlive).toEqual([]);
  }
  async function expectSignedIn() {
    expect(await account()).toBe('row, not stamped');
    expect((await probe()).status).toBe(200);
    expect(await account()).toBe('row, not stamped');
    expect(judgedAlive).toEqual([]);
  }

  beforeAll(async () => {
    const target = new URL(url);
    proxy = await startPgFaultProxy({ host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port) || 5432 });
    const through = new URL(proxy.urlFor(url));
    through.searchParams.set('connection_limit', '4');
    through.searchParams.set('pool_timeout', '4');
    Object.assign(process.env, {
      DATABASE_URL: through.toString(),
      NODE_ENV: 'test',
      ENCRYPTION_KEY: 'x'.repeat(32),
      SESSION_SECRET: 's'.repeat(40),
      APP_URL: 'https://app.example.com',
      APP_URLS: 'https://app.example.com',
      SOUNDCLOUD_CLIENT_ID: 'client-id',
      SOUNDCLOUD_CLIENT_SECRET: 'client-secret',
      SOUNDCLOUD_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
      RETENTION_ENABLED: 'false',
      GROWTH_AUTOCHECK: 'false',
    });
    const pkg = (await import('@prisma/client')).default;
    admin = new pkg.PrismaClient({ datasources: { db: { url } } });
    const { default: authRoutes } = await import('../../server/routes/auth.js');
    const { authenticateUser } = await import('../../server/middleware/auth.js');
    ({ soundcloudClient, clearRecentRotations } = await import('../../server/lib/soundcloud-client.js'));
    ({ clearAuthCache } = await import('../../server/lib/auth-cache.js'));
    ({ signSession } = await import('../../server/lib/session.js'));
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/auth', authRoutes);
    app.get('/probe', authenticateUser, async (req, res) => {
      try {
        await soundcloudClient.scRequest('/me', req.accessToken, req.refreshToken);
        res.json({ ok: true });
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    });
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  }, 60_000);

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => { server ? server.close(resolve) : resolve(); });
    const { default: prisma } = await import('../../server/lib/prisma.js');
    await prisma.$disconnect();
    await admin?.$disconnect();
    await proxy?.close();
    global.fetch = originalFetch;
    process.env = ORIGINAL_ENV;
  }, 60_000);

  let revocations;
  beforeEach(async () => {
    healthy();
    freshSoundCloud();
    global.fetch = jest.fn(soundCloudFetch);
    for (const method of ['error', 'warn', 'log', 'info']) jest.spyOn(console, method).mockImplementation(() => {});
    clearAuthCache();
    clearRecentRotations();
    judgedAlive = [];
    // A revocation is judged on a stored row. Was that row's grant alive?
    const real = soundcloudClient._disconnectRevoked.bind(soundcloudClient);
    revocations = jest.spyOn(soundcloudClient, '_disconnectRevoked').mockImplementation((userId, stored, ...rest) => {
      const grant = stored?.refresh ? grantOf(stored.refresh) : null;
      if (grant && !grant.dead) judgedAlive.push(stored.refresh);
      return real(userId, stored, ...rest);
    });
    await admin.user.deleteMany();
    expect((await login()).ok).toBe(true);
    expect(await account()).toBe('row, not stamped');
  }, 60_000);
  afterEach(async () => {
    healthy();
    await wait(300);
    jest.restoreAllMocks();
  });

  const WHAT = Object.keys(PATTERNS);
  // One statement kind failing once (the retry recovers) or three times (it
  // gives up), any of them failing two, four or five times in a row, each
  // with the pool reconnecting at once or slowly.
  const FAULTS = [0, 700].flatMap((reconnect) => ['before', 'after'].flatMap((mode) => [
    ...WHAT.slice(0, 3).flatMap((what) => [1, 3].map((dead) => ({ what, mode, dead, reconnect }))),
    ...[2, 4, 5].map((dead) => ({ what: 'any of them', mode, dead, reconnect })),
  ]));
  const NAME = '$what $mode x$dead, reconnecting in $reconnect ms';

  describe('connections lost', () => {
    test.each(FAULTS)(`during a disconnect, ${NAME}: then the user signs in again and stays signed in`, async (fault) => {
      lose(fault);
      await disconnect();
      noMoreLosses();
      const signedIn = await login();
      await settle();

      expect(signedIn.ok).toBe(true);
      await expectSignedIn();
    }, 60_000);

    test.each(FAULTS)(`during a login of a disconnected user, ${NAME}: both halves agree, and a login that said yes holds`, async (fault) => {
      expect((await disconnect()).status).toBe(200);
      lose(fault);
      const first = await login();
      await settle();

      await expectConsistent();
      if (first.ok) await expectSignedIn();
      expect((await login()).ok).toBe(true);
      await settle();
      await expectSignedIn();
    }, 60_000);

    test.each(FAULTS)(`during a login, ${NAME}, then a disconnect: the disconnect stands`, async (fault) => {
      lose(fault);
      await login();
      noMoreLosses();
      const left = await disconnect();
      await settle();

      await expectConsistent();
      if (left.status === 200) expect(await account()).toBe('no row, stamped');
    }, 60_000);

    test.each(FAULTS)(`during a revocation teardown, ${NAME}: then the user signs in again and stays signed in`, async (fault) => {
      for (const grant of sc.grants) grant.dead = true;         // the app is removed at SoundCloud
      lose(fault);
      await probe();
      noMoreLosses();
      const signedIn = await login();
      await settle();

      expect(signedIn.ok).toBe(true);
      await expectSignedIn();
    }, 60_000);

    // What a per-statement retry did to a transaction: one statement gave up
    // (the request answered 500) while the other, tried again by itself, was
    // still on its way, and landed after whatever the person did next.
    const STALLS = [
      ['its stamp is still on its way when its delete gives up', { 'the user row': { kills: 1, slowMs: 1500 }, 'the token row': { kills: 3 } }],
      ['its delete is still on its way when its stamp gives up', { 'the user row': { kills: 3 }, 'the token row': { kills: 1, slowMs: 1500 } }],
    ];
    test.each(STALLS)('a disconnect that fails while %s: the user signs in again and stays signed in', async (_name, plan) => {
      loseThenStall(plan);
      await disconnect();
      const signedIn = await login();
      await wait(2500);
      healthy();

      // The losses still armed may have hit this login too. One that said
      // yes must hold; one that said no is simply made again.
      if (!signedIn.ok) expect((await login()).ok).toBe(true);
      await expectSignedIn();
    }, 60_000);

    test.each(STALLS)('a revocation teardown that fails while %s: the user signs in again and stays signed in', async (_name, plan) => {
      for (const grant of sc.grants) grant.dead = true;
      loseThenStall(plan);
      await probe();
      const signedIn = await login();
      await wait(2500);
      healthy();

      // The losses still armed may have hit this login too. One that said
      // yes must hold; one that said no is simply made again.
      if (!signedIn.ok) expect((await login()).ok).toBe(true);
      await expectSignedIn();
    }, 60_000);

    test.each([
      ['its token row is still on its way when its user row gives up', { 'the user row': { kills: 3 }, 'the token row': { kills: 1, slowMs: 1500 } }],
      ['its user row is still on its way when its token row gives up', { 'the user row': { kills: 1, slowMs: 1500 }, 'the token row': { kills: 3 } }],
    ])('a login that fails while %s, then a disconnect: the disconnect stands', async (_name, plan) => {
      loseThenStall(plan);
      await login();
      const left = await disconnect();
      await wait(2500);
      healthy();

      await expectConsistent();
      if (left.status === 200) expect(await account()).toBe('no row, stamped');
    }, 60_000);

    test.each(FAULTS.filter((f) => f.what !== 'the commit'))(`during a refresh, ${NAME}: the user is not torn down`, async (fault) => {
      expireStoredAccess();
      lose(fault);
      await probe();
      await settle();

      expect(await account()).toBe('row, not stamped');
      clearAuthCache();
      expect((await probe()).status).toBe(200);
      await settle();
      await expectSignedIn();
    }, 60_000);
  });

  describe('the database client', () => {
    test('a `$transaction([...])` whose connection is lost stays whole: no statement of it is run again by itself', async () => {
      const { default: prisma } = await import('../../server/lib/prisma.js');
      const user = await userRow();
      proxy.log.length = 0;
      lose({ what: 'the user row', mode: 'before', dead: 1, reconnect: 0 });

      // The shape retention.js, snapshot-cache.js and experiments.js use.
      const outcome = await prisma.$transaction([
        prisma.user.update({ where: { id: user.id }, data: { disconnectedAt: new Date() } }),
        prisma.token.deleteMany({ where: { userId: user.id } }),
      ]).then(() => 'resolved', () => 'rejected');
      await settle();

      expect(outcome).toBe('rejected');
      expect(await account()).toBe('row, not stamped');
      // On the wire: the one UPDATE that died, and nothing after it.
      const writes = proxy.log.filter(([, sql]) => PATTERNS['any of them'](sql)).map(([, sql]) => sql.split(' ')[0]);
      expect(writes).toEqual(['UPDATE']);
    }, 60_000);

    test.each([
      ['a login', () => login().then((r) => r.ok)],
      ['a disconnect', () => disconnect().then((r) => r.status === 200)],
    ])('%s whose connection is lost once is run again whole and succeeds', async (_name, act) => {
      lose({ what: 'the token row', mode: 'before', dead: 1, reconnect: 0 });

      expect(await act()).toBe(true);
      await settle();
      await expectConsistent();
    }, 60_000);

    test('a login whose commit is acknowledged late or never is run again and leaves one signed-in user', async () => {
      lose({ what: 'the commit', mode: 'after', dead: 1, reconnect: 0 });

      expect((await login()).ok).toBe(true);
      await settle();
      await expectSignedIn();
      expect(await admin.token.count()).toBe(1);
    }, 60_000);
  });

  describe('a retention sweep while a returning user signs in', () => {
    test('a user stamped a week ago is not deleted between the login clearing the stamp and storing the pair', async () => {
      expect((await disconnect()).status).toBe(200);
      const before = await userRow();
      await admin.user.update({ where: { id: before.id }, data: { disconnectedAt: new Date(Date.now() - 7 * 86_400_000) } });
      // The sweep's delete, as retention.js issues it, starts while the login
      // is between its write to the user row and its write to the token row.
      let release;
      const parked = new Promise((resolve) => { release = resolve; });
      let reached;
      const atTokenWrite = new Promise((resolve) => { reached = resolve; });
      proxy.fault = (sql) => {
        if (PATTERNS['the token row'](sql)) { reached(); return parked; }
        return null;
      };
      const signingIn = login();
      await atTokenWrite;
      healthy();
      const sweep = admin.user.deleteMany({ where: { disconnectedAt: { lt: new Date(Date.now() - 6 * 86_400_000) } } });
      await wait(300);
      release(null);
      const [signedIn, swept] = await Promise.all([signingIn, sweep]);
      await settle();

      expect(signedIn.ok).toBe(true);
      expect(swept.count).toBe(0);
      expect((await userRow()).id).toBe(before.id);
      await expectSignedIn();
    }, 60_000);
  });

  describe('slow and scarce', () => {
    /** Another session holds the user's row for `ms`, as a slow statement would. */
    const holdUserRow = (ms) => admin.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE "soundcloudId" = ${SOUNDCLOUD_ID} FOR UPDATE`;
      await wait(ms);
    }, { timeout: ms + 10_000 });

    test('the database refuses connections for a while (a failover): requests fail or wait, and the halves agree', async () => {
      expireStoredAccess();
      proxy.killAll();
      proxy.blackout(1200);
      const results = await Promise.all([probe(), disconnect(), login(), probe()]);
      await settle();

      await expectConsistent();
      expect(results).toHaveLength(4);
      expect((await login()).ok).toBe(true);
      await settle();
      await expectSignedIn();
    }, 60_000);

    test('a lock held on the user row for 2 s: a login and a disconnect wait for it, and the halves agree', async () => {
      const lock = holdUserRow(2000);
      await wait(200);
      const [left, signedIn] = await Promise.all([disconnect(), wait(100).then(login)]);
      await lock;
      await settle();

      await expectConsistent();
      if (signedIn.ok && left.status !== 200) await expectSignedIn();
      expect((await login()).ok).toBe(true);
      await settle();
      await expectSignedIn();
    }, 60_000);

    test('a lock held for 8 s with twelve requests behind it (the pool runs out): nothing is left half done', async () => {
      expireStoredAccess();
      const lock = holdUserRow(8000);
      await wait(200);
      const requests = [];
      for (let i = 0; i < 3; i += 1) requests.push(login(), disconnect(), probe(), probe());
      await Promise.all(requests);
      await lock;
      await settle();

      await expectConsistent();
      expect((await login()).ok).toBe(true);
      await settle();
      await expectSignedIn();
    }, 120_000);
  });

  describe('a random mix', () => {
    // mulberry32, so a failure names its round
    const prng = (seed) => {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };

    test(`${ROUNDS} rounds of logins, disconnects, requests and revocations, healthy and with connections lost`, async () => {
      const failures = [];
      for (let round = 1; round <= ROUNDS; round += 1) {
        const random = prng(round);
        const pick = (list) => list[Math.floor(random() * list.length)];
        sc.loginEndsOlderGrants = random() < 0.5;
        const story = [];
        if (random() < 0.6) {
          const fault = { what: pick(WHAT), mode: pick(['before', 'after']), dead: 1 + Math.floor(random() * 5), reconnect: pick([0, 0, 300, 700]) };
          lose(fault);
          story.push(`lose ${fault.what} ${fault.mode} x${fault.dead} reconnect ${fault.reconnect}`);
        }
        else if (random() < 0.5) {
          const plan = {
            'the user row': { kills: Math.floor(random() * 4), slowMs: pick([0, 600, 1200]) },
            'the token row': { kills: Math.floor(random() * 4), slowMs: pick([0, 600, 1200]) },
          };
          loseThenStall(plan);
          story.push(`stall ${JSON.stringify(plan)}`);
        }
        if (random() < 0.15) { proxy.blackout(300 + Math.floor(random() * 900)); story.push('blackout'); }
        const running = [];
        const steps = 2 + Math.floor(random() * 5);
        for (let step = 0; step < steps; step += 1) {
          const kind = pick(['login', 'login', 'disconnect', 'probe', 'probe', 'expire', 'revoke']);
          story.push(kind);
          if (kind === 'login') running.push(login());
          else if (kind === 'disconnect') running.push(disconnect());
          else if (kind === 'probe') running.push(probe());
          else if (kind === 'expire') expireStoredAccess();
          else for (const grant of sc.grants) grant.dead = true;
          if (random() < 0.5) await wait(Math.floor(random() * 40));
        }
        await Promise.all(running);
        // Sign in while whatever was lost is still on its way back. Not
        // `noMoreLosses()` first: a statement being held back has to stay held.
        const early = random() < 0.5 ? await login() : null;
        if (early) story.push(`early login ${early.ok}`);
        await wait(1300);
        await settle();
        const settledAs = await account();
        if (early?.ok && settledAs !== 'row, not stamped') story.push('EARLY LOGIN LOST');
        // Whatever happened, the person can sign in and stay signed in.
        const signedIn = await login();
        await wait(1200);
        const endedAs = await account();
        clearAuthCache();
        const works = (await probe()).status;
        const bad = !CONSISTENT.includes(settledAs) || story.includes('EARLY LOGIN LOST') || !signedIn.ok || endedAs !== 'row, not stamped' || works !== 200 || judgedAlive.length > 0;
        if (bad) failures.push(`round ${round}: settled as "${settledAs}", login ${signedIn.ok}, ended as "${endedAs}", request ${works}, judged alive ${judgedAlive.length}: ${story.join(', ')}`);
        judgedAlive = [];
        sc.expired.clear();
      }
      expect(failures).toEqual([]);
    }, ROUNDS * 20_000 + 60_000);
  });
});
