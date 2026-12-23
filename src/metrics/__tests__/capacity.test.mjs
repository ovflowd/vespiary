import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { checkCapacity } from '../sampling.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */

it('recovers memory capacity across service restarts per node', async () => {
  await using t = await createTestServices();
  for (const nodeId of ['one', 'two']) {
    for (const requested of [12, 12, 8, 7]) {
      const ctx = /** @type {ModuleContext} */ (
        /** @type {unknown} */ ({
          nodeId,
          services: { ...t.services },
          config: { cluster: { nodeName: nodeId } },
        })
      );
      await checkCapacity(ctx, { requested, hostTotal: 8 });
    }
    await t.services.eventsLog.sweepAlerts();
    const events = await t.services.eventsLog.recent({ types: ['alert'] });
    assert.deepEqual(
      events
        .filter(e => e.subjectId === nodeId)
        .map(e => [e.data.kind, Boolean(e.data.resolved)]),
      [
        ['capacity.normal', false],
        ['capacity.memory', true],
      ]
    );
  }
});
