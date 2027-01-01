import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { z } from 'zod';

/** @import { TestEvent } from 'node:test/reporters' */

const transition = z.tuple([
  z.enum(['test:enqueue', 'test:dequeue', 'test:complete']),
  z.string(),
]);

/**
 * The gate's reporter is named by its URL, so that any working folder finds it.
 * @param {string} path - Gate report path
 * @returns {string} Options that make a Node test run report to the gate
 */
export const reporterOptions = path =>
  `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=${import.meta.resolve('./gate-node.mjs')} --test-reporter-destination="${path}"`;

/**
 * File wrappers complete immediately even when ordered test results are waiting
 * for an earlier file. Save each transition before the runner can be stopped.
 * @param {TestEvent} event - Runner event
 */
export function recordProgress(event) {
  const path = process.env.VESPIARY_GATE_REPORT;
  const { type, data } = event;
  if (
    !path ||
    (type !== 'test:enqueue' &&
      type !== 'test:dequeue' &&
      type !== 'test:complete') ||
    data.nesting !== 0 ||
    !data.file ||
    resolve(data.name) !== data.file
  ) {
    return;
  }
  const file = relative(process.cwd(), data.file);
  appendFileSync(`${path}.progress`, `${JSON.stringify([type, file])}\n`);
}

/**
 * Ignore a partial last write if the runner was killed mid-event.
 * @param {string} path - Gate report path
 * @returns {{ running: string[]; queued: string[]; }}
 * Files running or queued when the last complete event was written.
 */
export function unfinished(path) {
  /** @type {Set<string>} */
  const queued = new Set();
  /** @type {Set<string>} */
  const running = new Set();
  const log = `${path}.progress`;
  if (existsSync(log)) {
    for (const line of readFileSync(log, 'utf8').split('\n').slice(0, -1)) {
      const [type, file] = transition.parse(JSON.parse(line));
      if (type === 'test:enqueue') {
        queued.add(file);
      } else {
        queued.delete(file);
        if (type === 'test:dequeue') {
          running.add(file);
        } else {
          running.delete(file);
        }
      }
    }
  }
  return { running: [...running], queued: [...queued] };
}

/**
 * Keep long queues out of the console summary.
 * @param {ReturnType<typeof unfinished>|undefined} files - Outstanding files by state
 * @returns {string[]}
 * Display lines showing up to ten paths per state and any remaining count.
 */
export function fileSummary(files) {
  return Object.entries(files ?? { running: [], queued: [] }).flatMap(
    ([state, paths]) => {
      const lines = paths.slice(0, 10).map(file => `  ${state}: ${file}`);
      if (paths.length > 10) {
        lines.push(
          `  ${paths.length - 10} more ${state} (full list in --json)`
        );
      }
      return lines;
    }
  );
}
