import assert from 'node:assert/strict';
import { it } from 'node:test';

import { enrollment } from '#git/queue/__tests__/merge-helpers.mjs';
import { control } from '#git/queue/control.mjs';
import { discover } from '#git/queue/enrollment.mjs';
import { readLane } from '#git/queue/state.mjs';
import { createTestServices } from '#test/services.mjs';

import { mergeTools } from '../tools/merge-queue.mjs';

/** @import {ToolCall} from '../types.d.ts' */

for (const outcome of ['approved', 'denied', 'expired', 'replaced']) {
  it(`applies only the confirmed MCP removal once (${outcome})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
    const { services } = t;
    const { approvals } = services;
    await manual();
    await finish('APPROVED', { baseCommit: head });
    await discover(ctx);
    const tool = mergeTools.find(item => item.name === 'merge_queue_add');
    assert.ok(tool);
    const call = /** @type {ToolCall} */ (
      /** @type {unknown} */ ({
        ctx,
        services,
        auth: { role: 'agent', actor: 'agent', scope: `job:${work.id}` },
        actor: { by: 'agent' },
        elicit: async () => ({ action: 'accept', content: { confirm: true } }),
      })
    );
    /** @param {string} [ref] - Earlier request
     * @returns {ReturnType<NonNullable<typeof tool>['run']>} Confirmation */
    const remove = ref =>
      tool.run(
        { action: 'remove', id: work.id, wait_sec: 0, approval_ref: ref },
        call
      );
    const request = await remove();
    const ref = String(request.data.ref);
    const again = await remove();
    assert.equal(again.data.ref, ref);
    assert.equal(t.eventsOf('approval.requested').length, 1);
    const before = await readLane(ctx, p);
    assert.equal(before.entries[0].state, 'waiting');
    if (outcome === 'expired') {
      t.clock.advance(86400001);
    }
    if (outcome === 'replaced') {
      await manual();
      await finish('APPROVED', { baseCommit: head });
      await discover(ctx);
    }
    const answer = approvals.decide(ref, {
      approve: outcome !== 'denied',
      by: 'human',
      via: 'web',
      roles: ['owner'],
    });
    if (outcome === 'expired' || outcome === 'replaced') {
      await assert.rejects(answer, /expired|entry changed/i);
    } else {
      await answer;
    }
    const after = await readLane(ctx, p);
    assert.equal(
      after.entries[0].state,
      outcome === 'approved' ? 'removed' : 'waiting'
    );
    if (outcome === 'approved') {
      await control(ctx, { action: 'add', id: work.id }, 'owner', true);
      await remove(ref);
      const restored = await readLane(ctx, p);
      assert.equal(restored.entries[0].state, 'waiting');
    }
  });
}
