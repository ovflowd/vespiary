// oxlint-disable import/no-default-export -- The runner loads the default reporter export.
import { relative } from 'node:path';

import { recordProgress, reporterOptions } from './gate-progress.mjs';

/** @import { TestEvent } from 'node:test/reporters' */

// The runner loads this before it starts a test file. A test run that a test
// starts itself must not inherit these options and write into this report.
if (process.env.NODE_OPTIONS) {
  process.env.NODE_OPTIONS = process.env.NODE_OPTIONS.replace(
    reporterOptions(String(process.env.VESPIARY_GATE_REPORT)),
    ''
  );
}

/**
 * @param {string|boolean} skip - Reason supplied to the Node test runner
 * @returns {string}
 * The recorded skip reason, with a fallback for older records.
 */
const reasonFor = skip =>
  typeof skip === 'string' ? skip : 'no reason supplied';

/**
 * Node also reports failed ancestors. Only the original failures identify tests.
 * @param {AsyncIterable<TestEvent>} events - Runner events
 */
export default async function* report(events) {
  const failures = [];
  const skipped = [];
  /** @type {string[]} */
  const parents = [];
  let complete = false;
  let blocked = false;
  for await (const event of events) {
    recordProgress(event);
    if (event.type === 'test:summary' && !event.data.file) {
      complete = event.data.counts.tests > 0;
      blocked ||= event.data.counts.cancelled > 0;
    }
    // Node emits start/pass/fail in declaration order even for parallel tests.
    if (event.type === 'test:start') {
      parents[event.data.nesting] = event.data.name;
    }
    if (event.type !== 'test:pass' && event.type !== 'test:fail') {
      continue;
    }
    const { file, name, skip, todo, details } = event.data;
    const id = [
      relative(process.cwd(), file ?? ''),
      ...parents.slice(0, event.data.nesting),
      name,
    ].join(' > ');
    if (skip) {
      skipped.push({
        id,
        reason: reasonFor(skip),
      });
    }
    if (event.type === 'test:fail' && !todo) {
      const error = /** @type {Error & {failureType?:string}} */ (
        event.data.details.error
      );
      if (error.failureType === 'subtestsFailed') {
        continue;
      }
      blocked ||=
        details.type === 'suite' || error.failureType !== 'testCodeFailure';
      failures.push(id);
    }
  }
  yield JSON.stringify({ failures, skipped, blocked, complete });
}
