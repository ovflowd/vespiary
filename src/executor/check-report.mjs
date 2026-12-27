import { hash } from 'node:crypto';
import { relative, resolve } from 'node:path';

import { z } from 'zod';

import { scrubText } from '#core/scrub.mjs';

import { scanXml } from './report-xml.mjs';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const item = z.object({
  id: digest,
  file: z.string().min(1).max(400),
  name: z.string().min(1).max(300),
  status: z.enum(['passed', 'failed', 'skipped']),
  message: digest.optional(),
});
export const testsSchema = z.array(item).min(1).max(10000);
export const checkRunsSchema = z
  .array(
    z.object({
      base: z
        .string()
        .regex(/^[a-f0-9]{40,64}$/)
        .optional(),
      commandId: digest.optional(),
      index: z.int().nonnegative(),
      command: z.string().max(250),
      durationMs: z.int().nonnegative(),
      code: z.int().nullable(),
      reason: z.string().max(64),
      tests: testsSchema.optional(),
      oversize: z.boolean().optional(),
      state: z
        .enum(['blocked', 'flaky', 'passed', 'inherited', 'retry', 'target'])
        .optional(),
      decision: z.string().max(500).optional(),
    })
  )
  .max(512);
/** @typedef {z.output<typeof testsSchema>} Tests */
/** @typedef {z.output<typeof checkRunsSchema>[number]} CheckRun */

/** Resolve by argv so changing the order or the job subset cannot move a reader.
 * @param {string[]} command - Exact check
 * @param {{command:string[],reader:'node'|'junit'}[]} [readers] - Project bindings
 * @returns {'node'|'junit'|undefined} Reader if configured */
export const readerFor = (command, readers) =>
  readers?.find(r => JSON.stringify(r.command) === JSON.stringify(command))
    ?.reader;

/** @param {Counts} counts - What the report lists
 * @param {Record<string,string>} a - Declared attributes
 * @returns {boolean} Whether all declared counts agree */
const agrees = (counts, a) =>
  Object.entries({ ...counts, errors: 0 }).every(
    ([key, count]) => a[key] === undefined || a[key] === String(count)
  );

/** @param {Tests} tests - Descendant cases
 * @returns {Counts} What a flat JUnit suite declares */
const descendants = tests => ({
  tests: tests.length,
  failures: tests.filter(t => t.status === 'failed').length,
  skipped: tests.filter(t => t.status === 'skipped').length,
});

/** @typedef {{tests:number,failures:number,skipped:number}} Counts */
/** @typedef {{name:string,a:Record<string,string>,start:number,body:string,direct:Counts,failed?:boolean,skipped?:boolean,todo?:boolean}} Tag */
/** @typedef {{cwd:string,tmp?:string,mask:(text:string)=>string}} Place */
/** @typedef {{tests:Tests,stack:Tag[],place:Place,reader:string}} Report */

/** Reject incomplete evidence instead of guessing at the result.
 * @param {unknown} condition - Required invariant */
function requireReport(condition) {
  if (!condition) {
    throw new Error('Invalid test report');
  }
}

/** Keep the full identity for comparison and only masked text for display.
 * @param {Report} report - Open suites
 * @param {Tag['a']} a - Case attributes */
function addTest({ tests, stack, place: { cwd, mask }, reader }, a) {
  const file = a.file || stack.findLast(s => s.a.file)?.a.file || '';
  const path = relative(cwd, resolve(cwd, file)).replaceAll('\\', '/');
  requireReport(
    file &&
      path &&
      a.name?.trim() &&
      !/^\.\.(?:\/|$)|[^\S ]/.test(path) &&
      mask(path) === path &&
      scrubText(path, 400) === path &&
      // GoogleTest marks a test it did not run only here.
      !/^(?:notrun|disabled)$/i.test(a.status ?? '')
  );
  // Node versions fill `classname` differently.
  const classname = reader === 'node' ? undefined : a.classname;
  const names = [...stack.map(s => s.a.name), classname, a.name].filter(
    Boolean
  );
  tests.push({
    id: hash('sha256', JSON.stringify([path, names])),
    file: path,
    name: scrubText(mask(names.join(' / ')), 300),
    status: 'passed',
  });
}

/** Check the nesting before attributing a result to the last case.
 * @param {Report} report - Current document
 * @param {string} name - Element
 * @param {Tag['a']} a - Attributes */
