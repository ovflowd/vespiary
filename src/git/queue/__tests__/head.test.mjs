import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { unavailable } from '#core/errors.mjs';
import { createTestServices } from '#test/services.mjs';

import { requiredContexts } from '../../required-ci.mjs';
import { control } from '../control.mjs';
import { headStatus, queuedHead } from '../head.mjs';
import { lanes, nextEntry } from '../merge.mjs';
import { readLane } from '../state.mjs';
import { addFile, setup } from './train-fixture.mjs';

/** @import {Lane,Entry} from '../types.d.ts' */

for (const state of /** @type {const} */ (['queued', 'running'])) {
  it(`reads required CI for a late follower while the head check is leased (${state})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, {
      checks: [['true']],
      waitForRequiredCI: true,
      preparationConcurrency: 2,
    });
    const { add, step, ctx, base } = repo;
    const second = await addFile(repo, base, 'second');
    await add();
    let reads = 0;
    ctx.requiredChecks = async () => async (_sha, _named, _picked, options) => {
      assert.equal(options?.advisory, true);
      reads++;
      options.observe?.({
        missing: [],
        reported: [{ context: 'build', app_id: 1 }],
        any: true,
        pending: { id: 1, name: 'build', state },
      });
      return false;
    };
    const head = await step();
    assert.equal(head.state, 'checking', head.reason);
    await t.services.nodes.register({
      id: 'build-node',
      name: 'build-node',
      role: 'standalone',
      version: '1',
    });
    const worker = await t.services.queue.lease({ nodeId: 'build-node' });
    assert.ok(worker);
    assert.equal(reads, 0);
    const follower = await add(second, 'second');
    const after = await step(follower);
    assert.equal(reads, 1);
    assert.equal(after.state === 'waiting', state === 'queued');
  });
}

for (const mandatory of [false, true]) {
  it(`shows the entry selected after a missing report yields (mandatory CI ${mandatory})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, {
      approvalMode: 'standing',
      waitForRequiredCI: mandatory,
    });
    const { add, step, ctx, p, base } = repo;
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    const first = await add();
    ctx.requiredChecks = async () => async (_sha, _named, _picked, options) => {
      options?.observe?.({
        missing: [{ context: 'lint', app_id: 1 }],
        reported: [{ context: 'build', app_id: 1 }],
        any: true,
      });
      return false;
    };
    const second = await addFile(repo, base, 'second');
    await step();
    const missing = await step();
    assert.match(String(missing.reason), /Required check not reported.*lint/);
    const follower = await add(second, 'second');
    const [before] = await lanes(ctx);
    assert.equal(before.front?.id, follower);
    const stored = await readLane(ctx, p);
    assert.equal(stored.yieldCheckPoll, true);
    const work = await step(follower);
    assert.notEqual(work.state, 'waiting');
    const [after] = await lanes(ctx);
    assert.equal(after.front?.id, follower);
    assert.equal(
      after.entries.find(item => item.id === first)?.reason,
      missing.reason
    );
  });
}

for (const status of ['pending', 'success', 'unavailable']) {
  it(`shows the standing approval disposition for a legacy build status (${status})`, async () => {
    await using t = await createTestServices();
    const { add, step, ctx, p } = await setup(t, {
      approvalMode: 'standing',
      waitForRequiredCI: false,
    });
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    ctx.requiredChecks = async () => (sha, named, selected, options) =>
      requiredContexts(
        async path => {
          if (path.startsWith('branches/')) {
            return { checks: [{ context: 'build', app_id: null }] };
          }
          if (path.startsWith('rules/')) {
            return [];
          }
          if (path.includes('/check-runs')) {
            return { check_runs: [] };
          }
          if (status === 'unavailable') {
            throw unavailable('GitHub returned HTTP 503');
          }
          return { statuses: [{ context: 'build', state: status }] };
        },
        'main',
        sha,
        { named: named === true, selected, ...options }
      );
    const id = await add();
    await step();
    const row = await step();
    const [lane] = await lanes(ctx);
    assert.equal(lane.front?.id, id);
    if (status === 'pending') {
      assert.match(String(row.reason), /standing approval waits/);
      assert.equal(lane.front?.text, 'Required check “build” is pending');
    } else if (status === 'success') {
      assert.equal(lane.front?.text, 'Landing');
    } else {
      assert.match(
        String(lane.front?.text),
        /standing approval waits.*HTTP 503/
      );
    }
  });
}

for (const order of ['queued first', 'failed first']) {
  it(`shows personal approval after mixed check results refuse the grant (${order})`, async () => {
    await using t = await createTestServices();
    const { add, step, ctx, p } = await setup(t, {
      approvalMode: 'standing',
      waitForRequiredCI: false,
    });
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    const runs = [
      {
        id: 1,
        name: 'build',
        status: 'queued',
        conclusion: null,
        app: { id: 1 },
      },
      {
        id: 2,
        name: 'lint',
        status: 'completed',
        conclusion: 'failure',
        app: { id: 1 },
      },
    ];
    if (order === 'failed first') {
      runs.reverse();
    }
    ctx.requiredChecks = async () => (sha, named, selected, options) =>
      requiredContexts(
        async path => {
          if (path.startsWith('branches/')) {
            return {
              checks: runs.map(run => ({ context: run.name, app_id: 1 })),
            };
          }
          if (path.startsWith('rules/')) {
            return [];
          }
          return path.includes('/check-runs')
            ? { check_runs: runs }
            : { statuses: [] };
        },
        'main',
        sha,
        { named: named === true, selected, ...options }
      );
    const id = await add();
    await step();
    const row = await step();
    assert.equal(row.aside, true);
    assert.match(String(row.reason), /standing approval does not apply.*lint/);
    const [lane] = await lanes(ctx);
    assert.deepEqual(lane.front, {
      id,
      text: 'Waiting for a person to approve the landing',
    });
    const stored = await readLane(ctx, p);
    assert.equal(stored.waitingCheck, undefined);
  });
}

