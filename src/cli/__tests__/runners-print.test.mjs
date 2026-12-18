import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';

import { printPool } from '../commands/runners-print.mjs';
import { createOutput } from '../output.mjs';

/**
 * A command context whose output is kept.
 *
 * @returns {{ ctx: any, text: () => string }} The context and everything
 * written to stdout and stderr
 */
const capture = () => {
  /** @type {string[]} */
  const lines = [];
  const stream = () =>
    new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
  const io = {
    stdin: Object.assign(Readable.from([]), { isTTY: false }),
    stdout: stream(),
    stderr: stream(),
    env: {},
    cwd: '/',
    interactive: false,
  };

  return { ctx: { out: createOutput(io) }, text: () => lines.join('') };
};

/**
 * A pool of a kind whose runner last reported an error.
 *
 * @param {string} kind - The kind
 * @returns {any} The pool
 */
const failing = kind => ({
  id: 'rp_1',
  name: `${kind}-box`,
  kind,
  nodeId: 'n_1',
  desired: 'running',
  instances: 1,
  mcpEnabled: true,
  hasSecret: false,
  options: {},
  status: { state: 'degraded', lastError: 'not signed in' },
  slots: [],
});

describe('vespiary runners show', () => {
  it("says a pool's last error comes from its runner, whatever the kind", () => {
    for (const kind of ['claude', 'codex']) {
      const { ctx, text } = capture();

      printPool(ctx, failing(kind));
      assert.match(
        text(),
        /last error \(from the runner\): not signed in/,
        kind
      );
    }
  });
});
