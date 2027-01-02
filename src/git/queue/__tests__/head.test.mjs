import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { headStatus, queuedHead } from '../head.mjs';
import { lanes, nextEntry } from '../merge.mjs';
import { setup } from './train-fixture.mjs';

/** @import {Lane,Entry} from '../types.d.ts' */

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
  const shown = headStatus(
    lane,
    nextEntry(lane),
    new Map([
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
    ]),
    0
  );
  assert.deepEqual(shown, { id: 'b', text: 'Local checks running' });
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
