#!/usr/bin/env node
/**
 * Export a job trace from operation_logs: one JSON line per user-level job
 * (contract C8, docs/plans/job-platform/contracts/trace.schema.json).
 *
 *   TRACE_DATABASE_URL="$AZURE_PROD" node scripts/export-job-trace.mjs \
 *     --since 2026-12-23T00:00:00Z --until 2027-01-07T00:00:00Z --out job-trace.jsonl
 *
 * It reads inside a READ ONLY transaction and writes one local file. The file
 * holds no user id, SoundCloud id, track id or name: users and jobs are keyed
 * hashes. The key is made for this export and not kept, so two exports cannot
 * be joined; set TRACE_HASH_KEY (32 characters or more) to keep hashes stable
 * across exports.
 *
 * The job count it prints must equal the `job_count` row of
 * docs/sql/analysis-job-baseline.sql for the same window.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import pkg from '@prisma/client';
import { buildJobs, fetchTraceRows, summarizeJobs, toTraceLines } from '../server/lib/job-trace.js';

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if (!['--since', '--until', '--out'].includes(name) || argv[i + 1] === undefined) {
      fail('Usage: export-job-trace.mjs --since <ISO time> --until <ISO time> --out <file>');
    }
    args[name.slice(2)] = argv[i + 1];
  }
  return args;
}

function parseTime(text, name) {
  // A zone is required: a bare date would be read in the machine's own zone.
  if (typeof text !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(text) || Number.isNaN(Date.parse(text))) {
    fail(`--${name} must be an ISO-8601 time with a zone, for example 2026-12-23T00:00:00Z`);
  }
  return new Date(text);
}

const args = parseArgs(process.argv.slice(2));
const since = parseTime(args.since, 'since');
const until = parseTime(args.until, 'until');
if (!args.out) fail('--out <file> is required');
if (until <= since) fail('--until must be after --since');

const url = process.env.TRACE_DATABASE_URL;
if (!url) fail('Set TRACE_DATABASE_URL to the database to read. It is never printed.');
const suppliedKey = process.env.TRACE_HASH_KEY;
if (suppliedKey !== undefined && Buffer.byteLength(suppliedKey) < 32) {
  fail('TRACE_HASH_KEY must be at least 32 characters.');
}
const key = suppliedKey ?? randomBytes(32);

const prisma = new pkg.PrismaClient({ datasources: { db: { url } } });
try {
  const rows = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return fetchTraceRows(tx, since, until);
  }, { maxWait: 30_000, timeout: 120_000 });

  const jobs = buildJobs(rows);
  const lines = toTraceLines(jobs, key);
  writeFileSync(args.out, lines.length > 0 ? `${lines.join('\n')}\n` : '');
  console.log(JSON.stringify({
    since: since.toISOString(),
    until: until.toISOString(),
    out: args.out,
    ...summarizeJobs(jobs),
  }, null, 2));
} catch {
  // The error may quote the connection string; say only that it failed.
  fail('The export failed: the database could not be read. Nothing was written to it.');
} finally {
  await prisma.$disconnect().catch(() => {});
}
