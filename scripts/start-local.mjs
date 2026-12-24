#!/usr/bin/env node
// Start the real app against a throwaway Postgres, with no real accounts.
//
//   node scripts/start-local.mjs            serve until Ctrl-C
//   node scripts/start-local.mjs --smoke    start, check over HTTP, stop
//
// The database lives in a temp folder and listens on a Unix socket only.
// The server runs from that folder (so it finds no .env), with dummy
// credentials, and cannot open a connection to anything but this machine
// (start-local-offline.mjs). PORT defaults to 4310.
//
// Needs a Postgres server install on PATH, `npm ci` done, and for pages (not
// just the API) a built frontend: npm --prefix frontend-UI run build

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encrypt } from '../server/lib/crypto.js';
import { signSession } from '../server/lib/session.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4310);
const BASE = `http://localhost:${PORT}`;
const SMOKE = process.argv.includes('--smoke');
const SESSION_SECRET = 's'.repeat(36);
const ENCRYPTION_KEY = 'e'.repeat(32);

const portFree = () => new Promise((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(PORT, () => probe.close(() => resolve(true)));
});
if (!(await portFree())) {
  console.error(`start-local: port ${PORT} is taken. Set PORT to another one.`);
  process.exit(1);
}

// initdb and pg_ctl must sit next to the server binary. Homebrew's libpq ships
// an initdb without one, so look beside `postgres` rather than trusting PATH.
const pgBin = process.env.PATH.split(delimiter).find((d) => existsSync(join(d, 'postgres')));
if (!pgBin) {
  console.error('start-local: no `postgres` on PATH (macOS: brew install postgresql@17).');
  process.exit(1);
}
const pg = (name) => join(pgBin, name);
const dir = mkdtempSync(join(tmpdir(), 'tt-local-'));
const data = join(dir, 'pg');
const log = join(dir, 'server.log');
const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], ...options });
const sql = (input) =>
  run(pg('psql'), ['-h', dir, '-U', 'verify', '-d', 'postgres', '-q', '-v', 'ON_ERROR_STOP=1'], { input });

let server;
let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  server?.kill();
  try {
    run(pg('pg_ctl'), ['-D', data, '-m', 'immediate', 'stop']);
  } catch {
    // never started
  }
  rmSync(dir, { recursive: true, force: true });
}
process.on('exit', stop);
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

run(pg('initdb'), ['-D', data, '-U', 'verify', '-A', 'trust', '-E', 'UTF8']);
try {
  // LC_ALL: with no locale set, Postgres on macOS refuses to start.
  run(pg('pg_ctl'), ['-D', data, '-l', join(dir, 'pg.log'), '-o', `-k ${dir} -c listen_addresses=''`, '-w', 'start'], {
    env: { ...process.env, LC_ALL: 'C' },
  });
} catch (error) {
  console.error(`start-local: Postgres did not start:\n${readFileSync(join(dir, 'pg.log'), 'utf8')}`);
  throw error;
}

// SQL generated from the Prisma schema, applied only to the database above.
const DATABASE_URL = `postgresql://verify@localhost/postgres?host=${encodeURIComponent(dir)}`;
sql(run(join(ROOT, 'node_modules/.bin/prisma'), [
  'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(ROOT, 'prisma/schema.prisma'), '--script',
]));

// One made-up user (also the admin) holding made-up tokens.
const token = () => encrypt('not-a-real-token', ENCRYPTION_KEY);
sql(`
  INSERT INTO users (id, "soundcloudId", username, "updatedAt")
    VALUES ('local-user', 1, 'local-tester', now());
  INSERT INTO tokens (id, "userId", encrypted, refresh, "expiresAt", "updatedAt")
    VALUES ('local-token', 'local-user', '${token()}', '${token()}', now() + interval '1 day', now());
`);
// URL-encoded so it can be pasted into curl or document.cookie as it is.
const session = encodeURIComponent(signSession(
  JSON.stringify({ userId: 'local-user', soundcloudId: 1, username: 'local-tester', iat: Date.now() }),
  SESSION_SECRET,
));

const out = openSync(log, 'a');
server = spawn(
  process.execPath,
  ['--import', pathToFileURL(join(ROOT, 'scripts/start-local-offline.mjs')).href, join(ROOT, 'server/index.js')],
  {
    cwd: dir,
    stdio: ['ignore', out, out],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: String(PORT),
      APP_URL: BASE,
      DATABASE_URL,
      SESSION_SECRET,
      ENCRYPTION_KEY,
      SOUNDCLOUD_CLIENT_ID: 'local-client-id',
      SOUNDCLOUD_CLIENT_SECRET: 'local-client-secret',
      SOUNDCLOUD_REDIRECT_URI: `${BASE}/api/auth/callback`,
      ADMIN_IDS: '1',
      RETENTION_ENABLED: 'false',
    },
  },
);
server.on('exit', (code) => {
  if (stopped) return;
  console.error(`start-local: the server exited (${code}):\n${readFileSync(log, 'utf8')}`);
  process.exit(1);
});

let ready = false;
for (let i = 0; i < 100 && !ready; i++) {
  await new Promise((resolve) => setTimeout(resolve, 200));
  ready = await fetch(`${BASE}/health`).then((r) => r.ok, () => false);
}
if (!ready) {
  console.error(`start-local: no answer on /health:\n${readFileSync(log, 'utf8')}`);
  process.exit(1);
}

if (!SMOKE) {
  console.log(`start-local: ready at ${BASE}`);
  console.log(`  server log: ${log}`);
  console.log(`  signed in:  curl -b 'session=${session}' ${BASE}/api/auth/me`);
  console.log(`  browser:    open ${BASE}, run document.cookie = 'session=${session}; path=/' and reload`);
  console.log('  Ctrl-C stops it and deletes the database.');
} else {
  const signedIn = { Cookie: `session=${session}` };
  const post = (headers) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: '{}',
  });
  const checks = [
    ['health', '/health', {}, 200],
    ['signed out is refused', '/api/auth/me', {}, 401],
    ['forged cookie is refused', '/api/auth/me', { headers: { Cookie: 'session=a.b' } }, 401],
    ['signed in reads the database', '/api/auth/me', { headers: signedIn }, 200],
    ['export reads every table', '/api/auth/export', { headers: signedIn }, 200],
    ['admin stats run their SQL', '/api/admin/stats', { headers: signedIn }, 200],
    ['empty body is refused', '/api/playlists/merge', post(signedIn), 400],
    ['foreign origin is refused', '/api/playlists/merge', post({ ...signedIn, Origin: 'https://example.com' }), 403],
  ];
  if (existsSync(join(ROOT, 'frontend-UI/out'))) {
    checks.push(['landing page is served', '/', {}, 200], ['login page is served', '/login/', {}, 200]);
  } else {
    console.log('start-local: no frontend-UI/out, pages not checked');
  }

  let failed = 0;
  for (const [name, path, options, want] of checks) {
    const got = (await fetch(BASE + path, options)).status;
    if (got !== want) failed++;
    console.log(`${got === want ? 'ok  ' : 'FAIL'} ${name}: ${path} -> ${got}${got === want ? '' : ` (wanted ${want})`}`);
  }
  if (failed) console.error(readFileSync(log, 'utf8'));
  console.log(`start-local: ${checks.length - failed} of ${checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