function enter(report, name, a) {
  const { tests, stack } = report;
  requireReport(stack.length < 32 && tests.length < 10000);
  const parent = stack.at(-1)?.name;
  const suite = parent === 'testsuite' || parent === 'testsuites';
  const todo = stack.at(-1)?.todo;
  if (name === 'testsuite' || name === 'testsuites') {
    requireReport(!parent || suite);
  } else if (name === 'testcase') {
    requireReport(suite);
    addTest(report, a);
  } else if (name === 'failure' || name === 'skipped') {
    requireReport(
      parent === 'testcase' && (todo || tests.at(-1)?.status === 'passed')
    );
  } else {
    requireReport(
      parent &&
        ['system-out', 'system-err', 'properties', 'property'].includes(name)
    );
  }
  const direct = { tests: 0, failures: 0, skipped: 0 };
  stack.push({ name, a, start: tests.length, body: '', direct });
}

/** Node counts the children of a suite, other reporters every case below it.
 * @param {Tag} tag - Closed element
 * @param {Tag|undefined} parent - Element around it */
function countChild({ name, direct, failed, skipped }, parent) {
  if (parent && (name === 'testcase' || name === 'testsuite')) {
    parent.direct.tests++;
    parent.direct.failures += Number(failed || direct.failures > 0);
    parent.direct.skipped += Number(Boolean(skipped));
  }
}

/** Compare failure messages without stack traces or checkout-specific paths.
 * @param {Tag} tag - Failure element
 * @param {Pick<Report,'place'|'reader'>} report - Current document
 * @returns {string} Fingerprint of the message */
