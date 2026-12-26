import assert from 'node:assert/strict';
import { it } from 'node:test';

import { LONGEST_TURN_MS } from '#store/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { countTurns, slowReads } from '#test/turns.mjs';

import { control } from '../control.mjs';
import { prune } from '../hygiene.mjs';
import { processProject } from '../processor.mjs';
import { entriesOf, lab, submitAll } from './queue-lab.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane } from '../merge.mjs' */

it('lets other work run between the entries of a long queue', async () => {
  await using t = await createTestServices();
  const project = await createProject(t.services);
  /** @type {Lane} */
  const lane = {
    project: project.id,
    name: project.name,
    base: 'main',
    key: 'k',
    terms: 't',
    paused: false,
    entries: Array.from({ length: 20 }, (_, i) => ({
      id: `j_${i}`,
      head: 'head',
      reviewedAt: 1,
      review: 'r',
      priority: 0,
      depends: [],
      state: 'waiting',
    })),
  };
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  slowReads(t.store, LONGEST_TURN_MS + 1);
  const turns = await countTurns(() => prune(ctx, project, lane));
  assert.ok(turns >= 19, `only ${turns} turns for 20 entries`);
  assert.ok(lane.entries.every(entry => entry.state === 'retired'));
});

it('stops the jobs of removed and rebuilt entries', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    checks: [['npm', 'test']],
    preparationConcurrency: 2,
  });
  const { ctx, p, jobs, serve } = repo;
  const ids = await submitAll(repo, ['a', 'b']);
  // Integrations finish, checks keep running.
  for (let i = 0; i < 4; i++) {
    await processProject(ctx, p);
    await serve(undefined, job => Boolean(job.metadata.checks));
  }
  const before = await entriesOf(repo);
  const [a, b] = [before.get(ids.a), before.get(ids.b)];
  assert.equal(b?.stackedOn, ids.a);
  const outdated = [...(a?.checks ?? []), ...(b?.checks ?? [])];
  assert.equal(outdated.length, 2);
  /**
   * @param {string[]} list - Jobs
   * @returns {Promise<('queued' | 'leased' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'parked')[]>}
   */
  const states = async list => {
    const found = await Promise.all(list.map(id => jobs.get(id)));
    return found.map(job => job.state);
  };
  const running = await states(outdated);
  assert.deepEqual(running, Array(2).fill('leased'));

  await control(ctx, { action: 'remove', id: ids.a }, 'owner', true);
  await processProject(ctx, p);
  const stopped = await states(outdated);
  assert.deepEqual(stopped, Array(2).fill('cancelled'));
  const after = await entriesOf(repo);
  const rebuilt = String(after.get(ids.b)?.integration);
  assert.notEqual(rebuilt, b?.integration);
  const next = await states([rebuilt]);
  assert.deepEqual(next, ['queued']);
});
