#!/usr/bin/env node
// How many people an experiment needs, and how long it has to enrol.
//
//   node docs/plans/growth/power.js --baseline 0.64 --effect 0.10 --arrivals 8 --limit-days 90
//
//   --baseline    rate in the control arm, as a decimal
//   --effect      smallest absolute change worth detecting (10 points = 0.10)
//   --arrivals    ELIGIBLE accounts (or visitors) per day, both arms together
//   --limit-days  longest enrolment you are willing to run; longer = "pilot"
//
// Two-sided test, alpha 0.05, power 0.80, two equal arms: sampleSizePerArm in
// server/lib/experiment-stats.js. Enrolment is in whole weeks, so every
// weekday is in it equally often, and never under 14 days. The outcome window
// (7 or 14 days, say) comes after enrolment and is not part of the figure.

import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sampleSizePerArm } from '../../../server/lib/experiment-stats.js';

export const MIN_DAYS = 14;

export function plan({ baseline, effect, arrivals, limitDays }) {
  if (!(arrivals > 0)) throw new RangeError('arrivals must be above 0');
  if (!(limitDays > 0)) throw new RangeError('limit-days must be above 0');
  const perArm = sampleSizePerArm(baseline, effect);
  const daysNeeded = (2 * perArm) / arrivals;
  const enrolmentDays = Math.max(MIN_DAYS, Math.ceil(daysNeeded / 7) * 7);
  return { perArm, daysNeeded, enrolmentDays, pilot: enrolmentDays > limitDays };
}

function main(argv) {
  const names = ['baseline', 'effect', 'arrivals', 'limit-days'];
  const { values } = parseArgs({ args: argv, options: Object.fromEntries(names.map((n) => [n, { type: 'string' }])) });
  const missing = names.filter((n) => !values[n]?.trim());
  if (missing.length) throw new Error(`missing ${missing.map((n) => `--${n}`).join(', ')}`);
  const [baseline, effect, arrivals, limitDays] = names.map((n) => Number(values[n]));
  const result = plan({ baseline, effect, arrivals, limitDays });
  console.log(`per arm: ${result.perArm} (${2 * result.perArm} in total)`);
  console.log(`days of arrivals needed: ${result.daysNeeded.toFixed(1)}`);
  console.log(`enrolment: ${result.enrolmentDays} days (${result.enrolmentDays / 7} weeks)`);
  console.log(result.pilot
    ? `verdict: pilot (longer than the ${limitDays}-day limit; report an estimate, not a result)`
    : `verdict: can reach a result within the ${limitDays}-day limit`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`power: ${error.message}`);
    process.exit(1);
  }
}
