import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, mock } from 'node:test';

import * as limits from '../limits.mjs';

const total = 16 * 2 ** 30;
mock.module('../limits.mjs', {
  namedExports: {
    ...limits,
    hostMemory: async () => ({ total, available: total }),
  },
});
const { createExecutorHarness, createSourceRepo, waitForState } =
  await import('#test/executor.mjs');

const error = { type: 'error', message: 'the model is overloaded' };
const text = {
  type: 'assistant',
  message: { id: 'm', content: [{ type: 'text', text: 'half a reply' }] },
};

const result = { type: 'result', subtype: 'success', result: 'done' };

for (const [name, lines, state] of /** @type {const} */ ([
  ['only an error event', [error], 'parked'],
  ['text, then an error event', [text, error], 'parked'],
  ['an error, then a normal result', [error, text, result], 'succeeded'],
])) {
  it(`ends as ${state} after ${name} and exit code 0`, async t => {
    const h = await createExecutorHarness();
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const file = join(h.paths.home, 'stream.jsonl');
    await writeFile(
      file,
      lines.map(line => `${JSON.stringify(line)}\n`).join('')
    );
    const source = await createSourceRepo();
    h.track(source);
    await h.agentEnv({ FAKE_AGENT_EXIT: '0', FAKE_AGENT_LINES_FILE: file });
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
      setupCommand: null,
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Job',
        prompt: 'x',
        provider: 'claude',
        maxAttempts: 1,
      },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, state, String(done.error));
    if (state === 'parked') {
      assert.match(String(done.error), /reported an error: .*overloaded/);
    }
  });
}
