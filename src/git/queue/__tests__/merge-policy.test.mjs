import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control, controls } from '../control.mjs';
import { regressions } from '../evidence.mjs';
import { grantCovers } from '../grant-cover.mjs';
import { nextEntry } from '../merge.mjs';
import { tick } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { completeQueuedJob, createQueueProject } from './queue-fixture.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane } from '../types.d.ts' */

it('orders eligible work, skips failed dependencies and gates standing approvals', () => {
  const first = {
    id: 'a',
    priority: 0,
    review: 'r',
    head: 'head',
    reviewedAt: 10,
    depends: [],
    state: 'waiting',
  };
  const dependent = { ...first, id: 'b', priority: 3, depends: ['a'] };
  /** @type {Lane} */
  const lane = {
    project: 'p',
    key: 'k',
    terms: 't',
    name: 'project',
    base: 'main',
    paused: false,
    entries: [dependent, first, { ...first, id: 'c' }],
  };
  assert.equal(nextEntry(lane), first);
  for (const state of ['unknown: verify', 'needs verification']) {
    first.state = state;
    assert.equal(nextEntry(lane), undefined);
  }
  first.state = 'failed';
  assert.equal(nextEntry(lane)?.id, 'c');
  first.state = 'landed';
  assert.equal(nextEntry(lane), dependent);
  lane.paused = true;
  assert.equal(nextEntry(lane), undefined);
  lane.grant = { actor: 'owner', since: 9, until: 20 };
  const standing = { approvalMode: 'standing', autoLandAfterRepair: true };
  /** @param {number} now - Current time
   * @param {object} [changes] - Other settings
   * @returns {string | undefined}
   */
  const by = (now, changes) =>
    grantCovers(
      lane,
      dependent,
      now,
      /** @type {any} */ ({ ...standing, ...changes })
    );
  assert.equal(by(19), 'owner');
  assert.equal(by(19, { approvalMode: 'per-entry' }), undefined);
  assert.equal(by(20), undefined);
  delete lane.grant;
  assert.equal(by(15), undefined);
});
it('rejects unsupported cancel, edit and bulk commands before dispatch', () => {
  for (const action of ['cancel', 'edit', 'bulk']) {
    assert.equal(controls.safeParse({ action, id: 'a' }).success, false);
  }
});

it('accepts fixed or identical baseline failures and blocks new failures', () => {
  assert.deepEqual(
    regressions(['1-a', '1-b', 'ok', '1-d'], ['ok', '1-b', '1-c', '1-e']),
    [3, 4]
  );
});

it('rejects forged review data, applies a manual queue policy and picks the last fix', async () => {
  await using t = await createTestServices();
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, isLeader: () => true, log: console })
  );
  const { queue } = t.services;
  const source = `file://${t.paths.home}/missing.git`;
  const p = await createQueueProject(t.services, source, {
    review: { enabled: false },
    land: { enabled: true },
  });
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  const commit = 'a'.repeat(40);
  const finish = completeQueuedJob(queue, source);
  await control(ctx, { action: 'manual', id: p.id }, 'owner', true);
  const root = await queue.enqueue(
    { ...input, metadata: { commit, pushed: true } },
    { by: 'test' }
  );
  await finish('Done', { mergeBranch: `vespiary/${root.id}` });
  await assert.rejects(
    control(ctx, { action: 'add', id: root.id }, 'agent', false),
    /pushed/
  );
  const fix = await queue.enqueue(
    { ...input, parentId: root.id, branch: `vespiary/${root.id}-r1` },
    { by: 'test' }
  );
  await finish('Done', { commit, pushed: true });
  const review = {
    ...input,
    parentId: fix.id,
    kind: /** @type {const} */ ('review'),
  };
  await queue.enqueue(review, { by: 'test' });
  await finish('APPROVED\nBLOCKER wrong', { baseCommit: commit });
  await assert.rejects(
    control(ctx, { action: 'add', id: root.id }, 'agent', false),
    /review/
  );
  await queue.enqueue(review, { by: 'test' });
  await finish('APPROVED', { baseCommit: commit });
  await tick(ctx);
  const empty = await readLane(ctx, p);
  assert.equal(empty.entries.length, 0);
  await control(ctx, { action: 'add', id: root.id }, 'agent', false);
  const lane = await readLane(ctx, p);
  assert.equal(lane.entries[0].id, fix.id);
});
