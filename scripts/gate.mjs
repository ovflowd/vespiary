import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { format, parseArgs } from 'node:util';

import { z } from 'zod';

import { shortDirectory, tempDirectory } from '#test/temp.mjs';

import {
  command,
  quickNote,
  selection,
  SUITE_TIMEOUT_MINUTES,
} from './affected.mjs';
import { fileSummary, unfinished } from './gate-progress.mjs';

/** @import { SpawnSyncReturns } from 'node:child_process' */

/**
 * @param {unknown[]} args - Diagnostics for stderr
 * @returns {boolean}
 * Whether stderr can accept another write without waiting for drain.
 */
const diagnose = (...args) => process.stderr.write(`${format(...args)}\n`);
/**
 * @param {string} line - Summary output
 * @returns {boolean}
 * Whether stdout can accept another write without waiting for drain.
 */
const printLine = line => process.stdout.write(`${line}\n`);

const steps = [
  'changesets',
  'format:check',
  'lint',
  'typecheck',
  'lint:md',
  'docs:api',
  'test',
  'test:storybook',
];
const text = z.string().trim().min(1);
export const exceptions = z.array(
  z
    .strictObject({
      step: z.enum(['test', 'test:storybook']),
      id: text,
      reason: text,
      issue: text.optional(),
      date: z.iso.date().optional(),
    })
    .refine(entry => entry.issue || entry.date, 'Supply an issue or date')
);
const report = z.object({
  failures: z.array(text),
  skipped: z.array(z.object({ id: text, reason: text })),
  complete: z.boolean(),
  blocked: z.boolean(),
});

/**
 * Only a completed test run can have known failures.
 * @param {string} step - Script name
 * @param {number|null} code - Exit code
 * @param {z.infer<typeof report>} data - Test results
 * @param {z.infer<typeof exceptions>} known - Exact exceptions
 * @returns {"failed" | "known-failure" | "passed" | "skipped-with-reason"}
 * The status used to report the step and decide the gate exit code.
 */
export function verdict(step, code, data, known) {
  const { failures, skipped, blocked } = data;
  if (blocked || !data.complete) {
    return 'failed';
  }
  if (!failures.length) {
    if (code !== 0) {
      return 'failed';
    }
    return skipped.length ? 'skipped-with-reason' : 'passed';
  }
  return code === 1 &&
    failures.every(id =>
      known.some(item => item.step === step && item.id === id)
    )
    ? 'known-failure'
    : 'failed';
}

/**
 * Keep the full order for any subset.
 * @param {string[]} args - Gate arguments
 * @returns {{chosen: string[], only?: string[], 'skip-storybook'?: boolean,
 * changed?: boolean, quick?: boolean, json?: boolean}}
 * Parsed flags and the chosen steps in their execution order.
 */
