import assert from 'node:assert/strict';
import { it } from 'node:test';

import { ok } from '#test/mcp-client.mjs';
import { withStore } from '#test/sessions.mjs';

import { setupMcp } from './mcp-helpers.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
const { clients } = setupMcp(daemon => {
  d = daemon;
});

it('job_get leaves out what the check rules looked at', async () => {
  const { data } = await ok(clients.orchestrator, 'queue_enqueue', {
    project: 'demo',
    title: 'work',
    prompt: 'edit',
  });
  const { id } = data.job;
  const metadata = { commits: 1, checkShadow: { inputs: 'x'.repeat(70_000) } };
  await withStore(d, store =>
    store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify(metadata),
      id,
    ])
  );
  const found = await ok(clients.orchestrator, 'job_get', { id });
  assert.deepEqual(found.data.job.metadata, { commits: 1 });
  const stored = await d.services.jobs.get(id);
  assert.ok(stored.metadata.checkShadow, 'the page of the job still has it');
});
