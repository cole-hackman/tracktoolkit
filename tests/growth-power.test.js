import { execFileSync } from 'child_process';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { plan } from '../docs/plans/growth/power.js';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs/plans/growth/power.js');
const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' });
const args = (baseline, effect, arrivals, limit) =>
  ['--baseline', baseline, '--effect', effect, '--arrivals', arrivals, '--limit-days', limit];

describe('docs/plans/growth/power.js', () => {
  test('baseline 0.64, effect 0.10 needs 335 per arm', () => {
    expect(run(...args('0.64', '0.10', '8', '90'))).toContain('per arm: 335 (670 in total)');
  });

  test('baseline 0.0719, effect 0.00719 needs 21193 per arm', () => {
    expect(run(...args('0.0719', '0.00719', '500', '90'))).toContain('per arm: 21193 ');
  });

  test('enrolment is in whole weeks', () => {
    // 670 people at 26 a day is 25.8 days.
    expect(plan({ baseline: 0.64, effect: 0.1, arrivals: 26, limitDays: 90 }).enrolmentDays).toBe(28);
  });

  test('enrolment is never under 14 days', () => {
    expect(plan({ baseline: 0.64, effect: 0.1, arrivals: 10000, limitDays: 90 }).enrolmentDays).toBe(14);
  });

  test('says pilot only when the duration exceeds the limit', () => {
    // 670 at 8 a day is 83.75 days, so 84.
    expect(run(...args('0.64', '0.10', '8', '84'))).toContain('verdict: can reach a result');
    expect(run(...args('0.64', '0.10', '8', '83'))).toContain('verdict: pilot');
  });

  test('refuses a missing or impossible argument', () => {
    expect(() => run('--baseline', '0.64')).toThrow(/missing --effect, --arrivals, --limit-days/);
    expect(() => run(...args('0.64', '0.10', '0', '90'))).toThrow(/arrivals must be above 0/);
  });
});
