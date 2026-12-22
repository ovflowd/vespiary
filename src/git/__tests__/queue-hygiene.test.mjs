import assert from 'node:assert/strict';
import { it } from 'node:test';

import { LONGEST_TURN_MS } from '#store/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { countTurns, slowReads } from '#test/turns.mjs';

import { prune } from '../queue-hygiene.mjs';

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
