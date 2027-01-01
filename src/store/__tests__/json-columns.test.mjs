import assert from 'node:assert/strict';
import { it } from 'node:test';

import { fromJson, toJson } from '#store/columns.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const HALF = '\ud83d';
const LOW = '\ude00';

/** @param {unknown} value
 * @returns {any} What is read back */
const kept = value => fromJson(toJson(value), null);

it('replaces only half characters and drops only NUL', () => {
  assert.equal(kept(`a${HALF}b${LOW}c`), 'a\ufffdb\ufffdc');
  assert.equal(kept(`${LOW}${HALF}`), '\ufffd\ufffd');
  assert.deepEqual(kept({ [HALF]: [HALF] }), { '\ufffd': ['\ufffd'] });
  assert.equal(kept(`a\0b`), 'ab');
  for (const text of [
    '😀 é',
    String.raw`\ud83d`,
    String.raw`\\ud83d\\\u0000`,
    `\\${'\\'}ude00`,
    '\ufffd',
  ]) {
    assert.equal(kept(text), text);
  }
  assert.equal(kept(`\\${HALF}`), '\\\ufffd');
});

for (const driver of DRIVERS) {
  it(`a half character in a report does not keep a job from ending (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const project = await createProject(t.services);
    const test = {
      id: 'a'.repeat(64),
      file: 'a.test.mjs',
      name: `cut ${HALF}`,
      status: /** @type {const} */ ('failed'),
    };
    const checkRuns = [
      { index: 0, command: 'test', durationMs: 1, code: 1, reason: 'exit' },
    ].map(run => ({ ...run, tests: [test] }));
    for (const end of /** @type {const} */ (['fail', 'complete'])) {
      await queue.enqueue(
        { project: project.id, title: 'work', prompt: 'edit' },
        { by: 'person:a' }
      );
      const job = await queue.lease({ nodeId: 'node' });
      assert.ok(job);
      const done =
        end === 'fail'
          ? queue.fail(job.id, job.leaseToken, {
              error: 'red',
              retryable: false,
              checkRuns,
            })
          : queue.complete(job.id, job.leaseToken, { metadata: { checkRuns } });
      const { state, metadata } = await done;
      assert.equal(state, end === 'fail' ? 'failed' : 'succeeded');
      const [{ name }] = metadata.checkRuns[0].tests;
      assert.equal(name, 'cut \ufffd');
    }
  });
}