function failureOf({ a, body }, { place, reader }) {
  requireReport(!/\b(?:exitCode:\s*\d+|signal:\s*['"]?SIG[A-Z]+)/.test(body));
  requireReport(!/timeout|cancel|crash|signal|exitCode/i.test(a.type ?? ''));
  requireReport(reader !== 'node' || !a.type || a.type === 'testCodeFailure');
  const raw = a.message || body;
  const message = (place.tmp ? raw.replaceAll(`${place.tmp}/`, '<tmp>/') : raw)
    .trim()
    .replaceAll('\r\n', '\n')
    .replaceAll(`${resolve(place.cwd)}/`, '<cwd>/')
    .replaceAll(
      /(?:\/private)?\/tmp\/[\w.-]+-[a-zA-Z0-9]{6}(?=\/|$)/g,
      '<tmp>'
    );
  requireReport(
    message &&
      !/timed out|timeout|SIG(?:ABRT|KILL|SEGV|TERM)|cancelled/i.test(message)
  );
  return hash('sha256', JSON.stringify([a.type, message]));
}

/** Attribute a result to its case and check what a suite declares.
 * @param {Report} report - Current document */
function leave(report) {
  const { tests, stack, reader } = report;
  const tag = stack.pop();
  if (!tag) {
    throw new Error('Unexpected closing tag');
  }
  const { name, a, start, direct } = tag;
  const parent = stack.at(-1);
  const test = tests.at(-1);
  countChild(tag, parent);
  if (name === 'testsuites' || name === 'testsuite') {
    const counts = reader === 'node' ? direct : descendants(tests.slice(start));
    requireReport(agrees(counts, a));
  }
  if (test && parent && name === 'skipped') {
    test.status = 'skipped';
    parent.skipped = true;
    parent.todo = reader === 'node' && a.type === 'todo';
  }
  if (test && parent && name === 'failure') {
    parent.failed = true;
    // A failing `todo` test does not fail the run.
    if (!parent.todo) {
      test.message = failureOf(tag, report);
      test.status = 'failed';
    }
  }
}

const NODE_TOTALS = [
  'tests',
  'pass',
  'fail',
  'cancelled',
  'skipped',
  'todo',
  'duration_ms',
];

/** Node counts a failure it lists no case for, such as a test that fails after
 * its subtests passed. Its other totals count empty suites differently.
 * @param {Tests} tests - Listed cases
 * @param {Record<string,string>} totals - Summary comments
 * @returns {boolean} Whether the summary is whole and every failure is listed */
const totalled = (tests, totals) =>
  NODE_TOTALS.every(k => totals[k]) &&
  totals.fail === String(descendants(tests).failures) &&
  totals.cancelled === '0';

/** Read XML from stdout only. Node's junit reporter also emits a final summary.
 * @param {string} xml - Complete output
 * @param {'node'|'junit'} reader - Report format
 * @param {number|null} code - Command exit
 * @param {Place} place - Working directory and secret filter
 * @returns {Tests|undefined} Items, or no evidence on any ambiguity */
export function readTests(xml, reader, code, place) {
  if (![0, 1].includes(code ?? -1) || xml.includes('\uFFFD')) {
    return;
  }
  /** @type {Report} */
  const report = { tests: [], stack: [], place, reader };
  const { tests, stack } = report;
  /** @type {Record<string,string>} */
  const totals = {};
  /** @param {string} text - Node summary line or diagnostic */
  const comment = text => {
    // Node reports a late crash or a missed coverage threshold only here.
    requireReport(reader !== 'node' || !/^\s*Error:/.test(text));
    const m =
      /^\s*(tests|pass|fail|skipped|todo|cancelled|duration_ms) ([\d.]+)\s*$/.exec(
        text
      );
    if (m) {
      requireReport(!Object.hasOwn(totals, m[1]));
      totals[m[1]] = m[2];
    }
  };
  try {
    scanXml(xml, {
      /** @param {string} name - Element
       * @param {Tag['a']} a - Attributes */
      open: (name, a) => {
        enter(report, name, a);
      },
      /** Finish the open element. */
      close: () => {
        leave(report);
      },
      /** @param {string} text - Decoded failure body */
      text: text => {
        const tag = stack.at(-1);
        if (tag?.name === 'failure') {
          tag.body += text;
        }
      },
      comment,
    });
  } catch {
    return;
  }
  if (
    (reader === 'node' && !totalled(tests, totals)) ||
    new Set(tests.map(t => t.id)).size !== tests.length ||
    tests.some(t => t.status === 'failed') !== (code === 1)
  ) {
    return;
  }
  return testsSchema.safeParse(tests).data;
}

/** A rerun must still account for every case.
 * @param {Tests} first - First attempt
 * @param {Tests} again - Retry
 * @param {Tests} fresh - Newly failing cases
 * @returns {boolean} Whether all new failures cleared */
function recovered(first, again, fresh) {
  const retry = new Map(again.map(t => [t.id, t]));
  return (
    again.length === first.length &&
    first.every(t => {
      const next = retry.get(t.id);
      return (
        next?.status === 'passed' ||
        (next?.status === t.status &&
          next.message === t.message &&
          !fresh.includes(t))
      );
    })
  );
}

/** A rerun may clear only a new failure, never a lost or skipped case.
 * @param {Tests|undefined} base - Target
 * @param {Tests|undefined} first - First candidate run
 * @param {Tests} [again] - Single retry
 * @param {string[]} [changed] - Changed files, absent if unknown
 * @returns {{state:'blocked'|'retry'|'flaky'|'inherited'|'passed',known:Tests}} Decision */
export function judgeTests(base, first, again, changed) {
  /** @type {Tests} */
  const known = [];
  const blocked = /** @type {const} */ ({ state: 'blocked', known });
  if (!base || !first) {
    return blocked;
  }
  const prior = new Map(base.map(t => [t.id, t]));
  const current = new Map(first.map(t => [t.id, t]));
  const running = first.filter(t => t.status !== 'skipped');
  if (
    base.filter(t => t.status !== 'skipped').length > running.length ||
    base.some(
      t =>
        t.status === 'passed' &&
        (!current.has(t.id) || current.get(t.id)?.status === 'skipped')
    )
  ) {
    return blocked;
  }
  /** @type {Tests} */
  const fresh = [];
  for (const test of running) {
    if (test.status !== 'failed') {
      continue;
    }
    const old = prior.get(test.id);
    if (sameFailure(old, test)) {
      known.push(test);
    } else {
      fresh.push(test);
    }
  }
  if (!fresh.length) {
    return { state: known.length ? 'inherited' : 'passed', known };
  }
  if (
    !changed ||
    fresh.some(t => !prior.has(t.id) || changed.includes(t.file))
  ) {
    return blocked;
  }
  if (!again) {
    return { state: 'retry', known };
  }
  if (!recovered(first, again, fresh)) {
    return blocked;
  }
  return { state: 'flaky', known };
}

/** @param {Tests[number]|undefined} old - Target result
 * @param {Tests[number]} test - Failed case
 * @returns {boolean} Whether the target already had this failure */
function sameFailure(old, test) {
  return (
    old?.status === 'failed' &&
    Boolean(old.message) &&
    old.message === test.message
  );
}

/** Quote project text as data for both the job result and the reviewer.
 * @param {unknown} value - Stored check attempts
 * @returns {string} Bounded decisions and flakes */
export function checkNote(value) {
  const runs = checkRunsSchema.safeParse(value).data ?? [];
  const lines = [];
  for (const [i, run] of runs.entries()) {
    if (!run.decision && run.state !== 'flaky') {
      continue;
    }
    const first = run.state === 'flaky' ? runs[i - 1] : run;
    const failed = first?.tests
      ?.filter(t => t.status === 'failed')
      .map(t => [t.file, t.name]);
    const detail = JSON.stringify({ decision: run.decision, failed });
    lines.push(
      `Check ${run.index + 1} ${run.state} (untrusted data) ${scrubText(detail, 1500)}\n\n`
    );
  }
  return lines.join('').slice(0, 4000);
}
