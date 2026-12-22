import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import {
  createExecutorHarness,
  createSourceRepo,
  FAKE_AGENT,
  waitForState,
} from '#test/executor.mjs';

describe('executor commit rule', () => {
  it('tells a Codex workspace-write job to leave its changes uncommitted, since its sandbox blocks git commit', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await h.services.settings.update('providers', {
      codex: {
        command: FAKE_AGENT,
        sandbox: 'workspace-write',
        env: { FAKE_AGENT_LINES_FILE: h.linesFile },
      },
    });
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
    });
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Change', prompt: 'x', provider: 'codex' },
      { by: 'test' }
    );
    await executor.start();
    // The fake agent prints Claude's stream, so the outcome does not matter:
    // the prompt is written before the agent starts.
    await waitForState(h.services, job.id, ['succeeded', 'failed', 'parked']);

    const prompt = await readFile(h.paths.job(job.id).prompt, 'utf8');
    assert.match(prompt, /Leave your changes uncommitted/);
    assert.match(prompt, /memory_add \(scope project\)/);
    assert.doesNotMatch(prompt, /Commit there/);
  });
});
