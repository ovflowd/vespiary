import assert from 'node:assert/strict';
import { it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { resolveApproval } from '#git/queue/alerts.mjs';
import { createProject } from '#test/services.mjs';

import { dms, groups } from './delivery-helpers.mjs';
import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Harness } from './fixtures/harness.mjs' */

const ACTOR = { by: 'Alice' };

/**
 * A hub under the default preset, with a group that takes all it can.
 *
 * @param {TestContext} t - Stops the hub
 * @param {Record<string, unknown>} [messaging] - Settings on top
 * @returns {Promise<{ h: Harness, job: (actor?: { by: string }) => Promise<string>, end: (type: string, jobId: string, data?: Record<string, unknown>) => Promise<void> }>} It
 */
const lab = async (t, messaging) => {
  const h = await createHarness({
    channels: [
      {
        id: 'wa',
        platform: 'whatsapp',
        group: GROUP,
        groupMessages: ['progress', 'alerts'],
      },
    ],
    messaging,
  });
  t.after(() => h.stop());
  const project = await createProject(h.services);

  return {
    h,
    job: async (actor = ACTOR) => {
      const { id } = await h.services.queue.enqueue(
        { project: project.id, title: 'Fix the login', prompt: 'work' },
        actor
      );
      return id;
    },
    end: async (type, jobId, data = {}) => {
      await h.services.eventsLog.append(type, {
        data: { jobId, projectId: project.id, ...data },
      });
      await h.settle();
    },
  };
};

/** @param {Harness} h - The hub
 * @returns {string[]} Who got what, privately */
const told = h => dms(h).map(item => item.to);

it('tells the owners at once that a job gave up', async t => {
  const { h, job, end } = await lab(t);
  const first = await job();
  await end('job.failed', first, { error: 'exit 1' });
  const second = await job();
  await end('job.parked', second, { reason: 'attempts' });
  const third = await job({ by: 'main' });
  await end('job.parked', third, { reason: 'target', error: 'no codex here' });

  assert.deepEqual(told(h), [PHONES.alice, PHONES.alice, PHONES.alice]);
  const [failed, parked, stuck] = dms(h).map(item => item.text);
  assert.match(failed ?? '', /Failed: job `.{6}` `Fix the login`: `exit 1`/);
  assert.match(parked ?? '', /Parked after its last attempt/);
  assert.match(stuck ?? '', /cannot run as set up: .*: `no codex here`/);
  assert.equal(groups(h).length, 0);
});

it('says nothing of a job that somebody or something else looks after', async t => {
  const { h, job, end } = await lab(t);
  const id = await job();
  for (const reason of ['held', 'approval', `Sub-job ${id} failed`]) {
    await end('job.parked', id, { reason });
  }
  for (const by of ['merge-queue', 'ci-repair', 'review-autopilot']) {
    const theirs = await job({ by });
    await end('job.failed', theirs, { error: 'exit 1' });
  }
  await end('job.failed', 'j_01aaaaaaaaaaaaaaaaaaaaaaa1', { error: 'gone' });

  assert.equal(h.sent().length, 0);
});

it('lets a saved rule stop or delay it', async t => {
  const { h, job, end } = await lab(t, {
    notifications: { defaults: { failed: 'never' } },
  });
  const stopped = await job();
  await end('job.failed', stopped, { error: 'exit 1' });
  assert.equal(h.sent().length, 0);

  await h.services.settings.update('messaging', {
    notifications: { defaults: { failed: '30m' } },
  });
  await h.hub.reconcile();
  const delayed = await job();
  await end('job.failed', delayed, { error: 'exit 1' });
  assert.equal(h.sent().length, 0);
  h.clock.advance(HOUR_MS);
  await h.hub.drainOutbox();
  // A saved rule reaches a group that takes progress, as for every category.
  assert.equal(groups(h).length, 1);
  assert.deepEqual(told(h), []);
});

it('puts landed work in the daily digest, never in the group', async t => {
  const { h, job } = await lab(t);
  const ctx = /** @type {any} */ ({ services: h.services });
  const lane = /** @type {any} */ ({ name: 'app → main' });
  const one = await job();
  const two = await job();
  for (const id of [one, two]) {
    // What the merge queue itself announces.
    const entry = { id, state: 'landed', candidate: 'abc1234' };
    await resolveApproval(ctx, lane, /** @type {any} */ (entry));
  }
  await h.settle();
  assert.equal(h.sent().length, 0);

  h.clock.advance(24 * HOUR_MS);
  await h.hub.drainOutbox();

  const toAlice = dms(h).filter(item => item.to === PHONES.alice);
  assert.equal(toAlice.length, 1);
  assert.equal(toAlice[0]?.text.match(/Merge landed/g)?.length, 2);
  assert.equal(groups(h).length, 0);
});

it('hears it from the queue itself when the attempts run out', async t => {
  const { h } = await lab(t);
  const { queue } = h.services;
  const [project] = await h.services.projects.list();
  const { id } = await queue.enqueue(
    { project: project?.id, title: 'Flaky', prompt: 'work', maxAttempts: 1 },
    ACTOR
  );
  const lease = await queue.lease({ nodeId: 'n1' });
  assert.equal(lease?.id, id);
  await queue.fail(id, String(lease?.leaseToken), { error: 'exit 1' });
  await h.settle();

  assert.deepEqual(told(h), [PHONES.alice]);
  assert.match(dms(h)[0]?.text ?? '', /Parked after its last attempt/);
});
