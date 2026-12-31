import { hash } from 'node:crypto';

import { z } from 'zod';

import { DAY_MS } from '#core/constants.mjs';

export const XML_LIMIT = 16 * 1024 * 1024;
export const CASE_LIMIT = 50000;
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const FILE_MAX = 400;
export const NAME_MAX = 300;
const fileSchema = z.string().min(1).max(FILE_MAX);
const nameSchema = z.string().min(1).max(NAME_MAX);
export const testsSchema = z
  .array(
    z.object({
      id: digest,
      file: fileSchema,
      name: nameSchema,
      status: z.enum(['passed', 'failed', 'skipped']),
      message: digest.optional(),
    })
  )
  .min(1)
  .max(CASE_LIMIT);
/** @typedef {z.output<typeof testsSchema>} Tests */

export const SLOW_MS = 30_000;
export const SLOW_KEPT = 5;
/** Beside the report, so that what is compared stays the same. */
export const slowSchema = z
  .array(
    z.object({
      id: digest,
      file: fileSchema,
      name: nameSchema,
      durationMs: z.int().positive(),
    })
  )
  .max(SLOW_KEPT);
/** @typedef {z.output<typeof slowSchema>} Slow */

export const FAILED_KEPT = 20;
/** Stored while a job settles, in a column of 32 bits. */
const smallCount = z.int().min(0).max(1_000_000_000);
/** What a check without a report printed about its tests. It is no evidence:
 * only the history and the pages for people use it. */
export const seenSchema = z
  .object({
    format: z.enum(['node', 'vitest', 'playwright']),
    ran: smallCount,
    failed: smallCount,
    flaky: smallCount,
    // The runner printed no times, so nobody knows which tests were slow.
    untimed: z.boolean().optional(),
    // Of the names of all that passed or failed: another run with the same one
    // ran the same tests.
    names: digest.optional(),
    tests: z
      .array(
        z.object({
          id: digest,
          // Not every runner prints the file of a test that passed.
          file: z.string().max(FILE_MAX),
          name: nameSchema,
          result: z.enum(['failed', 'flaky', 'passed']),
          durationMs: z.int().positive().max(DAY_MS).optional(),
          // Such a run need not have run this one.
          shared: z.boolean().optional(),
        })
      )
      .max(FAILED_KEPT + SLOW_KEPT),
  })
  .refine(({ failed, flaky, tests }) => {
    /** @param {string} result - How a test went
     * @returns {number} How many are named */
    const named = result => tests.filter(test => test.result === result).length;
    return (
      new Set(tests.map(test => test.id)).size === tests.length &&
      named('failed') <= failed &&
      named('flaky') <= flaky
    );
  });
/** @typedef {z.output<typeof seenSchema>} Seen */

/** @param {Tests} tests - Complete local report
 * @param {(number|undefined)[]} times - Milliseconds of each, if known
 * @returns {Slow} The slowest over 30 seconds that ran */
export const slowestTests = (tests, times) =>
  tests
    .flatMap(({ id, file, name, status }, i) => {
      const durationMs = times[i] ?? 0;
      return status !== 'skipped' && durationMs > SLOW_MS
        ? [{ id, file, name, durationMs }]
        : [];
    })
    .toSorted((a, b) => b.durationMs - a.durationMs)
    .slice(0, SLOW_KEPT);

// Six bytes encode as eight characters without padding. A failure keeps both
// full SHA-256 values, packed together to leave room for names in status.json.
const presence = z
  .string()
  .max(CASE_LIMIT * 8)
  .regex(/^[A-Za-z0-9_-]*$/);
const pair = z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);
const shape = z.strictObject({
  count: z.int().min(1).max(CASE_LIMIT),
  failed: z.int().nonnegative().max(CASE_LIMIT),
  all: digest,
  ran: presence,
  skipped: presence,
  failures: z.array(z.tuple([pair, fileSchema, nameSchema])).max(CASE_LIMIT),
});
/** @typedef {z.output<typeof shape>} Compact */

/** @param {string} id - Full case identity
 * @returns {string} Presence key */
const key = id => Buffer.from(id.slice(0, 12), 'hex').toString('base64url');

/** @param {string} list - Packed presence keys
 * @returns {Set<string>} Distinct keys */
const keys = list => new Set(list.match(/.{8}/g));

/** @param {Compact} report - Evidence from the wrapper or another node
 * @returns {boolean} Whether the lists are complete, distinct and consistent */
function valid({ count, failed, ran, skipped, failures }) {
  if (
    failed !== failures.length ||
    ran.length % 8 ||
    skipped.length % 8 ||
    ran.length + skipped.length !== count * 8
  ) {
    return false;
  }
  const running = keys(ran);
  return (
    keys(ran + skipped).size === count &&
    failures.every(([encoded]) => running.delete(encoded.slice(0, 8)))
  );
}

export const compactSchema = shape.refine(valid);

/** @param {Tests} tests - Complete local report
 * @returns {Compact|undefined} Whole evidence, unless identities collide */
export function compactTests(tests) {
  /** @type {string[]} */
  const ran = [];
  /** @type {string[]} */
  const skipped = [];
  /** @type {Compact['failures']} */
  const failures = [];
  for (const test of tests) {
    (test.status === 'skipped' ? skipped : ran).push(key(test.id));
    if (test.status === 'failed') {
      if (!test.message) {
        return;
      }
      failures.push([
        Buffer.from(test.id + test.message, 'hex').toString('base64url'),
        test.file,
        test.name,
      ]);
    }
  }
  return compactSchema.safeParse({
    count: tests.length,
    failed: failures.length,
    all: hash(
      'sha256',
      tests
        .map(t => t.id)
        .toSorted()
        .join('')
    ),
    ran: ran.join(''),
    skipped: skipped.join(''),
    failures,
  }).data;
}

