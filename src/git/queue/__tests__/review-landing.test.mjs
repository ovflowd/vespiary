import assert from 'node:assert/strict';
import { it } from 'node:test';

import { changes, head as sample } from '#test/review.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';

import { saveOutcome } from '../audit.mjs';
import { control } from '../control.mjs';
import { processProject, tick } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { repository } from './merge-repo.mjs';
import { completeQueuedJob, createQueueProject } from './queue-fixture.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

it('retires approved reviews on every confirmed landing', async () => {
  for (const outcome of [
    undefined,
    'landed',
    'landed-descendant',
    'not-landed',
  ]) {
    await using t = await createTestServices();
    const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
    const old = {
      project: 'p',
      key: 'k',
      terms: 't',
      name: 'project',
      base: 'main',
      paused: false,
      entries: [],
    };
    const landed = outcome !== 'not-landed';
    const entry = {
      id: 'work',
      priority: 0,
      review: 'review',
      head: 'head',
      reviewedAt: 1,
      depends: [],
      state: landed ? 'landed' : 'unknown: verify',
    };
    await saveOutcome(
      ctx,
      old,
      { ...old, entries: [entry] },
      { entries: [entry], outcome }
    );
    const recoveries = t
      .eventsOf('alert')
      .filter(e => e.data.resolves === 'review.autopilot');
    assert.deepEqual(
      recoveries.map(e => e.subjectId),
      landed ? ['work'] : []
    );
  }
});

for (const accepted of [false, true]) {
  const name = accepted
    ? 'lands owner-accepted findings only after checks and separate landing authorization'
    : 'lands a manually reviewed job that was queued without a branch';
  it(name, async () => {
    await using t = await createTestServices();
    await addOwner(t, 'owner');
    const ctx = /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({
        ...t,
        isLeader: () => true,
        verifyLeader: async () => true,
        log: console,
      })
    );
    const { source, run, head, base } = await repository(t.paths.home);
    const { queue, reviews, approvals, people } = t.services;
    const p = await createQueueProject(t.services, source, {
      review: {
        enabled: accepted,
        maxRounds: 1,
        autoExtend: false,
        convergence: 'strict',
      },
      land: {
        enabled: true,
        requireSignature: false,
        checks: [['npm', 'test']],
      },
    });
    const input = { project: p.id, title: 'work', prompt: 'test' };
    const work = await queue.enqueue(input, { by: 'test' });
    assert.equal(work.branch, null);
    await run('push', source, `${head}:refs/heads/vespiary/${work.id}`);
    const finish = completeQueuedJob(queue, source);
    await finish('Done', {
      commit: head,
      baseCommit: base,
      pushed: true,
      ...(accepted && { mergeBranch: `vespiary/${work.id}` }),
    });
    if (accepted) {
      await reviews.tick();
      await finish(changes.replace(sample, head), { baseCommit: head });
      await reviews.tick();
      const [request] = await approvals.list({ jobId: work.id });
      const owner = await people.create({ name: 'Reviewer', roles: ['owner'] });
      await approvals.decide(request.id, {
        approve: true,
        reviewChoice: 'land',
        passkeyConfirmed: true,
        principal: owner.id,
        by: 'passkey:reviewer',
        via: 'web',
        roles: ['owner'],
      });
      await reviews.tick();
    } else {
      await queue.enqueue(
        { ...input, kind: 'review', mode: 'ro', parentId: work.id },
        { by: 'test' }
      );
      await finish('APPROVED', { baseCommit: head });
      await control(ctx, { action: 'add', id: work.id }, 'agent', false);
    }
    await tick(ctx);
    let lane = await readLane(ctx, p);
    assert.equal(lane.entries[0]?.state, 'checking', lane.entries[0]?.reason);
    assert.equal(lane.entries[0].integration, undefined);
    for (const baseCommit of [head, base]) {
      await finish('', { baseCommit, mergeReport: [`1-${'a'.repeat(64)}`] });
      await tick(ctx);
    }
    lane = await readLane(ctx, p);
    assert.equal(lane.entries[0]?.state, 'needs decision');
    await control(
      ctx,
      { action: 'approve', id: work.id, candidate: head, expected: base },
      'person:owner',
      true
    );
    await tick(ctx);
    await processProject(ctx, p, 'main');
    lane = await readLane(ctx, p);
    assert.equal(lane.entries[0]?.state, 'landed', lane.entries[0]?.reason);
    const tip = await run('rev-parse', 'main');
    assert.equal(tip, head);
  });
}
