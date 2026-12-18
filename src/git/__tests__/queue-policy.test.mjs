import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control, lanes } from '../merge.mjs';
import { passed } from '../required-ci.mjs';
import { invalidate, speculate } from '../speculation.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane} from '../merge.mjs' */

it('resolves sparse overrides and scopes grants to their base', async () => {
  await using services = await createTestServices();
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (services));
  const { settings, projects } = ctx.services;
  await settings.update('mergeQueue', {
    baseBranches: ['main', 'release'],
    approvalHours: 2,
    queueReviewedWork: true,
  });
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/demo/app.git',
    pushBranches: true,
    providerOverrides: { mergeQueue: { queueReviewedWork: false } },
  });
  const id = project.id;
  await assert.rejects(
    control(ctx, { action: 'grant', id }, 'owner', true),
    /standing/
  );
  await settings.update('mergeQueue', { approvalMode: 'standing' });
  await control(ctx, { action: 'grant', id, base: 'release' }, 'owner', true);
  const queues = await lanes(ctx);
  assert.deepEqual(
    queues.map(q => q.base),
    ['main', 'release']
  );
  assert.equal(queues[0].automatic, false);
  assert.equal(queues[0].grant, undefined);
  assert.equal(queues[0].commitRoot, 'https://github.com/demo/app/commit/');
  const grant = queues[1].grant;
  assert.ok(grant);
  assert.equal(grant.until - grant.since, 7200000);
  await settings.update('mergeQueue', { enabled: false });
  const disabled = await lanes(ctx);
  assert.deepEqual(disabled, []);
});

it('speculates on a tested predecessor and invalidates decisions after removal', () => {
  const first = {
    id: 'a',
    head: 'head',
    candidate: 'candidate',
    state: 'checking',
    review: 'r',
    reviewedAt: 1,
    priority: 0,
    depends: [],
  };
  /** @type {Lane} */
  const lane = {
    project: 'p',
    key: 'k',
    base: 'main',
    paused: false,
    name: 'demo',
    entries: [
      first,
      { ...first, id: 'b', state: 'waiting', candidate: undefined },
    ],
  };
  assert.equal(speculate(lane, 1), undefined);
  const next = speculate(lane, 2);
  assert.ok(next);
  assert.equal(next.base, first.candidate);
  next.state = 'needs decision';
  next.approved = 'owner';
  first.state = 'removed';
  invalidate(lane);
  assert.equal(lane.entries[1].state, 'waiting');
  assert.equal(lane.entries[1].approved, undefined);
});

it('waits for the required app and rejects failed runs', () => {
  const required = { checks: [{ context: 'build', app_id: 5 }] };
  const run = { app: { id: 5 }, name: 'build', conclusion: 'success' };
  const status = { statuses: [] };
  assert.equal(passed(required, { check_runs: [run] }, status), true);
  assert.equal(
    passed(required, { check_runs: [{ ...run, app: { id: 4 } }] }, status),
    false
  );
  assert.equal(
    passed(required, { check_runs: [{ ...run, conclusion: null }] }, status),
    false
  );
  assert.throws(
    () =>
      passed(
        required,
        { check_runs: [{ ...run, conclusion: 'failure' }] },
        status
      ),
    /build/
  );
});