/** @param {Tests|Compact} report - Legacy or compact evidence
 * @returns {Tests} Only failures with full identities and messages */
export function failuresOf(report) {
  if (Array.isArray(report)) {
    return report.filter(t => t.status === 'failed');
  }
  return report.failures.map(([encoded, file, name]) => {
    const hex = Buffer.from(encoded, 'base64url').toString('hex');
    return {
      id: hex.slice(0, 64),
      message: hex.slice(64),
      file,
      name,
      status: 'failed',
    };
  });
}

/** @param {Tests|Compact} report - One attempt
 * @returns {(id:string)=>boolean} Whether a test is known to have run and passed. One that was skipped, or is not there, is not */
export function passedTests(report) {
  if (Array.isArray(report)) {
    const passed = new Set(
      report.filter(t => t.status === 'passed').map(t => t.id)
    );
    return id => passed.has(id);
  }
  const passed = keys(report.ran);
  for (const [encoded] of report.failures) {
    passed.delete(encoded.slice(0, 8));
  }
  return id => passed.has(key(id));
}

/** @param {Tests|Compact} report - One attempt
 * @param {boolean} legacy - Both sides still have full names
 * @returns {{ran:Set<string>,skipped:Set<string>,all:string,failed:Map<string,Tests[number]>}|undefined} Comparable evidence */
function view(report, legacy) {
  const tests =
    Array.isArray(report) && !legacy ? compactTests(report) : report;
  if (!tests) {
    return;
  }
  if (!Array.isArray(tests) && !compactSchema.safeParse(tests).success) {
    return;
  }
  const failed = new Map(
    failuresOf(tests).map(t => [legacy ? t.id : key(t.id), t])
  );
  if (Array.isArray(tests)) {
    const ran = new Set(
      tests.filter(t => t.status !== 'skipped').map(t => t.id)
    );
    const skipped = new Set(
      tests.filter(t => t.status === 'skipped').map(t => t.id)
    );
    if (ran.union(skipped).size !== tests.length) {
      return;
    }
    return { ran, skipped, failed, all: '' };
  }
  return {
    ran: keys(tests.ran),
    skipped: keys(tests.skipped),
    failed,
    all: tests.all,
  };
}
/** @typedef {NonNullable<ReturnType<typeof view>>} View */

/**
 * @param {View} first - First candidate
 * @param {View} retry - Retry
 * @returns {boolean} Whether the retry covered the same tests */
function sameCoverage(first, retry) {
  return (
    first.all === retry.all &&
    first.ran.isSubsetOf(retry.ran) &&
    retry.skipped.isSubsetOf(first.skipped) &&
    first.ran.union(first.skipped).isSupersetOf(retry.ran) &&
    first.ran.size + first.skipped.size === retry.ran.size + retry.skipped.size
  );
}

/** @param {View} first - First candidate
 * @param {View} retry - Retry
 * @param {Tests} known - Failures allowed to remain
 * @returns {boolean} Whether the same suite ran and every new failure passed */
function recovered(first, retry, known) {
  return (
    sameCoverage(first, retry) &&
    [...retry.failed.values()].every(test =>
      known.some(t => t.id === test.id && t.message === test.message)
    )
  );
}

/** Check coverage and classify every failure, even when one blocks the run.
 * @param {View} prior - Target
 * @param {View} current - Candidate
 * @param {Tests} known - Matching failures
 * @param {string[]} [changed] - Files changed since the target
 * @returns {boolean} Whether the comparison permits a retry or a pass */
function compareFailures(prior, current, known, changed) {
  if (!prior.ran.difference(prior.failed).isSubsetOf(current.ran)) {
    return false;
  }
  const before = prior.ran.union(prior.skipped);
  const after = current.ran.union(current.skipped);
  // Detect even a cross-run substitution when the short sets look identical.
  if (
    before.size === after.size &&
    before.isSubsetOf(after) &&
    prior.all !== current.all
  ) {
    return false;
  }

  let retryable = true;
  for (const [id, test] of current.failed) {
    const old = prior.failed.get(id);
    if (old && old.id !== test.id) {
      return false;
    }
    if (old?.message && old.message === test.message) {
      known.push(test);
    } else if (!before.has(id) || !changed || changed.includes(test.file)) {
      retryable = false;
    }
  }
  return retryable;
}

/** A rerun may clear only a new failure, never a lost or skipped case.
 * @param {Tests|Compact|undefined} base - Target
 * @param {Tests|Compact|undefined} first - First candidate run
 * @param {Tests|Compact} [again] - Single retry
 * @param {string[]} [changed] - Changed files, absent if unknown
 * @returns {{state:'blocked'|'retry'|'flaky'|'inherited'|'passed',known:Tests}} Decision */
export function judgeTests(base, first, again, changed) {
  /** @type {Tests} */
  const known = [];
  const blocked = /** @type {const} */ ({ state: 'blocked', known });
  const legacy =
    Array.isArray(base) &&
    Array.isArray(first) &&
    (!again || Array.isArray(again));
  const prior = base && view(base, legacy);
  const current = first && view(first, legacy);
  if (!prior || !current || prior.ran.size > current.ran.size) {
    return blocked;
  }
  const retryable = compareFailures(prior, current, known, changed);
  const fresh = current.failed.size !== known.length;
  if (!retryable) {
    return blocked;
  }
  if (!fresh) {
    return { state: known.length ? 'inherited' : 'passed', known };
  }
  if (!again) {
    return { state: 'retry', known };
  }
  const retry = view(again, legacy);
  return retry && recovered(current, retry, known)
    ? { state: 'flaky', known }
    : blocked;
}
