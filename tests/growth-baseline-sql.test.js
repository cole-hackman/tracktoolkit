import { jest } from '@jest/globals';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// docs/plans/growth/baseline.sql repeats, as text, the write actions and the
// success statuses the code defines, and it is run by hand against production.
// This fails when they drift, or when the file could write. The numbers it
// returns are checked in growth-baseline.integration.test.js.

jest.unstable_mockModule('../server/lib/prisma.js', () => ({ default: {} }));

const { WRITE_ACTIONS, SUCCESS_STATUSES } = await import('../server/lib/experiments.js');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sql = readFileSync(join(root, 'docs/plans/growth/baseline.sql'), 'utf8');

const setting = (name) => sql.match(new RegExp(`^\\\\set ${name} (\\S+)$`, 'm'))[1].split(',');

describe('docs/plans/growth/baseline.sql', () => {
  test('uses exactly the code’s write actions, each with a tool', () => {
    const pairs = setting('write_tools').map((p) => p.split(':'));
    expect(pairs.map(([action]) => action).sort()).toEqual([...WRITE_ACTIONS].sort());
    expect(pairs.every(([, tool]) => !!tool)).toBe(true);
  });

  test('uses the code’s success statuses', () => {
    expect(setting('ok_statuses')).toEqual([...SUCCESS_STATUSES]);
  });

  test('every query is named, echoed, and says what it cannot see', () => {
    const blocks = sql.split(/^-- name: /m).slice(1);
    expect(blocks.length).toBe(11);
    for (const block of blocks) {
      const name = block.split('\n')[0];
      expect(block).toContain(`\\echo '## ${name}'`);
      expect(`${name}: ${block.includes('Cannot see:')}`).toBe(`${name}: true`);
    }
  });

  test('runs in a read-only transaction and holds no writing statement', () => {
    expect(sql).toContain('BEGIN TRANSACTION READ ONLY;');
    expect(sql.trimEnd().endsWith('ROLLBACK;')).toBe(true);
    const statements = sql
      .replace(/--.*$/gm, '')
      .replace(/^\\.*$/gm, '')
      .replace(/'[^']*'/g, "''");
    expect(statements.match(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|COPY|COMMIT)\b/i)).toBeNull();
  });
});
