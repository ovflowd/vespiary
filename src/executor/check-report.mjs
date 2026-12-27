import { hash } from 'node:crypto';
import { relative, resolve } from 'node:path';

import { parser } from 'sax';
import { z } from 'zod';

import { scrubText } from '#core/scrub.mjs';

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

/** Reject contradictory counts even in otherwise well formed XML.
 * @param {Tests} tests - Descendant cases
 * @param {Record<string,string>} a - Suite attributes
 * @returns {boolean} Whether all declared counts agree */
function complete(tests, a) {
  const failures = tests.filter(t => t.status === 'failed').length;
  const skipped = tests.filter(t => t.status === 'skipped').length;
  const counts = {
    tests: tests.length,
    errors: 0,
    failures,
    skipped,
    pass: tests.length - failures - skipped,
    cancelled: 0,
    todo: 0,
    fail: failures,
  };
  return Object.entries(counts).every(
    ([key, count]) => a[key] === undefined || a[key] === String(count)
  );
}

/** @typedef {{name:string,a:Record<string,string>,start:number,body:string}} Tag */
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
function addTest({ tests, stack, place: { cwd, mask } }, a) {
  const file = a.file || stack.findLast(s => s.a.file)?.a.file || '';
  const path = relative(cwd, resolve(cwd, file)).replaceAll('\\', '/');
  requireReport(
    file &&
      path &&
      a.name?.trim() &&
      !/^\.\.(?:\/|$)|[^\S ]/.test(path) &&
      mask(path) === path &&
      scrubText(path, 400) === path
  );
  const names = [...stack.map(s => s.a.name), a.classname, a.name].filter(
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
  if (name === 'testsuite' || name === 'testsuites') {
    requireReport(!parent || suite);
  } else if (name === 'testcase') {
    requireReport(suite);
    addTest(report, a);
  } else if (name === 'failure' || name === 'skipped') {
    requireReport(parent === 'testcase' && tests.at(-1)?.status === 'passed');
  } else {
    requireReport(
      parent &&
        ['system-out', 'system-err', 'properties', 'property'].includes(name)
    );
  }
  stack.push({ name, a, start: tests.length, body: '' });
}

/** Compare failure messages without stack traces or checkout-specific paths.
 * @param {Report} report - Current document */
function leave({ tests, stack, place, reader }) {
  const tag = stack.pop();
  if (!tag) {
    throw new Error('Unexpected closing tag');
  }
  const { name, a, start, body } = tag;
  if (name === 'testsuites' || name === 'testsuite') {
    requireReport(complete(tests.slice(start), a));
  }
  const test = tests.at(-1);
  if (test && name === 'skipped') {
    test.status = 'skipped';
  }
  if (test && name === 'failure') {
    requireReport(!/\b(?:exitCode:\s*\d+|signal:\s*['"]?SIG[A-Z]+)/.test(body));
    requireReport(!/timeout|cancel|crash|signal|exitCode/i.test(a.type ?? ''));
    requireReport(reader !== 'node' || !a.type || a.type === 'testCodeFailure');
    const raw = a.message || body;
    const message = (
      place.tmp ? raw.replaceAll(`${place.tmp}/`, '<tmp>/') : raw
    )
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
    test.status = 'failed';
    test.message = hash('sha256', JSON.stringify([a.type, message]));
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

/** Read XML from stdout only. Node's junit reporter also emits a final summary.
 * @param {string} xml - Complete output
 * @param {'node'|'junit'} reader - Report format
 * @param {number|null} code - Command exit
 * @param {Place} place - Working directory and secret filter
 * @returns {Tests|undefined} Items, or no evidence on any ambiguity */
export function readTests(xml, reader, code, place) {
  if (
    ![0, 1].includes(code ?? -1) ||
    xml.includes('<!DOCTYPE') ||
    xml.includes('\uFFFD')
  ) {
    return;
  }
  const p = parser(true, { strictEntities: true });
  /** @type {Report} */
  const report = { tests: [], stack: [], place, reader };
  const { tests, stack } = report;
  /** @type {Record<string,string>} */
  const totals = {};
  /** @param {string} text - Node summary line */
  p.oncomment = text => {
    const m =
      /^\s*(tests|pass|fail|skipped|todo|cancelled|duration_ms) ([\d.]+)\s*$/.exec(
        text
      );
    if (m) {
      requireReport(!Object.hasOwn(totals, m[1]));
      totals[m[1]] = m[2];
    }
  };
  /** @param {string} text - Decoded failure body */
  const collect = text => {
    const tag = stack.at(-1);
    if (tag?.name === 'failure') {
      tag.body += text;
    }
  };
  Object.assign(p, { ontext: collect, oncdata: collect });
  /** @param { {name:string,attributes:Record<string,string>} } tag - New element */
  p.onopentag = tag => {
    enter(report, tag.name, tag.attributes);
  };
  /** Validate the completed element. */
  p.onclosetag = () => {
    leave(report);
  };
  try {
    p.write(xml).close();
  } catch {
    return;
  }
  if (
    reader === 'node' &&
    (!NODE_TOTALS.every(k => totals[k]) || !complete(tests, totals))
  ) {
    return;
  }
  if (
    stack.length ||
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
