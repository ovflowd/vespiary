import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createGateRewriter } from '../index.mjs';

/**
 * A write pass that waits until the test releases it, recording the settings
 * version it read when it started.
 *
 * @param {{ version: number }} settings - The settings the pass reads
 * @returns {{ write: () => Promise<void>, passes: number[], release: () => void }}
 * The writer, the versions each pass read, and a release for the oldest pass
 */
const gatedWriter = settings => {
  /** @type {number[]} */
  const passes = [];
  /** @type {(() => void)[]} */
  const waiting = [];

  return {
    passes,
    write: async () => {
      passes.push(settings.version);
      await new Promise(resolve => {
        waiting.push(() => resolve(undefined));
      });
    },
    release: () => waiting.shift()?.(),
  };
};

describe('gate config rewriter', () => {
  it('never runs two passes at once, and rewrites again for a change made during a pass', async () => {
    const settings = { version: 1 };
    const writer = gatedWriter(settings);
    const rewrite = createGateRewriter(/** @type {any} */ ({}), writer.write);

    const first = rewrite();
    settings.version = 2;
    const second = rewrite();
    settings.version = 3;
    const third = rewrite();
    assert.deepEqual(writer.passes, [1], 'one pass at a time');

    writer.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
      writer.passes,
      [1, 3],
      'the passes requested meanwhile collapse into one with the newest settings'
    );

    writer.release();
    await Promise.all([first, second, third]);
    assert.deepEqual(writer.passes, [1, 3]);
  });

  it('starts a fresh pass after the previous one finished', async () => {
    const settings = { version: 1 };
    const writer = gatedWriter(settings);
    const rewrite = createGateRewriter(/** @type {any} */ ({}), writer.write);

    const first = rewrite();
    writer.release();
    await first;
    settings.version = 2;
    const second = rewrite();
    writer.release();
    await second;
    assert.deepEqual(writer.passes, [1, 2]);
  });
});
