// oxlint-disable import/no-default-export -- The runner loads the default reporter export.
import { relative } from 'node:path';

/** @import { TestEvent } from 'node:test/reporters' */

/** From this on, a file belongs in `test/slow-files.json`. */
const SLOW_MS = 10_000;

/**
 * Names the slow test files of a run, to keep `test/slow-files.json` current.
 *
 * @param {AsyncIterable<TestEvent>} events - What the runner reports
 * @yields {string} One line for each
 */
export default async function* slowFiles(events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary' && data.file && data.duration_ms >= SLOW_MS) {
      const seconds = Math.round(data.duration_ms / 1000);
      yield `Slow test file: "${relative(process.cwd(), data.file)}": ${seconds}\n`;
    }
  }
}
