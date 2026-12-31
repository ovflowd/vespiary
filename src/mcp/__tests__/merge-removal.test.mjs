import assert from 'node:assert/strict';
import { it } from 'node:test';

import { KV } from '#api/auth/oauth/constants.mjs';
import { authOfToken } from '#api/auth/rights.mjs';
import { enrollment } from '#git/queue/__tests__/merge-helpers.mjs';
import { control } from '#git/queue/control.mjs';
import { discover } from '#git/queue/enrollment.mjs';
import { readLane } from '#git/queue/state.mjs';
import { createTestServices } from '#test/services.mjs';

import { mergeTools } from '../tools/merge-queue.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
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

/** A program of somebody who may operate the queue asks to remove an entry.
 * @param {TestServices} t - Services
 * @param {boolean} oauth - Whether it is an MCP client they signed in
 * @returns {Promise<{ person: string, token: string, entry: () => Promise<string>, answer: () => Promise<unknown> }>} Who asked, and what an owner decides on */
const askedByProgram = async (t, oauth) => {
  const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
  const { approvals, kv, people, tokens } = t.services;
  await manual();
  await finish('APPROVED', { baseCommit: head });
  await discover(ctx);
  const { id: person } = await people.create({
    name: 'Wren',
    groups: [{ group: 'write', projects: null }],
  });
  const label = 'script';
  const permissions = /** @type {'steer'[]} */ (['steer']);
  const mine = { label, personId: person, permissions };
  let created;
  if (oauth) {
    const client = { clientId: 'oc_desk', ttl: 60000 };
    created = await tokens.createOAuth({ ...mine, ...client });
    await kv.set(KV.refresh, 'grant', {
      clientId: 'oc_desk',
      accessTokenId: created.id,
      approvedById: person,
    });
  } else {
    created = await tokens.createFor(mine);
  }
  const identity = await tokens.verify(created.token);
  assert.ok(identity);
  const auth = authOfToken(identity);
  const tool = mergeTools.find(item => item.name === 'merge_queue_add');
  const call = /** @type {ToolCall} */ (
    /** @type {unknown} */ ({
      ctx,
      services: t.services,
      auth,
      actor: { by: auth.actor },
    })
  );
  const request = await tool?.run(
    { action: 'remove', id: work.id, wait_sec: 0 },
    call
  );
  const ref = String(request?.data.ref);

  return {
    person,
    token: created.id,
    entry: async () => {
      const lane = await readLane(ctx, p);
      return lane.entries[0].state;
    },
    answer: () =>
      approvals.decide(ref, {
        approve: true,
        by: 'human',
        via: 'web',
        roles: ['owner'],
      }),
  };
};

for (const oauth of [false, true]) {
  const program = oauth ? 'an MCP client' : 'a token';

  it(`records the person and the token when ${program} asked for a removal`, async () => {
    await using t = await createTestServices();
    const asked = await askedByProgram(t, oauth);
    if (oauth) {
      // The sign-in outlives its token.
      t.clock.advance(120000);
    }
    await asked.answer();
    const state = await asked.entry();
    assert.equal(state, 'removed');
    const [record] = await t.services.audit.list({ action: 'merge.remove' });
    assert.equal(record?.actorPersonId, asked.person);
    assert.equal(record?.tokenId, asked.token);
  });

  for (const [what, end] of /** @type {const} */ ([
    ['its access ended', 'revoke'],
    ['its person may no longer operate the queue', 'demote'],
  ])) {
    it(`removes nothing for ${program} once ${what}`, async () => {
      await using t = await createTestServices();
      const asked = await askedByProgram(t, oauth);
      const { people, tokens } = t.services;
      await (end === 'revoke'
        ? tokens.revoke(asked.token)
        : people.update(asked.person, {
            groups: [{ group: 'read', projects: null }],
          }));
      await assert.rejects(asked.answer(), /may no longer change/);
      const state = await asked.entry();
      assert.equal(state, 'waiting');
      const pending = await t.services.approvals.pending();
      assert.equal(pending.length, 1);
    });
  }
}
