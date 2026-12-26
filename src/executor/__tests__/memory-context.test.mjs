/** @import { Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';
import { approveMemory } from '#test/memories.mjs';

const owner = /** @type {const} */ ({
  actor: 'cli',
  role: 'admin',
  via: 'socket',
});

it('gives a started job every matching note and counts it, pinned or not', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const { services: s } = h;
  const project = await s.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
  });
  /**
   * @param {string} prompt - Task
   * @returns {Promise<Job>}
   */
  const run = async prompt => {
    const job = await s.queue.enqueue(
      { project: 'demo', title: 'Parser', prompt, provider: 'claude' },
      { by: 'test' }
    );
    await waitForState(s, job.id, ['succeeded']);
    return job;
  };
  /** @param {string} title - Note
   * @param {Record<string, unknown>} [more] - Other fields
   * @returns {Promise<string>}
   */
  const save = async (title, more = {}) => {
    const made = await memoryCommand(s, owner, {
      action: 'create',
      scope: 'project',
      projectId: project.id,
      title,
      body: `Read this before you touch the parser. ${title}.`,
      ...more,
    });
    assert.ok('ids' in made);
    return made.ids[0];
  };
  /**
   * Titles with how many jobs received each, and whether one did yet.
   * @returns {Promise<{ [k: string]: (number | boolean)[]; }>}
   */
  const usage = async () => {
    const list = await memoryCommand(s, owner, { action: 'list' });
    assert.ok('total' in list);
    return Object.fromEntries(
      list.items.map(item => [item.title, [item.uses, item.lastUsed !== null]])
    );
  };
  await save('Plain note');
  await save('Pinned note', { pinned: true });

  await executor.start();
  const first = await run('Fix the parser');
  const { token } = await s.tokens.create({
    label: `job ${first.id}`,
    role: 'agent',
    scope: `job:${first.id}`,
  });
  const auth = await s.tokens.verify(token);
  const suggested = await memoryCommand(
    s,
    {
      actor: `token:job ${first.id}`,
      role: 'agent',
      via: 'token',
      scope: `job:${first.id}`,
      tokenId: auth?.id,
    },
    {
      action: 'create',
      scope: 'project',
      title: 'Suggested note',
      body: 'The parser keeps comments.',
    }
  );
  assert.ok('ids' in suggested);
  const before = await usage();
  assert.deepEqual(before, {
    'Plain note': [1, true],
    'Pinned note': [1, true],
    'Suggested note': [0, false],
  });

  await approveMemory(s, owner, suggested.ids[0]);
  const second = await run('Fix the parser again');
  const prompt = await readFile(h.paths.job(second.id).prompt, 'utf8');
  for (const title of Object.keys(before)) {
    assert.match(prompt, new RegExp(`"title":"${title}"`));
  }
  const after = await usage();
  assert.deepEqual(after, {
    'Plain note': [2, true],
    'Pinned note': [2, true],
    'Suggested note': [1, true],
  });
});