export function select(args) {
  const { values } = parseArgs({
    args,
    options: {
      only: { type: 'string', multiple: true },
      'skip-storybook': { type: 'boolean' },
      changed: { type: 'boolean' },
      quick: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const only = values.only?.flatMap(value => value.split(','));
  if (only?.some(name => !steps.includes(name))) {
    throw new Error(`Choose from ${steps.join(', ')}`);
  }
  const chosen = steps.filter(
    name =>
      (!only || only.includes(name)) &&
      !(values['skip-storybook'] && name === 'test:storybook')
  );
  if (!chosen.length) {
    throw new Error('Empty gate');
  }
  return { chosen, ...values };
}

/**
 * @param {string} step - Suite without affected files
 * @returns {{ step: string;
 * status: string;
 * failures: never[];
 * skipped: { id: string;
 * reason: string;
 * }[];
 * }} A skip record suitable for the gate summary.
 */
const unaffected = step => ({
  step,
  status: 'skipped-with-reason',
  failures: [],
  skipped: [{ id: step, reason: 'No affected files' }],
});

/**
 * Keep diagnostics separate from the machine-readable summary.
 * @param {string} step - Script to run
 * @param {ReturnType<typeof selection>} selected - Affected suites
 * @param {z.infer<typeof exceptions>} known - Approved failures
 * @returns {Promise<Awaited<ReturnType<typeof stepResult>> | ReturnType<typeof
 * unaffected>>}
 * The step's recorded outcome, including an explicit skip if unaffected.
 */
async function run(step, selected, known) {
  const args =
    step === 'changesets'
      ? ['scripts/changesets.mjs', '--check']
      : command(step, selected);
  if (!args.length) {
    return unaffected(step);
  }
  await using dir = await tempDirectory('gate-');
  await using resources = new AsyncDisposableStack();
  const scratch = await shortDirectory(dir.path, resources);
  const path = join(dir.path, 'results.json');
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    // Node fixtures check real directory ancestry. Only socket paths can
    // use a procfs link. Chromium builds its sockets directly under TMPDIR.
    TMPDIR: step === 'test' ? dir.path : scratch,
    VESPIARY_SOCKET_TMPDIR: scratch,
    VESPIARY_GATE_REPORT: path,
  };
  const story = step === 'test:storybook';

  if (step === 'docs:api') {
    args.push('--', '--check');
  }
  if (story) {
    args.push(
      ...(args.includes('--') ? [] : ['--']),
      '--reporter=default',
      '--reporter=./scripts/gate-stories.mjs'
    );
  } else if (step.startsWith('test')) {
    env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/gate-node.mjs --test-reporter-destination="${path}"`;
  }
  const child = spawnSync(process.execPath, args, {
    env,
    timeout: SUITE_TIMEOUT_MINUTES * 60_000,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return stepResult(step, child, path, known);
}

/**
 * A timeout can interrupt the reporter before it writes a final result.
 * @param {string} step - Script name
 * @param {SpawnSyncReturns<string>} child - Step process
 * @param {string} path - Gate report path
 * @param {z.infer<typeof exceptions>} known - Approved failures
 * @returns {Promise<{ step: string;
 * status: string;
 * failures: never[];
 * skipped: never[];
 * timedOut: boolean;
 * message: string;
 * unfinished: { running: string[];
 * queued: string[];
 * } | undefined;
 * } | { timedOut?: undefined;
 * message?: undefined;
 * unfinished?: undefined;
 * step: string;
 * status: string;
 * failures: string[];
 * skipped: { id: string;
 * reason: string;
 * }[];
 * }>} The reported outcome, with unfinished Node test files on timeout.
 */
async function stepResult(step, child, path, known) {
  if (
    child.error &&
    'code' in child.error &&
    child.error.code === 'ETIMEDOUT'
  ) {
    diagnose(child.stdout, child.stderr);
    return {
      step,
      status: 'failed',
      failures: [],
      skipped: [],
      timedOut: true,
      message: `${step} timed out and was stopped after ${SUITE_TIMEOUT_MINUTES} minutes`,
      unfinished: step === 'test' ? unfinished(path) : undefined,
    };
  }
  let data = {
    failures: /** @type {string[]} */ ([]),
    skipped: /** @type {{id:string,reason:string}[]} */ ([]),
    complete: true,
    blocked: false,
  };
  if (step.startsWith('test')) {
    try {
      const raw = await readFile(path, 'utf8');
      data = report.parse(JSON.parse(raw));
    } catch (error) {
      diagnose(error);
      data.blocked = true;
    }
  }
  const status = verdict(step, child.status, data, known);
  if (status === 'failed') {
    diagnose(child.error ?? child.signal ?? '', child.stdout, child.stderr);
  }
  return {
    step,
    status,
    failures: data.failures.toSorted(),
    skipped: data.skipped.toSorted((a, b) => a.id.localeCompare(b.id)),
  };
}

/**
 * A run without its slow tests never reads as passed.
 * @template {{status: string, skipped: {id: string, reason: string}[]}} T
 * @param {T} result - Outcome of the Node tests that ran
 * @param {string[]} [leftOut] - Slow tests that did not
 * @param {string[]} [shared] - Changed files that any test can depend on
 * @returns {T | T & {leftOut: string[], shared: string[]}} The outcome, which
 * names them
 */
export const withLeftOut = (result, leftOut = [], shared = []) =>
  leftOut.length
    ? {
        ...result,
        status:
          result.status === 'passed' ? 'skipped-with-reason' : result.status,
        skipped: [
          ...result.skipped,
          { id: 'slow test files', reason: quickNote(leftOut, shared) },
        ],
        leftOut,
        shared,
      }
    : result;

if (import.meta.main) {
  const options = select(process.argv.slice(2));
  const raw = await readFile('test/known-failures.json', 'utf8');
  const known = exceptions.parse(JSON.parse(raw));
  const { quick } = options;
  const narrow = options.changed || quick;
  const selected = narrow ? selection(quick) : null;
  if (narrow && !selected) {
    diagnose('Running full suites for shared or uncertain changes');
  }
  const results = [];
  for (const step of options.chosen) {
    diagnose(`Running ${step}`);
    const result = await run(step, selected, known);
    results.push(
      step === 'test'
        ? withLeftOut(result, selected?.leftOut, selected?.shared)
        : result
    );
  }
  const ok = results.every(result => result.status !== 'failed');
  if (options.json) {
    printLine(JSON.stringify({ ok, quick, results }));
  } else {
    for (const result of results) {
      const { step, status, failures, skipped } = result;
      if ('timedOut' in result) {
        printLine(`${status}  ${result.message}`);
        fileSummary(result.unfinished).forEach(printLine);
        continue;
      }
      printLine(`${step}  ${status}`);
      for (const id of failures) {
        printLine(`  FAIL ${id}`);
      }
      for (const { id, reason } of skipped) {
        printLine(`  SKIP ${id} (${reason})`);
      }
    }
  }
  process.exitCode = ok ? 0 : 1;
}