for (const nextRun of [1, 2]) {
  it(`keeps the queued report across HTTP 503 and compares the next run (ID ${nextRun})`, async () => {
    await using t = await createTestServices();
    const { add, step, ctx, p } = await setup(t, {
      approvalMode: 'standing',
    });
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    let available = true;
    let id = 1;
    ctx.requiredChecks = async () => async (_sha, _named, _picked, options) => {
      if (!available) {
        throw unavailable('GitHub returned HTTP 503');
      }
      options?.observe?.({
        missing: [],
        reported: [{ context: 'build', app_id: 1 }],
        any: true,
        pending: { id, name: 'build', state: 'queued' },
      });
      return false;
    };
    await add();
    await step();
    await step();
    const { waitingCheck: initial } = await readLane(ctx, p);
    assert.ok(initial);
    assert.equal(initial.id, 1);
    assert.equal(initial.sampled, t.clock.now());
    t.clock.advance(7 * MINUTE_MS);
    available = false;
    await step();
    const unavailablePoll = await readLane(ctx, p);
    assert.deepEqual(unavailablePoll.waitingCheck, initial);
    available = true;
    id = nextRun;
    await step();
    const [lane] = await lanes(ctx);
    const elapsed = nextRun === 1 ? '7 minutes' : 'less than a minute';
    assert.match(String(lane.front?.text), new RegExp(`queued for ${elapsed}`));
  });
}

it('waits for the head runner before starting more speculative integrations', async () => {
  await using t = await createTestServices();
  const { add, step, run, head, ctx, p } = await setup(t, {
    approvalMode: 'standing',
  });
  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
  const tree = await run('rev-parse', `${head}^{tree}`);
  const second = await run('commit-tree', tree, '-p', head, '-m', 'second');
  await run('branch', 'second', second);
  const first = await add();
  const follower = await add(second, 'second');
  /** @type {'queued'|'running'} */
  let state = 'queued';
  let id = 1;
  ctx.requiredChecks = async () => async (_sha, _named, _selected, options) => {
    options?.observe?.({
      missing: [],
      reported: [{ context: 'build', app_id: 1 }],
      any: true,
      pending: { name: 'build', state, id },
    });
    return false;
  };
  const initial = await step(follower);
  assert.equal(initial.candidate, undefined);
  await step();
  t.clock.advance(7 * MINUTE_MS);
  const held = await step(follower);
  assert.equal(held.candidate, undefined);
  const [lane] = await lanes(ctx);
  assert.equal(lane.front?.id, first);
  assert.match(
    String(lane.front?.text),
    /build.*queued for 7 minutes.*backlog unknown/
  );
  id++;
  await step();
  const [again] = await lanes(ctx);
  assert.match(String(again.front?.text), /less than a minute/);
  state = 'running';
  const prepared = await step(follower);
  assert.equal(prepared.candidate, second);
  const [running] = await lanes(ctx);
  assert.match(String(running.front?.text), /build.*running/);
});

it('follows the eligible leader, its local worker and the exact batch prefix', () => {
  /** @type {Entry} */
  const first = {
    id: 'a',
    head: 'a',
    priority: 0,
    depends: [],
    state: 'needs decision',
    aside: true,
    review: 'r',
    reviewedAt: 0,
  };
  const leader = {
    ...first,
    id: 'b',
    aside: false,
    state: 'checking',
    candidate: 'b',
  };
  const last = {
    ...leader,
    id: 'c',
    leader: 'b',
    stackedOn: 'b',
    candidate: 'c',
  };
  /** @type {Lane} */
  const lane = {
    name: 'test',
    project: 'p',
    key: 'k',
    terms: '',
    base: 'main',
    paused: false,
    entries: [first],
  };
  /** @returns {string|undefined} Current explanation */
  const text = () => headStatus(lane, nextEntry(lane), new Map(), 0)?.text;
  assert.match(String(text()), /person/);
  lane.entries.push(leader, last);
  /** @type {Parameters<typeof headStatus>[2]} */
  const efforts = new Map([
    [
      'b',
      {
        work: {
          kind: 'checks',
          job: 'j',
          text: 'Checks running',
          state: 'running',
          failed: false,
        },
      },
    ],
  ]);
  const shown = headStatus(lane, nextEntry(lane), efforts, 0);
  assert.deepEqual(shown, { id: 'b', text: 'Local checks running' });
  leader.state = 'waiting';
  assert.deepEqual(headStatus(lane, nextEntry(lane), efforts, 0), {
    id: 'b',
    text: 'Next to start',
  });
  leader.state = 'checking';
  lane.waitingCheck = {
    entry: 'b',
    name: 'test',
    state: 'queued',
    candidate: 'c',
    since: 0,
    backlog: 3,
  };
  leader.batch = { ids: ['b', 'c'], opened: 0, sealed: true };
  assert.match(String(text()), /3 workflow runs queued/);
  assert.equal(queuedHead(lane, leader, 29 * 60_000), true);
  assert.equal(queuedHead(lane, leader, 30 * 60_000), false);
  leader.batch.probe = 1;
  assert.equal(queuedHead(lane, leader), false);
  assert.equal(text(), 'Waiting for check results');
  lane.paused = true;
  assert.equal(text(), undefined);
  leader.state = 'needs verification';
  assert.match(String(text()), /verify/);
});
